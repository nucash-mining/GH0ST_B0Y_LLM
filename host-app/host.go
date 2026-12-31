package main

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

// Host runs the sharing loops (heartbeat + job queue) and keeps the state the dashboard shows.
type Host struct {
	cfg    *Config
	ollama *Ollama
	power  *PowerMeter

	group    *Group    // everything the app runs, under the shared CPU and RAM limits
	throttle *Throttle // GPU time
	upload   *Bucket
	science  *Science
	engineMu sync.Mutex
	nodeKey  string
	nodeInfo json.RawMessage
	openSrv  *http.Server
	used     Usage
	msgKey   *MsgKey  // chats are encrypted to it; new at every start, never saved
	noGPU    sync.Map // models that went over the GPU memory share
	closing  chan struct{}

	mu        sync.Mutex
	hw        Hardware
	sharing   bool
	status    string // stopped | starting | sharing | error
	lastError string
	nodeID    string
	lastBeat  time.Time
	assigned  Allocation
	recommend []string
	upgrades  []string
	hwGrew    string // what grew since the operator last chose what to share; empty if nothing
	models    []OllamaModel
	ollamaUp  bool
	ollamaVer string
	running   map[string]string // jobs being answered now and their model
	slots     int               // how many the engine was started for
	pulls     map[string]*PullState
	jobs      []JobRecord // newest last, at most 300 in memory
	logs      []LogLine
	me        json.RawMessage
	meAt      time.Time
	meErr     string
	stop      chan struct{}
	wg        sync.WaitGroup
}

// Usage is what the app and everything it runs use now, next to the limits.
type Usage struct {
	RAM     int64 `json:"ram"`
	VRAM    int64 `json:"vram"`
	Storage int64 `json:"storage"`
	HardRAM bool  `json:"hardRam"`
}

type PullState struct {
	Status string `json:"status"`
	Done   int64  `json:"done"`
	Total  int64  `json:"total"`
	Error  string `json:"error,omitempty"`
	Active bool   `json:"active"`
}

// JobRecord is this computer's own log of every job it served (jobs.jsonl in the app folder),
// so an operator can check the network's counts against their own.
type JobRecord struct {
	ID           string    `json:"id"`
	At           time.Time `json:"at"`
	Model        string    `json:"model"`
	PromptTokens int       `json:"promptTokens"`
	OutputTokens int       `json:"outputTokens"`
	Seconds      float64   `json:"seconds"`
	GpuJ         float64   `json:"gpuJ,omitempty"`  // measured GPU energy (0 if not measurable)
	WallJ        float64   `json:"wallJ,omitempty"` // electricity estimate: GPU + rest of PC, PSU losses
	OK           bool      `json:"ok"`
	Error        string    `json:"error,omitempty"`
}

type LogLine struct {
	At   time.Time `json:"at"`
	Msg  string    `json:"msg"`
	Kind string    `json:"kind"` // info | ok | warn | error
}

func NewHost(cfg *Config) *Host {
	h := &Host{cfg: cfg, ollama: NewOllama(fmt.Sprintf("http://127.0.0.1:%d", enginePort)), power: &PowerMeter{}, status: "stopped", pulls: map[string]*PullState{}, running: map[string]string{}, slots: 1,
		group: NewGroup(), throttle: &Throttle{}, upload: uploads, closing: make(chan struct{}), nodeKey: randomKey(), msgKey: newMsgKey()}
	h.science = &Science{h: h}
	h.loadJobs()
	return h
}

func (h *Host) logf(kind, format string, a ...any) {
	line := LogLine{time.Now(), fmt.Sprintf(format, a...), kind}
	h.mu.Lock()
	h.logs = append(h.logs, line)
	if len(h.logs) > 400 {
		h.logs = h.logs[len(h.logs)-400:]
	}
	h.mu.Unlock()
	appLog.Printf("[%s] %s", kind, line.Msg)
}

