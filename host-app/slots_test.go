package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestSlotsFor(t *testing.T) {
	for _, c := range []struct {
		name       string
		gb         float64
		vram, want int
	}{
		{"7B on 8 GB", 4.7, 8, 2}, {"3B on 8 GB", 2.0, 8, 8}, {"14B on 12 GB", 9, 12, 1}, {"7B on 24 GB", 4.7, 24, 8},
		{"30B on 24 GB", 19, 24, 1}, {"30B on two 24 GB cards", 19, 48, 8}, {"no GPU", 4.7, 0, 1},
	} {
		if got := slotsFor(int64(c.gb*1e9), Allocation{VRAM: c.vram}); got != c.want {
			t.Errorf("%s: %d chats, want %d", c.name, got, c.want)
		}
	}
}

// Three chats for one model and one for another, with room for two: two run side by side, the other
// model waits for its turn, and every chat gets its answer.
func TestChatsSideBySide(t *testing.T) {
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	var mu sync.Mutex
	queue := []Job{{ID: "a1", Model: "a"}, {ID: "a2", Model: "a"}, {ID: "b1", Model: "b"}, {ID: "a3", Model: "a"}}
	now, most, done, order := map[string]int{}, 0, map[string]bool{}, []string{}
	mixed := false
	engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/chat" {
			_, _ = w.Write([]byte(`{"models":[]}`))
			return
		}
		var in struct{ Model string }
		_ = json.NewDecoder(r.Body).Decode(&in)
		mu.Lock()
		now[in.Model]++
		order = append(order, in.Model)
		most, mixed = max(most, now["a"]+now["b"]), mixed || now["a"] > 0 && now["b"] > 0
		mu.Unlock()
		time.Sleep(1200 * time.Millisecond)
		mu.Lock()
		now[in.Model]--
		mu.Unlock()
		_, _ = w.Write([]byte(`{"message":{"content":"hi"},"prompt_eval_count":1,"eval_count":1}`))
	}))
	defer engine.Close()
	site := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		if r.Method == "GET" { // the rule of the site's /api/nodes/jobs
			running := r.URL.Query().Get("running")
			if len(queue) == 0 || running != "" && queue[0].Model != running {
				_, _ = w.Write([]byte(`{"job":null}`))
				return
			}
			j := queue[0]
			queue = queue[1:]
			_ = json.NewEncoder(w).Encode(map[string]any{"job": map[string]any{"id": j.ID, "model": j.Model, "messages": []Turn{{"user", "hi"}}}})
			return
		}
		var in struct{ Failed bool }
		_ = json.NewDecoder(r.Body).Decode(&in)
		done[strings.TrimPrefix(r.URL.Path, "/api/nodes/jobs/")] = !in.Failed
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer site.Close()

	h := NewHost(&Config{API: site.URL, Token: "t", Chats: 2, GPUShare: 100, Allocation: &Allocation{VRAM: 8, CPU: 2, RAM: 8}})
	h.ollama, h.slots, h.stop = NewOllama(engine.URL), 2, make(chan struct{})
	h.models = []OllamaModel{{Name: "a", Size: 1e9}, {Name: "b", Size: 1e9}}
	if _, err := h.group.Start("model engine", Limits{2, 2}, "", nil, filepath.Join(t.TempDir(), "x"), "/bin/sleep", "60"); err != nil {
		t.Skip(err)
	}
	defer h.group.StopAll()
	h.wg.Add(1)
	go h.jobLoop()
	for i := 0; i < 200; i++ {
		time.Sleep(100 * time.Millisecond)
		mu.Lock()
		n := len(done)
		mu.Unlock()
		if n == 4 {
			break
		}
	}
	close(h.stop)
	h.wg.Wait()
	if most != 2 || mixed {
		t.Errorf("%d chats at once (want 2), different models at once: %v", most, mixed)
	}
	if got := strings.Join(order, ""); got != "aaba" {
		t.Errorf("order %s, want aaba", got)
	}
	for _, id := range []string{"a1", "a2", "b1", "a3"} {
		if !done[id] {
			t.Errorf("%s has no answer", id)
		}
	}
	if h.busy() {
		t.Error("jobs are still counted as running")
	}
}

func TestSharedUse(t *testing.T) {
	alone, two := watchGPU(func() int { return 1 }), watchGPU(func() int { return 2 })
	time.Sleep(50 * time.Millisecond)
	if a, b := alone.Stop(), two.Stop(); a.share != 1 || b.share != 0.5 {
		t.Errorf("shares %v and %v, want 1 and 0.5", a.share, b.share)
	}
}
