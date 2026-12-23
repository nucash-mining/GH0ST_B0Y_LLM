package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"time"
)

type Ollama struct {
	Base   string
	client *http.Client
	served *exec.Cmd // `ollama serve` started by this app, if any
}

type OllamaModel struct {
	Name    string `json:"name"`
	Size    int64  `json:"size"`
	Details struct {
		ParameterSize string `json:"parameter_size"`
		Quantization  string `json:"quantization_level"`
	} `json:"details"`
}

func NewOllama(base string) *Ollama {
	return &Ollama{Base: base, client: &http.Client{Timeout: 15 * time.Second}}
}

func (o *Ollama) Running() bool {
	r, err := o.client.Get(o.Base + "/api/tags")
	if err != nil {
		return false
	}
	r.Body.Close()
	return r.StatusCode == 200
}

func (o *Ollama) Models() ([]OllamaModel, error) {
	r, err := o.client.Get(o.Base + "/api/tags")
	if err != nil {
		return nil, err
	}
	defer r.Body.Close()
	var out struct {
		Models []OllamaModel `json:"models"`
	}
	if err := json.NewDecoder(r.Body).Decode(&out); err != nil {
		return nil, err
	}
	return out.Models, nil
}

func (o *Ollama) Version() string {
	r, err := o.client.Get(o.Base + "/api/version")
	if err != nil {
		return ""
	}
	defer r.Body.Close()
	var v struct {
		Version string `json:"version"`
	}
	_ = json.NewDecoder(r.Body).Decode(&v)
	return v.Version
}

// FindBinary returns the ollama executable, if it is installed.
func FindBinary() string {
	if p, err := exec.LookPath("ollama"); err == nil {
		return p
	}
	for _, p := range ollamaCandidates() {
		if st, err := os.Stat(p); err == nil && !st.IsDir() {
			return p
		}
	}
	return ""
}

// Serve starts `ollama serve` in the background if Ollama is installed but not running.
func (o *Ollama) Serve() error {
	if o.Running() {
		return nil
	}
	bin := FindBinary()
	if bin == "" {
		return errors.New("Ollama is not installed")
	}
	cmd := exec.Command(bin, "serve")
	hideWindow(cmd)
	cmd.Env = append(os.Environ(), "OLLAMA_HOST="+trimScheme(o.Base))
	logf, _ := os.OpenFile(filepath.Join(configDir(), "ollama.log"), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if logf != nil {
		cmd.Stdout, cmd.Stderr = logf, logf
	}
	if err := cmd.Start(); err != nil {
		return err
	}
	o.served = cmd
	go func() { _ = cmd.Wait() }()
	for i := 0; i < 40; i++ {
		time.Sleep(500 * time.Millisecond)
		if o.Running() {
			return nil
		}
	}
	return errors.New("Ollama did not start; see ollama.log in the app's folder")
}

func trimScheme(u string) string {
	for _, p := range []string{"http://", "https://"} {
		if len(u) > len(p) && u[:len(p)] == p {
			return u[len(p):]
		}
	}
	return u
}

type ChatResult struct {
	Content      string
	PromptTokens int
	OutputTokens int
	Duration     time.Duration
}

// Chat runs one job. Only decoding options pass through (see jobOptions).
func (o *Ollama) Chat(model string, messages json.RawMessage, options map[string]any) (ChatResult, error) {
	body := map[string]any{"model": model, "messages": messages, "stream": false}
	if len(options) > 0 {
		body["options"] = options
	}
	b, _ := json.Marshal(body)
	c := &http.Client{Timeout: 10 * time.Minute}
	t0 := time.Now()
	r, err := c.Post(o.Base+"/api/chat", "application/json", bytes.NewReader(b))
	if err != nil {
		return ChatResult{}, err
	}
	defer r.Body.Close()
	var out struct {
		Message struct {
			Content string `json:"content"`
		} `json:"message"`
		PromptEvalCount int    `json:"prompt_eval_count"`
		EvalCount       int    `json:"eval_count"`
		Error           string `json:"error"`
	}
	if err := json.NewDecoder(r.Body).Decode(&out); err != nil {
		return ChatResult{}, err
	}
	if out.Error != "" || r.StatusCode != 200 {
		return ChatResult{}, fmt.Errorf("ollama: %s (HTTP %d)", out.Error, r.StatusCode)
	}
	return ChatResult{out.Message.Content, out.PromptEvalCount, out.EvalCount, time.Since(t0)}, nil
}

// Pull downloads a model through the local Ollama, reporting progress.
func (o *Ollama) Pull(model string, progress func(status string, done, total int64)) error {
	b, _ := json.Marshal(map[string]any{"model": model, "name": model, "stream": true}) // "name" for older Ollama
	c := &http.Client{Timeout: 0}
	r, err := c.Post(o.Base+"/api/pull", "application/json", bytes.NewReader(b))
	if err != nil {
		return err
	}
	defer r.Body.Close()
	s := bufio.NewScanner(r.Body)
	s.Buffer(make([]byte, 64*1024), 1024*1024)
	for s.Scan() {
		var ev struct {
			Status    string `json:"status"`
			Total     int64  `json:"total"`
			Completed int64  `json:"completed"`
			Error     string `json:"error"`
		}
		if json.Unmarshal(s.Bytes(), &ev) != nil {
			continue
		}
		if ev.Error != "" {
			return errors.New(ev.Error)
		}
		progress(ev.Status, ev.Completed, ev.Total)
	}
	return s.Err()
}

// jobOptions keeps only randomness and length: a job can never change threads, context size,
// GPU use or anything else about how this machine runs Ollama.
func jobOptions(raw map[string]any, cpuThreads int) map[string]any {
	out := map[string]any{}
	num := func(k string) (float64, bool) {
		v, ok := raw[k]
		if !ok {
			return 0, false
		}
		f, ok := v.(float64)
		return f, ok
	}
	if v, ok := num("temperature"); ok {
		out["temperature"] = v
	}
	if v, ok := num("top_p"); ok {
		out["top_p"] = v
	}
	if v, ok := num("seed"); ok {
		out["seed"] = int(v)
	}
	if v, ok := num("top_k"); ok {
		out["top_k"] = int(v)
	}
	if v, ok := num("num_predict"); ok {
		n := int(v)
		if n < 1 {
			n = 1
		}
		if n > 4096 {
			n = 4096
		}
		out["num_predict"] = n
	}
	if cpuThreads > 0 {
		out["num_thread"] = cpuThreads
	}
	return out
}