func userModelsDir() string {
	if d := os.Getenv("OLLAMA_MODELS"); d != "" {
		return d
	}
	home, _ := os.UserHomeDir()
	return filepath.Join(home, ".ollama", "models")
}

// Refresh re-reads hardware and Ollama (cheap; called by the dashboard and the loops).
func (h *Host) Refresh() {
	hw := detectHardware(h.modelsDir())
	hw.PowerMeter = hw.PowerMeter && h.power.Available()
	up := h.ollama.Running()
	var models []OllamaModel
	ver := ""
	if up {
		models, _ = h.ollama.Models()
		ver = h.ollama.Version()
	}
	h.mu.Lock()
	h.hw, h.ollamaUp, h.models, h.ollamaVer = hw, up, models, ver
	h.mu.Unlock()
	h.checkHardware(hw)
}

// checkHardware notices an upgrade (more GPU memory, RAM or CPU threads) since the operator last
// chose what to share, so the dashboard can offer to share it: more shared capacity is what lets
// the network send this computer bigger models.
func (h *Host) checkHardware(hw Hardware) {
	cur := &HwSeen{GPU: hw.GPU, VRAMGB: hw.VRAMGB, RAMGB: hw.RAMGB, Threads: hw.Threads}
	seen := h.cfg.HwSeen
	if seen == nil {
		h.cfg.HwSeen = cur
		_ = h.cfg.save()
		return
	}
	var grew []string
	if hw.VRAMGB >= seen.VRAMGB+2 {
		grew = append(grew, fmt.Sprintf("GPU memory %d to %d GB", seen.VRAMGB, hw.VRAMGB))
	}
	if hw.RAMGB >= seen.RAMGB+4 {
		grew = append(grew, fmt.Sprintf("RAM %d to %d GB", seen.RAMGB, hw.RAMGB))
	}
	if hw.Threads > seen.Threads {
		grew = append(grew, fmt.Sprintf("CPU threads %d to %d", seen.Threads, hw.Threads))
	}
	if len(grew) == 0 && (hw.VRAMGB < seen.VRAMGB || hw.RAMGB < seen.RAMGB || hw.Threads < seen.Threads) {
		h.cfg.HwSeen = cur // smaller now (a card removed): remember that, so adding it back is noticed
		_ = h.cfg.save()
	}
	h.mu.Lock()
	h.hwGrew = strings.Join(grew, ", ")
	h.mu.Unlock()
	if len(grew) > 0 {
		h.logf("info", "New hardware: %s. Share it so the network can send bigger models.", strings.Join(grew, ", "))
	}
}

// AckHardware records the current hardware as seen (after the operator shared it or declined).
func (h *Host) AckHardware() {
	h.mu.Lock()
	hw := h.hw
	h.hwGrew = ""
	h.mu.Unlock()
	h.cfg.HwSeen = &HwSeen{GPU: hw.GPU, VRAMGB: hw.VRAMGB, RAMGB: hw.RAMGB, Threads: hw.Threads}
	_ = h.cfg.save()
}

// modelNames lists the models that fit what is shared; the network only sends jobs for these.
func (h *Host) modelNames() []string {
	a := h.allocation()
	h.mu.Lock()
	defer h.mu.Unlock()
	out := make([]string, 0, len(h.models))
	for _, m := range h.models {
		if !m.isCloud() && fits(m.Size, a) {
			out = append(out, m.Name)
		}
	}
	return out
}

func (h *Host) allocation() Allocation {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.cfg.Allocation != nil {
		return *h.cfg.Allocation
	}
	return suggestedAllocation(h.hw)
}

