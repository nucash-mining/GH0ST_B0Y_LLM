package main

import (
	"crypto/rand"
	"crypto/subtle"
	"embed"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io/fs"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

var modelName = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$`)

//go:embed ui
var uiFiles embed.FS

// The dashboard is served on 127.0.0.1 only. Every API call needs the per-install key (shown
// to the app window in the URL fragment), and the Host header must be the loopback address,
// so other web pages open in the same browser can't read or change anything (no CSRF, no DNS
// rebinding).
type Server struct {
	host *Host
	key  string
	port int
	quit chan struct{}
}

func keyPath() string { return filepath.Join(configDir(), "ui.key") }

func loadOrCreateKey() string {
	if b, err := os.ReadFile(keyPath()); err == nil && len(strings.TrimSpace(string(b))) >= 32 {
		return strings.TrimSpace(string(b))
	}
	buf := make([]byte, 24)
	_, _ = rand.Read(buf)
	k := hex.EncodeToString(buf)
	_ = os.MkdirAll(configDir(), 0o700)
	_ = os.WriteFile(keyPath(), []byte(k), 0o600)
	return k
}

func (s *Server) dashboardURL() string {
	return fmt.Sprintf("http://127.0.0.1:%d/#k=%s", s.port, s.key)
}

func (s *Server) okHost(r *http.Request) bool {
	h := r.Host
	return h == fmt.Sprintf("127.0.0.1:%d", s.port) || h == fmt.Sprintf("localhost:%d", s.port)
}

func (s *Server) authed(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !s.okHost(r) {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		if subtle.ConstantTimeCompare([]byte(r.Header.Get("X-Gh0st-Key")), []byte(s.key)) != 1 {
			http.Error(w, "missing or wrong key", http.StatusUnauthorized)
			return
		}
		if r.Method == http.MethodPost && !strings.HasPrefix(r.Header.Get("Content-Type"), "application/json") {
			http.Error(w, "json only", http.StatusUnsupportedMediaType)
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		next(w, r)
	}
}

func writeJSON(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(v)
}

func (s *Server) Listen() (net.Listener, error) {
	return net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", s.port))
}

func (s *Server) Serve(l net.Listener) error {
	mux := http.NewServeMux()
	sub, _ := fs.Sub(uiFiles, "ui")
	static := http.FileServer(http.FS(sub))
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if !s.okHost(r) {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		w.Header().Set("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'")
		w.Header().Set("X-Frame-Options", "DENY")
		static.ServeHTTP(w, r)
	})
	// Unauthenticated, constant reply: lets a second copy of the app find this one.
	mux.HandleFunc("/ping", func(w http.ResponseWriter, r *http.Request) { fmt.Fprint(w, "gh0st-host") })
	mux.HandleFunc("/api/state", s.authed(s.state))
	mux.HandleFunc("/api/config", s.authed(s.setConfig))
	mux.HandleFunc("/api/sharing", s.authed(s.setSharing))
	mux.HandleFunc("/api/ollama/start", s.authed(s.startOllama))
	mux.HandleFunc("/api/node", s.authed(s.setNode))
	mux.HandleFunc("/api/science", s.authed(s.setScience))
	mux.HandleFunc("/api/models/pull", s.authed(s.pull))
	mux.HandleFunc("/api/refresh", s.authed(s.refresh))
	mux.HandleFunc("/api/autostart", s.authed(s.setAutostart))
	mux.HandleFunc("/api/open", s.authed(s.open))
	mux.HandleFunc("/api/quit", s.authed(func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, map[string]bool{"ok": true})
		go func() { time.Sleep(300 * time.Millisecond); close(s.quit) }()
	}))
	srv := &http.Server{Handler: mux, ReadHeaderTimeout: 10 * time.Second}
	return srv.Serve(l)
}

func (s *Server) state(w http.ResponseWriter, r *http.Request) {
	h := s.host
	go h.RefreshMe(false)
	h.mu.Lock()
	pulls := map[string]PullState{}
	for k, v := range h.pulls {
		pulls[k] = *v
	}
	nJobs := len(h.jobs)
	recent := append([]JobRecord(nil), h.jobs[max(0, nJobs-50):]...)
	logs := append([]LogLine(nil), h.logs[max(0, len(h.logs)-150):]...)
	out := map[string]any{
		"version": appVersion, "hardware": h.hw, "sharing": h.sharing, "status": h.status, "error": h.lastError,
		"nodeId": h.nodeID, "lastBeat": h.lastBeat, "assigned": h.assigned, "recommended": h.recommend,
		"upgrades": h.upgrades, "hardwareGrew": h.hwGrew,
		"ollama": map[string]any{"running": h.ollamaUp, "installed": FindBinary() != "" || h.ollamaUp, "version": h.ollamaVer, "models": h.models},
		"chats":  len(h.running), "slots": h.slots, "pulls": pulls, "jobs": recent, "logs": logs,
		"me": h.me, "meError": h.meErr, "meAt": h.meAt,
		"config": map[string]any{
			"api": h.cfg.API, "hasToken": strings.TrimSpace(h.cfg.Token) != "", "allocation": h.cfg.Allocation,
			"hoursPerDay": h.cfg.HoursPerDay, "kwhPrice": h.cfg.KwhPrice, "autoPull": h.cfg.AutoPull, "gpuShare": h.cfg.GPUShare, "modelsDir": h.cfg.ModelsDir, "sharingOnStart": h.cfg.Sharing,
			"configDir": configDir(), "site": defaultSite,
		},
		"autostart": autostartEnabled(),
		"used":      h.used,
		"node":      map[string]any{"on": h.cfg.Node.On, "open": h.cfg.Node.Open, "port": nodeOpenPort, "installed": h.nodeInstalled(), "running": h.group.running("chain node"), "info": h.nodeInfo},
		"science":   map[string]any{"on": h.cfg.Science, "state": h.science.State()},
		"suggested": suggestedAllocation(h.hw),
	}
	h.mu.Unlock()
	out["energy"] = h.energyByModel()
	if wNow, ok := h.power.Now(); ok {
		out["gpuWattsNow"] = wNow
	}
	writeJSON(w, out)
}

func (s *Server) setConfig(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Token       *string     `json:"token"`
		API         *string     `json:"api"`
		Allocation  *Allocation `json:"allocation"`
		HoursPerDay *int        `json:"hoursPerDay"`
		KwhPrice    *float64    `json:"kwhPrice"`
		AutoPull    *bool       `json:"autoPull"`
		GPUShare    *int        `json:"gpuShare"`
		AckHardware bool        `json:"ackHardware"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<16)).Decode(&in); err != nil {
		http.Error(w, "bad json", http.StatusBadRequest)
		return
	}
	c := s.host.cfg
	restart, before := false, s.host.allocation()
	if in.Token != nil {
		t := strings.TrimSpace(*in.Token)
		if t != c.Token {
			c.Token, restart = t, true
		}
	}
	if in.API != nil {
		u, err := url.Parse(strings.TrimSpace(*in.API))
		if err != nil || (u.Scheme != "https" && !(u.Scheme == "http" && (u.Hostname() == "127.0.0.1" || u.Hostname() == "localhost"))) {
			http.Error(w, "the oracle URL must be https (or http on localhost)", http.StatusBadRequest)
			return
		}
		if c.API != strings.TrimRight(u.String(), "/") {
			c.API, restart = strings.TrimRight(u.String(), "/"), true
		}
	}
	if in.Allocation != nil {
		a := *in.Allocation
		clamp := func(v *int, hi int) {
			if *v < 0 {
				*v = 0
			}
			if hi > 0 && *v > hi {
				*v = hi
			}
		}
		hw := s.host.hw
		clamp(&a.VRAM, hw.VRAMGB)
		clamp(&a.CPU, hw.Threads)
		clamp(&a.RAM, hw.RAMGB)
		a.CPU, a.RAM = max(1, a.CPU), max(minRAM, a.RAM)
		clamp(&a.Storage, hw.DiskFreeGB+int(s.host.StorageUsed()/1e9))
		clamp(&a.Bandwidth, 10000)
		s.host.mu.Lock()
		c.Allocation = &a
		s.host.mu.Unlock()
	}
	if in.HoursPerDay != nil && *in.HoursPerDay >= 1 && *in.HoursPerDay <= 24 {
		c.HoursPerDay = *in.HoursPerDay
	}
	if in.KwhPrice != nil && *in.KwhPrice > 0 && *in.KwhPrice < 5 {
		c.KwhPrice = *in.KwhPrice
	}
	if in.GPUShare != nil {
		s.host.mu.Lock()
		c.GPUShare = min(100, max(10, *in.GPUShare))
		s.host.mu.Unlock()
	}
	if in.AutoPull != nil {
		c.AutoPull = *in.AutoPull
	}
	if err := c.save(); err != nil {
		http.Error(w, "could not save settings: "+err.Error(), http.StatusInternalServerError)
		return
	}
	if in.AckHardware {
		s.host.AckHardware()
	}
	if after := s.host.allocation(); after != before {
		go s.host.ApplyLimits()
	} else if restart && s.host.sharing {
		go func() { s.host.Stop(); _ = s.host.Start() }()
	}
	go s.host.RefreshMe(true)
	writeJSON(w, map[string]bool{"ok": true})
}

