package main

import (
	"bufio"
	"encoding/json"
	"fmt"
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

	mu         sync.Mutex
	hw         Hardware
	sharing    bool
	status     string // stopped | starting | sharing | error
	lastError  string
	nodeID     string
	lastBeat   time.Time
	assigned   Allocation
	recommend  []string
	upgrades   []string
	hwGrew     string // what grew since the operator last chose what to share; empty if nothing
	models     []OllamaModel
	ollamaUp   bool
	ollamaVer  string
	currentJob string
	pulls      map[string]*PullState
	jobs       []JobRecord // newest last, at most 300 in memory
	logs       []LogLine
	me         json.RawMessage
	meAt       time.Time
	meErr      string
	stop       chan struct{}
	wg         sync.WaitGroup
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
	h := &Host{cfg: cfg, ollama: NewOllama(cfg.OllamaURL), power: &PowerMeter{}, status: "stopped", pulls: map[string]*PullState{}}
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

func modelsDir() string {
	if d := os.Getenv("OLLAMA_MODELS"); d != "" {
		return d
	}
	home, _ := os.UserHomeDir()
	return filepath.Join(home, ".ollama", "models")
}

// Refresh re-reads hardware and Ollama (cheap; called by the dashboard and the loops).
func (h *Host) Refresh() {
	hw := detectHardware(modelsDir())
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

func (h *Host) modelNames() []string {
	h.mu.Lock()
	defer h.mu.Unlock()
	out := make([]string, 0, len(h.models))
	for _, m := range h.models {
		out = append(out, m.Name)
	}
	return out
}

func (h *Host) allocation() Allocation {
	if h.cfg.Allocation != nil {
		return *h.cfg.Allocation
	}
	h.mu.Lock()
	defer h.mu.Unlock()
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

	if !h.ollama.Running() {
		h.logf("info", "Starting Ollama...")
		if err := h.ollama.Serve(); err != nil {
			h.logf("error", "%v", err)
			h.setError(err.Error())
			h.mu.Lock()
			h.sharing, h.status = false, "error"
			h.mu.Unlock()
			return err
		}
	}
	h.Refresh()
	h.logf("ok", "Sharing started")
	h.wg.Add(2)
	go h.heartbeatLoop()
	go h.jobLoop()
	return nil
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
		OllamaURL: "http://localhost:11434", Models: h.modelNames(), AgentVersion: "app-" + appVersion,
		GPUModel: hw.GPU, CPUModel: hw.CPU, VRAMGB: hw.VRAMGB, RAMGB: hw.RAMGB, StorageGB: hw.DiskFreeGB,
		Allocation: &alloc, HoursPerDay: h.cfg.HoursPerDay,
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
			if !have[m] {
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
	for {
		select {
		case <-h.stop:
			return
		default:
		}
		job, err := h.oracle().NextJob()
		if err != nil {
			h.logf("warn", "Job poll: %v", err)
		}
		if job == nil {
			select {
			case <-h.stop:
				return
			case <-time.After(5 * time.Second):
			}
			continue
		}
		h.runJob(job)
	}
}

func (h *Host) runJob(job *Job) {
	h.mu.Lock()
	h.currentJob = job.ID
	h.mu.Unlock()
	defer func() {
		h.mu.Lock()
		h.currentJob = ""
		h.mu.Unlock()
	}()
	alloc := h.allocation()
	h.logf("info", "Job %s: %s", short(job.ID), job.Model)
	t0 := time.Now()
	res, err := h.ollama.Chat(job.Model, job.Messages, jobOptions(job.Options, alloc.CPU))
	t1 := time.Now()
	rec := JobRecord{ID: job.ID, At: t0, Model: job.Model, Seconds: t1.Sub(t0).Seconds()}
	if w, ok := h.power.Average(t0, t1); ok {
		rec.GpuJ = w * rec.Seconds
		rec.WallJ = WallJoules(rec.GpuJ, t1.Sub(t0))
	}
	if err != nil {
		rec.Error = err.Error()
		if e := h.oracle().Submit(job.ID, "", true); e != nil {
			h.logf("warn", "Could not report failed job: %v", e)
		}
		h.logf("error", "Job %s failed: %v", short(job.ID), err)
	} else {
		rec.OK, rec.PromptTokens, rec.OutputTokens = true, res.PromptTokens, res.OutputTokens
		if e := h.oracle().Submit(job.ID, res.Content, false); e != nil {
			rec.OK, rec.Error = false, "result not accepted: "+e.Error()
			h.logf("error", "Job %s result not accepted: %v", short(job.ID), e)
		} else {
			h.logf("ok", "Job %s done: %d prompt + %d generated tokens in %.1fs", short(job.ID), res.PromptTokens, res.OutputTokens, rec.Seconds)
		}
	}
	h.recordJob(rec)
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
	err := h.ollama.Pull(model, func(status string, done, total int64) {
		h.mu.Lock()
		st.Status, st.Done, st.Total = status, done, total
		h.mu.Unlock()
	})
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