// Start begins sharing: heartbeat every 60 s, job queue polled every 5 s.
func (h *Host) Start() error {
	h.mu.Lock()
	if h.sharing {
		h.mu.Unlock()
		return nil
	}
	if strings.TrimSpace(h.cfg.Token) == "" {
		h.mu.Unlock()
		return fmt.Errorf("paste your agent token first (from the website's Contribute page)")
	}
	h.sharing, h.status, h.lastError = true, "starting", ""
	h.stop = make(chan struct{})
	h.mu.Unlock()

	if !h.ollama.Running() || !h.group.running("model engine") {
		h.logf("info", "Starting the model engine...")
		if err := h.StartEngine(); err != nil {
			h.logf("error", "%v", err)
			h.setError(err.Error())
			h.mu.Lock()
			h.sharing, h.status = false, "error"
			h.mu.Unlock()
			return err
		}
	}
	h.Refresh()
	h.wg.Add(1)
	go func() {
		defer h.wg.Done()
		if !h.prepareGPU() {
			return
		}
		h.logf("ok", "Sharing started")
		h.wg.Add(3)
		go h.liveLoop()
		go h.heartbeatLoop()
		go h.jobLoop()
	}()
	return nil
}

// prepareGPU loads a model once before the network may send jobs: on some GPUs the driver has to
// compile the engine's code the first time, which takes minutes and would make the first job fail.
// It returns false if sharing was stopped meanwhile.
func (h *Host) prepareGPU() bool {
	names := h.modelNames()
	if len(names) == 0 || h.allocation().VRAM <= 0 {
		return true
	}
	h.mu.Lock()
	h.status = "preparing"
	stop := h.stop
	h.mu.Unlock()
	h.logf("info", "Preparing the GPU. The first time this can take several minutes")
	h.science.YieldGPU()
	t0 := time.Now()
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Minute)
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- h.ollama.Load(ctx, names[0]) }()
	select {
	case <-stop:
		return false
	case err := <-done:
		if err != nil {
			h.logf("warn", "The GPU could not be prepared (%v); jobs may be slow at first", err)
		} else {
			h.logf("ok", "GPU ready after %.0f s", time.Since(t0).Seconds())
		}
	}
	return true
}

func (h *Host) Stop() {
	h.mu.Lock()
	if !h.sharing {
		h.mu.Unlock()
		return
	}
	h.sharing, h.status = false, "stopped"
	close(h.stop)
	h.mu.Unlock()
	h.wg.Wait()
	h.group.stop("model engine")
	h.logf("info", "Sharing stopped")
}

func (h *Host) setError(msg string) {
	h.mu.Lock()
	h.lastError = msg
	h.mu.Unlock()
}

func (h *Host) oracle() *Oracle { return NewOracle(h.cfg.API, h.cfg.Token) }

func (h *Host) heartbeatLoop() {
	defer h.wg.Done()
	for {
		h.beat()
		select {
		case <-h.stop:
			return
		case <-time.After(60 * time.Second):
		}
	}
}

func (h *Host) beat() {
	h.Refresh()
	h.mu.Lock()
	hw := h.hw
	h.mu.Unlock()
	alloc := h.allocation()
	b := Beat{
		OllamaURL: h.ollama.Base, Models: h.modelNames(), AgentVersion: appVersion, MsgPubKey: h.msgKey.Pub(),
		GPUModel: hw.GPU, CPUModel: hw.CPU, VRAMGB: hw.VRAMGB, RAMGB: hw.RAMGB, StorageGB: hw.DiskFreeGB,
		Allocation: &alloc, HoursPerDay: h.cfg.HoursPerDay, Chats: max(1, h.slotCount()),
	}
	r, err := h.oracle().Heartbeat(b)
	h.mu.Lock()
	defer h.mu.Unlock()
	if err != nil || !r.OK {
		if err == nil {
			err = fmt.Errorf("heartbeat refused")
		}
		h.status, h.lastError = "error", "Heartbeat failed: "+err.Error()
		go h.logf("error", "Heartbeat failed: %v", err)
		return
	}
	first := h.nodeID == ""
	h.nodeID, h.lastBeat, h.assigned, h.recommend, h.status, h.lastError = r.NodeID, time.Now(), r.Allocation, r.RecommendedModels, "sharing", ""
	h.upgrades = r.UpgradeModels
	if first {
		go h.logf("ok", "Connected as node %s", short(r.NodeID))
		go h.RefreshMe(true) // the oracle now knows this node's models; don't show the pre-heartbeat view
	}
	if h.cfg.AutoPull {
		have := map[string]bool{}
		for _, m := range h.models {
			have[m.Name] = true
			have[strings.TrimSuffix(m.Name, ":latest")] = true
		}
		for _, m := range r.RecommendedModels {
			if p := h.pulls[m]; !have[m] && (p == nil || p.Error == "") { // a failed one waits for the owner
				go h.Pull(m)
				break // one download at a time
			}
		}
	}
}