func (s *Server) setSharing(w http.ResponseWriter, r *http.Request) {
	var in struct {
		On bool `json:"on"`
	}
	_ = json.NewDecoder(http.MaxBytesReader(w, r.Body, 1024)).Decode(&in)
	var err error
	if in.On {
		err = s.host.Start()
	} else {
		go s.host.Stop()
	}
	s.host.cfg.Sharing = in.On && err == nil
	_ = s.host.cfg.save()
	if err != nil {
		writeJSON(w, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	writeJSON(w, map[string]bool{"ok": true})
}

func (s *Server) startOllama(w http.ResponseWriter, r *http.Request) {
	err := s.host.StartEngine()
	s.host.Refresh()
	if err != nil {
		writeJSON(w, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	writeJSON(w, map[string]bool{"ok": true})
}

func (s *Server) pull(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Model string `json:"model"`
	}
	_ = json.NewDecoder(http.MaxBytesReader(w, r.Body, 1024)).Decode(&in)
	m := strings.TrimSpace(in.Model)
	if !modelName.MatchString(m) {
		http.Error(w, "bad model name", http.StatusBadRequest)
		return
	}
	go s.host.Pull(m)
	writeJSON(w, map[string]bool{"ok": true})
}

func (s *Server) refresh(w http.ResponseWriter, r *http.Request) {
	s.host.Refresh()
	s.host.RefreshMe(true)
	writeJSON(w, map[string]bool{"ok": true})
}

func (s *Server) setAutostart(w http.ResponseWriter, r *http.Request) {
	var in struct {
		On bool `json:"on"`
	}
	_ = json.NewDecoder(http.MaxBytesReader(w, r.Body, 1024)).Decode(&in)
	if err := setAutostart(in.On); err != nil {
		writeJSON(w, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	writeJSON(w, map[string]bool{"ok": true})
}

// open shows a page in the user's browser; only the network's own sites and Ollama's.
func (s *Server) open(w http.ResponseWriter, r *http.Request) {
	var in struct {
		URL string `json:"url"`
	}
	_ = json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096)).Decode(&in)
	u, err := url.Parse(in.URL)
	allowed := map[string]bool{"llm.wattxchange.app": true, "ollama.com": true, "kesslerathome.org": true, "boinc.berkeley.edu": true, "wattxchange.app": true, "polygonscan.com": true, "github.com": true}
	if err != nil || u.Scheme != "https" || !allowed[u.Hostname()] {
		http.Error(w, "not an allowed address", http.StatusBadRequest)
		return
	}
	openBrowser(u.String())
	writeJSON(w, map[string]bool{"ok": true})
}

func (s *Server) setNode(w http.ResponseWriter, r *http.Request) {
	in := struct {
		On   bool `json:"on"`
		Open bool `json:"open"`
	}{}
	_ = json.NewDecoder(http.MaxBytesReader(w, r.Body, 1024)).Decode(&in)
	h := s.host
	h.cfg.Node.On, h.cfg.Node.Open = in.On, in.On && in.Open
	_ = h.cfg.save()
	var err error
	if !in.On {
		h.StopNode()
	} else if h.group.running("chain node") {
		err = h.openNode()
	} else {
		err = h.StartNode()
	}
	answer(w, err)
}

func (s *Server) setScience(w http.ResponseWriter, r *http.Request) {
	in := struct {
		On  bool   `json:"on"`
		Key string `json:"key"`
	}{}
	_ = json.NewDecoder(http.MaxBytesReader(w, r.Body, 1024)).Decode(&in)
	h := s.host
	var err error
	if in.Key != "" {
		err = h.science.SignIn(in.Key)
	} else if in.On {
		err = h.science.Start()
	} else {
		h.science.Stop()
	}
	if err == nil {
		h.cfg.Science = in.On || in.Key != ""
		_ = h.cfg.save()
	}
	answer(w, err)
}

func answer(w http.ResponseWriter, err error) {
	if err != nil {
		writeJSON(w, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	writeJSON(w, map[string]bool{"ok": true})
}
