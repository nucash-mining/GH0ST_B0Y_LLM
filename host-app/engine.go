package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

// The app runs its own Ollama on its own port, inside the limits. An Ollama the owner already runs
// for themselves is left alone, and never limited or offered to the network.
const enginePort = 17874

func dataDir() string {
	if d := os.Getenv("GH0ST_HOST_DATA"); d != "" {
		return d
	}
	if d := os.Getenv("LOCALAPPDATA"); d != "" {
		return filepath.Join(d, "gh0st-host")
	}
	home, _ := os.UserHomeDir()
	return filepath.Join(home, ".local", "share", "gh0st-host")
}

// StartEngine starts the model engine with the limits of the current share.
func (h *Host) StartEngine() error {
	bin := FindBinary()
	if bin == "" {
		return errors.New("Ollama is not installed")
	}
	h.engineMu.Lock()
	defer h.engineMu.Unlock()
	if h.group.running("model engine") && h.ollama.Running() {
		return nil
	}
	if portBusy(enginePort) {
		return fmt.Errorf("port %d is used by another program", enginePort)
	}
	h.mu.Lock()
	hw := h.hw
	h.mu.Unlock()
	a := h.allocation()
	slots := h.wantSlots()
	env := []string{
		"OLLAMA_HOST=127.0.0.1:" + strconv.Itoa(enginePort), "OLLAMA_MODELS=" + h.modelsDir(),
		"OLLAMA_MAX_LOADED_MODELS=1", "OLLAMA_NUM_PARALLEL=" + strconv.Itoa(slots), "OLLAMA_KEEP_ALIVE=3m", "OLLAMA_NO_CLOUD=1", "OLLAMA_LOAD_TIMEOUT=20m",
	}
	if slots > 1 { // the engine sets this much memory aside for every chat
		env = append(env, "OLLAMA_CONTEXT_LENGTH="+strconv.Itoa(chatContext(a)))
	}
	if a.VRAM <= 0 {
		env = append(env, "CUDA_VISIBLE_DEVICES=-1", "HIP_VISIBLE_DEVICES=-1", "ROCR_VISIBLE_DEVICES=-1", "OLLAMA_VULKAN=0")
	} else if kept := hw.VRAMGB - a.VRAM; kept > 0 { // what the engine must leave free on each GPU
		env = append(env, fmt.Sprintf("OLLAMA_GPU_OVERHEAD=%d", int64(kept)<<30/int64(max(1, hw.GPUs))))
	}
	if oldNvidia() && hasLib(bin, "cuda_v12") {
		// Ollama's newer GPU library has no ready code for these cards: the driver would compile it for
		// many minutes at the first start. The older library starts in seconds.
		env = append(env, "OLLAMA_LLM_LIBRARY=cuda_v12")
	}
	if err := os.MkdirAll(h.modelsDir(), 0o755); err != nil {
		return err
	}
	box, err := engineSandbox(bin, h.modelsDir(), dataDir())
	if err != nil {
		return err
	}
	env = append(env, box...)
	if _, err := h.group.Start("model engine", h.limits(), "", env, filepath.Join(configDir(), "ollama.log"), bin, "serve"); err != nil {
		return err
	}
	for i := 0; i < 80; i++ {
		time.Sleep(250 * time.Millisecond)
		if h.ollama.Running() {
			h.mu.Lock()
			h.slots = slots
			h.mu.Unlock()
			if a.VRAM > 0 && hw.VRAMGB > 0 && !seesGPU() {
				h.logf("warn", "The model engine can't use this GPU, so models run on the CPU, slowly. Update the GPU driver, or install Ollama again")
			}
			return nil
		}
		if !h.group.running("model engine") {
			break
		}
	}
	return errors.New("the model engine did not start; see ollama.log in the app's folder")
}

// oldNvidia: every NVIDIA GPU here is older than the RTX 30 series (compute capability below 8).
func oldNvidia() bool {
	out, err := run("nvidia-smi", "--query-gpu=compute_cap", "--format=csv,noheader")
	if err != nil {
		return false
	}
	for _, l := range strings.Fields(out) {
		if v, err := strconv.ParseFloat(l, 64); err != nil || v >= 8 {
			return false
		}
	}
	return strings.TrimSpace(out) != ""
}

// seesGPU reads the engine's own report of what it can compute on.
func seesGPU() bool {
	for i := 0; i < 20; i++ { // it is written about when the engine starts to answer
		b, _ := os.ReadFile(filepath.Join(configDir(), "ollama.log"))
		found := false
		for _, l := range strings.Split(string(b), "\n") {
			if strings.Contains(l, "inference compute") {
				found = true
				if !strings.Contains(l, "library=cpu") {
					return true
				}
			}
		}
		if found {
			return false
		}
		time.Sleep(250 * time.Millisecond)
	}
	return true // not reported: no reason to warn
}

func portBusy(port int) bool {
	l, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", port))
	if err != nil {
		return true
	}
	l.Close()
	return false
}

func (g *Group) running(name string) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.procs[name].Alive()
}

func (g *Group) stop(name string) {
	g.mu.Lock()
	p := g.procs[name]
	g.mu.Unlock()
	if p.Alive() {
		p.Stop()
	}
}

func (h *Host) limits() Limits {
	a := h.allocation()
	return Limits{CPU: a.CPU, RAM: a.RAM}
}