func short(s string) string {
	if len(s) > 8 {
		return s[:8]
	}
	return s
}

func (h *Host) jobLoop() {
	defer h.wg.Done()
	ended := make(chan struct{}, 1)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() { // stopping doesn't wait for an open request
		select {
		case <-h.stop:
			cancel()
		case <-ctx.Done():
		}
	}()
	for {
		select {
		case <-h.stop:
			return
		default:
		}
		h.fitSlots()
		h.mu.Lock()
		n, slots, model := len(h.running), h.slots, ""
		for _, m := range h.running {
			model = m // they are all the same
		}
		h.mu.Unlock()
		wait := 5 * time.Second
		if n < slots {
			asked := time.Now()
			job, err := h.oracle().NextJob(ctx, model)
			if err == nil && job == nil && model == "" && time.Since(asked) > pollWait/2 {
				continue // the request was kept open: ask again at once
			}
			if err != nil && ctx.Err() == nil {
				h.logf("warn", "Job poll: %v", err)
			}
			if job != nil {
				h.mu.Lock()
				h.running[job.ID] = job.Model
				h.mu.Unlock()
				h.wg.Add(1)
				go func() {
					defer h.wg.Done()
					h.runJob(job)
					h.mu.Lock()
					delete(h.running, job.ID)
					h.mu.Unlock()
					select {
					case ended <- struct{}{}:
					default:
					}
				}()
				continue
			}
		} else {
			wait = time.Hour // until one ends
		}
		select {
		case <-h.stop:
			return
		case <-ended:
		case <-time.After(wait):
		}
	}
}

func (h *Host) runJob(job *Job) {
	alloc := h.allocation()
	h.logf("info", "Job %s: %s", short(job.ID), job.Model)
	t0 := time.Now()
	req, err := h.readJob(job)
	if err != nil {
		h.logf("warn", "Job %s refused: %v", short(job.ID), err)
		if e := h.oracle().Fail(job.ID); e != nil {
			h.logf("warn", "Could not report refused job: %v", e)
		}
		h.recordJob(JobRecord{ID: job.ID, At: t0, Model: job.Model, Error: "refused: " + err.Error()})
		return
	}
	if _, over := h.noGPU.Load(job.Model); over {
		alloc.VRAM = 0
	}
	if alloc.VRAM > 0 {
		h.science.YieldGPU()
	}
	if !h.group.running("model engine") { // it was stopped for using too much RAM, or it crashed
		if err := h.StartEngine(); err != nil {
			h.logf("error", "%v", err)
		}
	}
	t0 = time.Now()
	gpu := watchGPU(h.runningJobs)
	res, err := h.ollama.Chat(job.Model, req.Messages, jobOptions(req.Options, alloc))
	t1 := time.Now()
	use := gpu.Stop()
	rec := JobRecord{ID: job.ID, At: t0, Model: job.Model, Seconds: t1.Sub(t0).Seconds()}
	if w, ok := h.power.Average(t0, t1); ok {
		rec.GpuJ = w * rec.Seconds * use.share
		rec.WallJ = WallJoules(rec.GpuJ, time.Duration(float64(t1.Sub(t0))*use.share))
	}
	if err != nil {
		rec.Error = err.Error()
		if e := h.oracle().Fail(job.ID); e != nil {
			h.logf("warn", "Could not report failed job: %v", e)
		}
		h.logf("error", "Job %s failed: %v", short(job.ID), err)
	} else {
		rec.OK, rec.PromptTokens, rec.OutputTokens = true, res.PromptTokens, res.OutputTokens
		text, sealed := res.Content, job.Sealed != ""
		var e error
		if sealed {
			text, e = h.msgKey.seal(job.ClientPub, SealedReply{1, "res", req.Rid, job.Model, res.Content})
		}
		if e == nil {
			e = h.oracle().Submit(job.ID, text, sealed, h.jobUsage(job.Model, rec, use.seconds))
		}
		if e != nil {
			rec.OK, rec.Error = false, "result not accepted: "+e.Error()
			h.logf("error", "Job %s result not accepted: %v", short(job.ID), e)
		} else {
			h.logf("ok", "Job %s done: %d prompt + %d generated tokens in %.1fs", short(job.ID), res.PromptTokens, res.OutputTokens, rec.Seconds)
		}
	}
	h.recordJob(rec)
}

