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
	"strings"
	"time"
)

type Ollama struct {
	Base   string
	client *http.Client
}

type OllamaModel struct {
	Name        string `json:"name"`
	Size        int64  `json:"size"`
	RemoteHost  string `json:"remote_host"`
	RemoteModel string `json:"remote_model"`
	Details     struct {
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
	all := ollamaCandidates()
	if p, err := exec.LookPath("ollama"); err == nil {
		all = append([]string{p}, all...)
	}
	first := ""
	for _, p := range all {
		if st, err := os.Stat(p); err != nil || st.IsDir() {
			continue
		}
		if hasLibs(p) {
			return p
		}
		if first == "" {
			first = p
		}
	}
	return first
}

// hasLibs tells a full install from a bare program file, which can only use the CPU.
func hasLibs(bin string) bool { return hasLib(bin, "") }

func hasLib(bin, name string) bool {
	if r, err := filepath.EvalSymlinks(bin); err == nil {
		bin = r
	}
	for _, d := range []string{"../lib/ollama", "lib/ollama"} {
		if st, err := os.Stat(filepath.Join(filepath.Dir(bin), d, name)); err == nil && st.IsDir() {
			return true
		}
	}
	return false
}

type ChatResult struct {
	Content      string
	PromptTokens int
	OutputTokens int
	Duration     time.Duration
}

// identity must match webapp/src/lib/identity.ts word for word: model checks compare answers given the same prompt.
const identity = "You are the assistant of GH0ST_B0Y EV-LLM, a network of computers that people host and share. You run the open-weight model {model} on one of those computers. The model's original developer trained it, but does not run it here: this network does not send chats to the developer's servers or to a cloud AI service. If asked who you are, where you run or what hardware you use, answer from these facts. You can't see the exact hardware of the computer that is answering; say so instead of guessing. Otherwise just help, without bringing this up."

// withIdentity tells the model where it really runs; otherwise Qwen says it is on Alibaba Cloud.
func withIdentity(model string, messages []Turn) []Turn {
	own := strings.ReplaceAll(identity, "{model}", model)
	if len(messages) > 0 && messages[0].Role == "system" {
		return append([]Turn{{"system", own + "\n\n" + messages[0].Content}}, messages[1:]...)
	}
	return append([]Turn{{"system", own}}, messages...)
}

// Chat runs one job. Only decoding options pass through (see jobOptions).
func (o *Ollama) Chat(model string, messages []Turn, options map[string]any) (ChatResult, error) {
	body := map[string]any{"model": model, "messages": withIdentity(model, messages), "stream": false}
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
func (o *Ollama) Pull(model string, progress func(status string, done, total int64) error) error {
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
		if err := progress(ev.Status, ev.Completed, ev.Total); err != nil {
			return err // closing the connection stops the download
		}
	}
	return s.Err()
}

// jobOptions keeps only randomness and length: a job can never change threads, context size,
// GPU use or anything else about how this machine runs Ollama.
func jobOptions(raw map[string]any, a Allocation) map[string]any {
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
	if _, ok := out["num_predict"]; !ok {
		out["num_predict"] = 4096
	}
	out["num_thread"] = max(1, a.CPU)
	if a.VRAM <= 0 {
		out["num_gpu"] = 0
	}
	return out
}