// modelsDir is where shared models live: the owner's own Ollama folder if it already has models and
// is writable (no second download), else the app's folder.
func (h *Host) modelsDir() string {
	if h.cfg.ModelsDir == "" {
		d := userModelsDir()
		if st, err := os.Stat(filepath.Join(d, "manifests")); err != nil || !st.IsDir() || !writable(d) {
			d = filepath.Join(dataDir(), "models")
		}
		h.cfg.ModelsDir = d
		_ = h.cfg.save()
	}
	return h.cfg.ModelsDir
}

func writable(dir string) bool {
	f, err := os.CreateTemp(dir, ".gh0st-*")
	if err != nil {
		return false
	}
	f.Close()
	return os.Remove(f.Name()) == nil
}

type loadedModel struct {
	Name     string `json:"name"`
	Size     int64  `json:"size"`
	SizeVRAM int64  `json:"size_vram"`
}

func (o *Ollama) Loaded() []loadedModel {
	r, err := o.client.Get(o.Base + "/api/ps")
	if err != nil {
		return nil
	}
	defer r.Body.Close()
	var out struct {
		Models []loadedModel `json:"models"`
	}
	_ = json.NewDecoder(r.Body).Decode(&out)
	return out.Models
}

// Load brings a model into memory without asking it anything.
func (o *Ollama) Load(ctx context.Context, model string) error {
	req, _ := http.NewRequestWithContext(ctx, "POST", o.Base+"/api/generate", strings.NewReader(fmt.Sprintf(`{"model":%q}`, model)))
	r, err := (&http.Client{}).Do(req)
	if err != nil {
		return err
	}
	defer r.Body.Close()
	if r.StatusCode != 200 {
		return fmt.Errorf("HTTP %d", r.StatusCode)
	}
	_, err = io.Copy(io.Discard, r.Body)
	return err
}

func (o *Ollama) Unload(model string) {
	r, err := o.client.Post(o.Base+"/api/generate", "application/json", strings.NewReader(fmt.Sprintf(`{"model":%q,"keep_alive":0}`, model)))
	if err == nil {
		r.Body.Close()
	}
}

// ---- storage ------------------------------------------------------------------------------------

func dirSize(dir string) int64 {
	var sum int64
	_ = filepath.WalkDir(dir, func(_ string, d os.DirEntry, err error) error {
		if err == nil && d.Type().IsRegular() {
			if i, err := d.Info(); err == nil {
				sum += i.Size()
			}
		}
		return nil
	})
	return sum
}

// StorageUsed is what counts against the storage share: shared models, chain data and science data.
func (h *Host) StorageUsed() int64 {
	sum := dirSize(dataDir())
	if m := h.modelsDir(); !strings.HasPrefix(m, dataDir()+string(filepath.Separator)) {
		sum += dirSize(m)
	}
	return sum
}

func (h *Host) storageLeft() int64 { return int64(h.allocation().Storage)*1e9 - h.StorageUsed() }

var registry = "https://registry.ollama.ai"

// modelSize asks the model library how big a download is, before starting it.
func modelSize(model string) (int64, error) {
	name, tag, ok := strings.Cut(model, ":")
	if !ok {
		tag = "latest"
	}
	if !strings.Contains(name, "/") {
		name = "library/" + name
	}
	if strings.Count(name, "/") != 1 {
		return 0, errors.New("only models from ollama.com are supported")
	}
	c := &http.Client{Timeout: 20 * time.Second}
	req, _ := http.NewRequest("GET", fmt.Sprintf("%s/v2/%s/manifests/%s", registry, name, tag), nil)
	req.Header.Set("Accept", "application/vnd.docker.distribution.manifest.v2+json")
	r, err := c.Do(req)
	if err != nil {
		return 0, err
	}
	defer r.Body.Close()
	if r.StatusCode != 200 {
		return 0, fmt.Errorf("model not found (HTTP %d)", r.StatusCode)
	}
	var m struct {
		Config struct{ Size int64 }
		Layers []struct{ Size int64 }
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&m); err != nil {
		return 0, err
	}
	n := m.Config.Size
	for _, l := range m.Layers {
		n += l.Size
	}
	return n, nil
}

// fits says whether a model can run inside the GPU memory and RAM shared (about 1 GB is needed on top of its size).
func fits(size int64, a Allocation) bool {
	return size+1<<30 <= int64(a.VRAM+max(minRAM, a.RAM))<<30
}

// ---- upload speed -------------------------------------------------------------------------------

// Bucket limits everything this app sends to other computers, all connections together.
type Bucket struct {
	mu   sync.Mutex
	mbps int
	next time.Time
}

func (b *Bucket) Set(mbps int) { b.mu.Lock(); b.mbps = max(1, mbps); b.mu.Unlock() }

func (b *Bucket) wait(n int) {
	b.mu.Lock()
	now := time.Now()
	if b.next.Before(now) {
		b.next = now
	}
	at := b.next
	b.next = b.next.Add(time.Duration(float64(n) * 8 / float64(max(1, b.mbps)*1e6) * float64(time.Second)))
	b.mu.Unlock()
	time.Sleep(time.Until(at))
}

type slowConn struct {
	net.Conn
	b *Bucket
}

func (c slowConn) Write(p []byte) (int, error) {
	sent := 0
	for len(p) > 0 {
		n := min(len(p), 8192)
		c.b.wait(n)
		w, err := c.Conn.Write(p[:n])
		sent += w
		if err != nil {
			return sent, err
		}
		p = p[n:]
	}
	return sent, nil
}

type slowListener struct {
	net.Listener
	b *Bucket
}

func (l slowListener) Accept() (net.Conn, error) {
	c, err := l.Listener.Accept()
	if err != nil {
		return nil, err
	}
	return slowConn{c, l.b}, nil
}