// readJob opens an encrypted job, or a model check of the network, and checks what it asks for.
func (h *Host) readJob(job *Job) (*chatRequest, error) {
	known := false
	for _, m := range h.modelNames() {
		known = known || m == job.Model || m == job.Model+":latest"
	}
	if !known {
		return nil, fmt.Errorf("this computer does not share the model")
	}
	if job.Sealed != "" {
		return h.msgKey.openRequest(job.ClientPub, job.Sealed, job.Model)
	}
	turns, err := cleanTurns(job.Messages)
	return &chatRequest{Messages: turns, Options: job.Options}, err
}

func (h *Host) jobUsage(model string, r JobRecord, gpuSeconds *float64) JobUsage {
	u := JobUsage{Seconds: r.Seconds, GPUSeconds: gpuSeconds, PromptTokens: r.PromptTokens, OutputTokens: r.OutputTokens}
	for _, m := range h.ollama.Loaded() {
		if m.Name == model || m.Name == model+":latest" {
			u.VRAMMB, u.RAMMB = float64(m.SizeVRAM>>20), float64(max(0, m.Size-m.SizeVRAM)>>20)
		}
	}
	if r.WallJ > 0 {
		wh := r.WallJ / 3600
		u.EnergyWh = &wh
	}
	if r.Seconds > 0 {
		u.TokensPerSec = float64(r.OutputTokens) / r.Seconds
	}
	return u
}

func jobsPath() string { return filepath.Join(configDir(), "jobs.jsonl") }

func (h *Host) recordJob(r JobRecord) {
	h.mu.Lock()
	h.jobs = append(h.jobs, r)
	if len(h.jobs) > 300 {
		h.jobs = h.jobs[len(h.jobs)-300:]
	}
	h.mu.Unlock()
	if f, err := os.OpenFile(jobsPath(), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600); err == nil {
		b, _ := json.Marshal(r)
		f.Write(append(b, '\n'))
		f.Close()
	}
}

func (h *Host) loadJobs() {
	f, err := os.Open(jobsPath())
	if err != nil {
		return
	}
	defer f.Close()
	s := bufio.NewScanner(f)
	for s.Scan() {
		var r JobRecord
		if json.Unmarshal(s.Bytes(), &r) == nil {
			h.jobs = append(h.jobs, r)
		}
	}
	if len(h.jobs) > 300 {
		h.jobs = h.jobs[len(h.jobs)-300:]
	}
}

// Pull downloads a model through Ollama (one at a time per model).
func (h *Host) Pull(model string) {
	h.mu.Lock()
	if p := h.pulls[model]; p != nil && p.Active {
		h.mu.Unlock()
		return
	}
	st := &PullState{Status: "starting", Active: true}
	h.pulls[model] = st
	h.mu.Unlock()
	h.logf("info", "Downloading %s...", model)
	err := h.pull(model, st)
	h.mu.Lock()
	st.Active = false
	if err != nil {
		st.Error = err.Error()
	} else {
		st.Status = "done"
	}
	h.mu.Unlock()
	if err != nil {
		h.logf("error", "Download of %s failed: %v", model, err)
	} else {
		h.logf("ok", "Ready: %s", model)
	}
	h.Refresh()
}

// RefreshMe fetches the node's summary from the oracle (at most every 2 minutes unless forced).
func (h *Host) RefreshMe(force bool) {
	h.mu.Lock()
	if !force && time.Since(h.meAt) < 2*time.Minute {
		h.mu.Unlock()
		return
	}
	h.meAt = time.Now()
	h.mu.Unlock()
	if strings.TrimSpace(h.cfg.Token) == "" {
		return
	}
	me, err := h.oracle().Me()
	h.mu.Lock()
	defer h.mu.Unlock()
	if err != nil {
		h.meErr = err.Error()
		return
	}
	h.me, h.meErr = me, ""
}

type ModelEnergy struct {
	Model        string  `json:"model"`
	Jobs         int     `json:"jobs"`
	OutputTokens int     `json:"outputTokens"`
	PromptTokens int     `json:"promptTokens"`
	WallJ        float64 `json:"wallJ"`
	Measured     int     `json:"measured"` // jobs with a power reading
}

// energyByModel sums this computer's own measurements per model (jobs with a power reading).
func (h *Host) energyByModel() []ModelEnergy {
	h.mu.Lock()
	defer h.mu.Unlock()
	by := map[string]*ModelEnergy{}
	for _, j := range h.jobs {
		if !j.OK {
			continue
		}
		m := by[j.Model]
		if m == nil {
			m = &ModelEnergy{Model: j.Model}
			by[j.Model] = m
		}
		m.Jobs++
		m.OutputTokens += j.OutputTokens
		m.PromptTokens += j.PromptTokens
		if j.WallJ > 0 {
			m.WallJ += j.WallJ
			m.Measured++
		}
	}
	out := make([]ModelEnergy, 0, len(by))
	for _, m := range by {
		out = append(out, *m)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Jobs > out[j].Jobs })
	return out
}

func randomKey() string {
	b := make([]byte, 24)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

// pull downloads a model if it fits the storage share, and stops it if the share fills up on the way.
func (h *Host) pull(model string, st *PullState) error {
	size, err := modelSize(model)
	if err != nil {
		return err
	}
	if left := h.storageLeft(); size > left {
		return fmt.Errorf("it needs %.1f GB and %.1f GB of your storage share is left", float64(size)/1e9, float64(max(0, left))/1e9)
	}
	if !fits(size, h.allocation()) {
		return fmt.Errorf("it is %.1f GB, more than the GPU memory and RAM you share can run", float64(size)/1e9)
	}
	if err := h.StartEngine(); err != nil {
		return err
	}
	next := time.Now().Add(5 * time.Second)
	return h.ollama.Pull(model, func(status string, done, total int64) error {
		h.mu.Lock()
		st.Status, st.Done, st.Total = status, done, total
		h.mu.Unlock()
		if time.Now().After(next) {
			next = time.Now().Add(5 * time.Second)
			if h.storageLeft() < 0 {
				return fmt.Errorf("stopped: the storage share is full")
			}
		}
		return nil
	})
}

func (h *Host) busy() bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.running) > 0
}

// limitGPUTime holds back the programs that use the GPU: the engine's model runners and science tasks.
func (h *Host) limitGPUTime() {
	h.mu.Lock()
	share := h.cfg.GPUShare
	h.mu.Unlock()
	if share >= 100 {
		h.throttle.Set(100, nil)
		return
	}
	table := processTable()
	var pids []int
	for _, id := range h.group.Pids("model engine") {
		for _, p := range table { // runners are what the engine itself starts
			if p.pid == id && h.group.parentIs(p.ppid, "ollama", table) {
				pids = append(pids, id)
			}
		}
	}
	if h.group.running("science") && !h.science.paused.Load() {
		h.science.st.Lock()
		roots := h.science.gpuPids
		h.science.st.Unlock()
		pids = append(pids, descendants(roots, table)...)
	}
	h.throttle.Set(share, pids)
}

func (g *Group) parentIs(pid int, name string, table []procInfo) bool {
	for _, p := range table {
		if p.pid == pid {
			return strings.HasPrefix(strings.ToLower(p.name), name)
		}
	}
	return false
}

// checkGPUMemory unloads a model that holds more GPU memory than shared, and runs it on the CPU from then on.
func (h *Host) checkGPUMemory() int64 {
	limit := int64(h.allocation().VRAM) << 30
	var vram int64
	for _, m := range h.ollama.Loaded() {
		vram += m.SizeVRAM
		if m.SizeVRAM > limit && !h.busy() {
			h.logf("warn", "%s used %.1f GB of GPU memory, over the %d GB you share. It runs without the GPU from now on", m.Name, float64(m.SizeVRAM)/(1<<30), limit>>30)
			h.noGPU.Store(m.Name, true)
			h.ollama.Unload(m.Name)
		}
	}
	return max(vram, gpuMemory(h.group.Pids("")))
}

// Background keeps the chain node and science as the owner set them, and measures what is used.
func (h *Host) Background() {
	h.upload.Set(h.allocation().Bandwidth)
	go h.group.Watch(h.closing, func(m string) { h.logf("warn", "%s", m) })
	go func() { // the engine starts a new program for each model, so look for them often
		for {
			h.limitGPUTime()
			select {
			case <-h.closing:
				return
			case <-time.After(time.Second):
			}
		}
	}()
	hard := h.group.HardRAM()
	var storage int64
	nodeTry, nodeSaid := time.Time{}, ""
	for i := 0; ; i++ {
		if i%12 == 0 {
			storage = h.StorageUsed()
		}
		if h.cfg.Node.On && !h.group.running("chain node") && time.Now().After(nodeTry) {
			nodeTry = time.Now().Add(10 * time.Second)
			if err := h.StartNode(); err != nil && err.Error() != nodeSaid {
				nodeSaid = err.Error()
				h.logf("error", "Chain node: %v", err)
			} else if err == nil {
				nodeSaid = ""
			}
		}
		h.science.look()
		h.readNode()
		u := Usage{h.group.Used(), h.checkGPUMemory(), storage, hard}
		h.mu.Lock()
		h.used = u
		h.mu.Unlock()
		select {
		case <-h.closing:
			return
		case <-time.After(5 * time.Second):
		}
	}
}

// ApplyLimits restarts what is running, so that new limits hold for all of it at once.
func (h *Host) ApplyLimits() {
	h.upload.Set(h.allocation().Bandwidth)
	h.noGPU.Range(func(k, _ any) bool { h.noGPU.Delete(k); return true })
	h.mu.Lock()
	sharing := h.sharing
	h.mu.Unlock()
	h.Stop()
	h.StopNode()
	h.science.Stop()
	h.group.StopAll()
	if sharing {
		if err := h.Start(); err != nil {
			h.logf("error", "%v", err)
		}
	}
	if h.cfg.Node.On {
		if err := h.StartNode(); err != nil {
			h.logf("error", "Chain node: %v", err)
		}
	}
	h.logf("ok", "New limits are active")
}

// Close stops everything the app started.
func (h *Host) Close() {
	close(h.closing)
	h.Stop()
	h.closeNode()
	h.throttle.Close()
	h.group.StopAll()
}
