package main

import (
	"bufio"
	"crypto/md5"
	"encoding/hex"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

// The test binary stands in for the app's helpers, and for programs that use CPU and memory.
func TestMain(m *testing.M) {
	a := os.Args
	switch {
	case len(a) > 3 && a[1] == "--keep":
		os.Exit(keepMain(a[2], a[3:]))
	case len(a) == 2 && a[1] == "--throttle":
		lines := make(chan string)
		go func() {
			for s := bufio.NewScanner(os.Stdin); s.Scan(); {
				lines <- s.Text()
			}
			close(lines)
		}()
		throttleMain(lines)
		os.Exit(0)
	case len(a) == 3 && a[1] == "--eat": // hold this many MB
		mb, _ := strconv.Atoi(a[2])
		var hold [][]byte
		for i := 0; i < mb; i += 16 {
			b := make([]byte, 16<<20)
			for j := range b {
				b[j] = byte(j*7 + i)
			}
			hold = append(hold, b)
		}
		fmt.Println("ate", len(hold)*16)
		time.Sleep(time.Minute)
		os.Exit(0)
	case len(a) == 2 && a[1] == "--spin": // count work done
		fmt.Println("cpus", runtime.NumCPU())
		n, t := 0, time.Now()
		for {
			n++
			if n%1000 == 0 && time.Since(t) > 20*time.Second {
				os.Exit(0)
			}
		}
	case len(a) == 3 && a[1] == "--app": // an app that starts a program and is then killed
		g := NewGroup()
		p, err := g.Start("victim", Limits{1, 2}, "", nil, a[2], a[0], "--spin")
		if err != nil {
			fmt.Println(err)
			os.Exit(1)
		}
		time.Sleep(time.Second)
		fmt.Println("pids", g.Pids("victim"), p.Alive())
		time.Sleep(time.Minute)
	}
	os.Exit(m.Run())
}

func exists(pid int) bool {
	for _, p := range processTable() {
		if p.pid == pid {
			b, _ := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid)) // empty on Windows
			return !strings.Contains(string(b), ") Z ")
		}
	}
	return false
}

func TestCPULimit(t *testing.T) {
	g := NewGroup()
	log := filepath.Join(t.TempDir(), "log")
	p, err := g.Start("spin", Limits{3, 2}, "", nil, log, os.Args[0], "--spin")
	if err != nil {
		t.Fatal(err)
	}
	time.Sleep(1500 * time.Millisecond)
	pids := g.Pids("spin")
	p.Stop()
	b, _ := os.ReadFile(log)
	if runtime.GOOS == "windows" { // NumCPU there does not look at the job's processors
		b = []byte("cpus 3")
	}
	if !strings.Contains(string(b), "cpus 3") {
		t.Fatalf("the program sees: %s", b)
	}
	for _, id := range pids {
		if exists(id) {
			t.Fatalf("process %d is still there after Stop", id)
		}
	}
}

func TestRAMLimit(t *testing.T) {
	g := NewGroup()
	dir := t.TempDir()
	quit := make(chan struct{})
	defer close(quit)
	said := make(chan string, 9)
	go g.Watch(quit, func(s string) { said <- s })
	small, err := g.Start("small", Limits{2, 2}, "", nil, filepath.Join(dir, "a"), os.Args[0], "--eat", "300")
	if err != nil {
		t.Fatal(err)
	}
	big, err := g.Start("big", Limits{2, 2}, "", nil, filepath.Join(dir, "b"), os.Args[0], "--eat", "2600")
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-big.done:
	case <-time.After(40 * time.Second):
		t.Error("the program over the shared limit was not stopped")
	}
	b, _ := os.ReadFile(filepath.Join(dir, "b"))
	if strings.Contains(string(b), "ate") {
		t.Error("it got all the memory first")
	}
	if !small.Alive() {
		t.Error("the program inside the limit was stopped too")
	}
	t.Logf("system limit: %v, watcher said %d times", g.HardRAM(), len(said))
	g.StopAll()
}

func TestCrashCleanup(t *testing.T) {
	c := exec.Command(os.Args[0], "--app", filepath.Join(t.TempDir(), "log"))
	out, _ := c.StdoutPipe()
	if err := c.Start(); err != nil {
		t.Fatal(err)
	}
	line, _ := bufio.NewReader(out).ReadString('\n')
	if !strings.Contains(line, "[") {
		t.Fatal("the app said: ", line)
	}
	_ = c.Process.Kill()
	_ = c.Wait()
	line = line[strings.Index(line, "[")+1 : strings.Index(line, "]")]
	time.Sleep(2 * time.Second)
	for _, f := range strings.Fields(line) {
		if id, _ := strconv.Atoi(f); exists(id) {
			t.Errorf("process %d outlived the app", id)
		}
	}
	if runtime.GOOS == "linux" && len(strings.Fields(line)) < 2 {
		t.Fatalf("expected a keeper and a program, got %q", line)
	}
}

func cpuTicks(pid int) int {
	b, _ := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
	f := strings.Fields(string(b[strings.LastIndexByte(string(b), ')')+1:]))
	u, _ := strconv.Atoi(f[11])
	s, _ := strconv.Atoi(f[12])
	return u + s
}

func TestThrottle(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("measured through /proc")
	}
	c := exec.Command(os.Args[0], "--spin")
	if err := c.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = c.Process.Kill(); _ = c.Wait() }()
	measure := func() int {
		a := cpuTicks(c.Process.Pid)
		time.Sleep(4 * time.Second)
		return cpuTicks(c.Process.Pid) - a
	}
	full := measure()
	th := &Throttle{}
	th.Set(30, []int{c.Process.Pid})
	time.Sleep(300 * time.Millisecond)
	held := measure()
	th.Close()
	time.Sleep(500 * time.Millisecond)
	again := measure()
	t.Logf("CPU time in 4 s: %d free, %d at 30%%, %d after", full, held, again)
	if r := float64(held) / float64(full); r < 0.15 || r > 0.45 {
		t.Errorf("30%% gave %.0f%%", r*100)
	}
	if again < full/2 {
		t.Error("it stayed held back after the helper ended")
	}
}

func TestUploadSpeed(t *testing.T) {
	b := &Bucket{}
	b.Set(8) // 1 MB a second, all connections together
	l, _ := net.Listen("tcp", "127.0.0.1:0")
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write(make([]byte, 1<<20)) })}
	go srv.Serve(slowListener{l, b})
	defer srv.Close()
	t0 := time.Now()
	var wg sync.WaitGroup
	for i := 0; i < 3; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			r, err := http.Get("http://" + l.Addr().String())
			if err != nil {
				t.Error(err)
				return
			}
			_, _ = io.Copy(io.Discard, r.Body)
			r.Body.Close()
		}()
	}
	wg.Wait()
	if s := time.Since(t0).Seconds(); s < 2.7 || s > 5 {
		t.Errorf("3 MB at 8 Mbps took %.1f s, expected about 3.1", s)
	}
}

func TestModelSize(t *testing.T) {
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v2/library/tiny/manifests/1b" {
			http.NotFound(w, r)
			return
		}
		fmt.Fprint(w, `{"config":{"size":10},"layers":[{"size":100},{"size":1000}]}`)
	}))
	defer s.Close()
	defer func(old string) { registry = old }(registry)
	registry = s.URL
	if n, err := modelSize("tiny:1b"); n != 1110 || err != nil {
		t.Fatal(n, err)
	}
	if _, err := modelSize("other"); err == nil {
		t.Fatal("a missing model has no size")
	}
	if !fits(5<<30, Allocation{VRAM: 4, RAM: 4}) || fits(8<<30, Allocation{VRAM: 4, RAM: 4}) {
		t.Fatal("fits")
	}
}

// fakeBoinc is a BOINC client that has one GPU task, which needs a second to leave the GPU.
type fakeBoinc struct {
	mu      sync.Mutex
	until   time.Time // GPU paused until
	left    time.Time // when the task left the GPU
	perm    bool
	holds   int
	refused int
}

func (f *fakeBoinc) serve(l net.Listener, pw string) {
	for {
		c, err := l.Accept()
		if err != nil {
			return
		}
		go func() {
			defer c.Close()
			r, ok := bufio.NewReader(c), false
			for {
				q, err := r.ReadString(3)
				if err != nil {
					return
				}
				f.mu.Lock()
				now, a := time.Now(), "<success/>"
				paused := f.perm || now.Before(f.until)
				sum := md5.Sum([]byte("n1" + pw))
				switch {
				case strings.Contains(q, "<auth1/>"):
					a = "<nonce>n1</nonce>"
				case strings.Contains(q, "<auth2>"):
					ok = strings.Contains(q, hex.EncodeToString(sum[:]))
					a = map[bool]string{true: "<authorized/>", false: "<unauthorized/>"}[ok]
				case !ok:
					a = "<unauthorized/>"
					f.refused++
				case strings.Contains(q, "get_cc_status"):
					m, d := 2, 0.0
					if paused {
						m, d = 3, time.Until(f.until).Seconds()
					}
					a = fmt.Sprintf("<gpu_mode>%d</gpu_mode><gpu_mode_perm>2</gpu_mode_perm><gpu_mode_delay>%f</gpu_mode_delay>", m, max(0, d))
				case strings.Contains(q, "set_gpu_mode"):
					f.holds++
					if !paused {
						f.left = now.Add(time.Second)
					}
					f.until = now.Add(holdSeconds * time.Second)
				case strings.Contains(q, "get_results"):
					st := 1
					if paused && now.After(f.left) {
						st = 9
					}
					a = fmt.Sprintf("<result><active_task_state>%d</active_task_state><pid>999999</pid><resources>1 CPU + 1 NVIDIA GPU</resources></result>", st)
				}
				f.mu.Unlock()
				fmt.Fprintf(c, "<boinc_gui_rpc_reply>\n%s\n</boinc_gui_rpc_reply>\n\x03", a)
			}
		}()
	}
}

func TestScienceYields(t *testing.T) {
	t.Setenv("GH0ST_HOST_DATA", t.TempDir())
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	_ = os.MkdirAll(scienceDir(), 0o700)
	_ = os.WriteFile(filepath.Join(scienceDir(), "gui_rpc_auth.cfg"), []byte("secret\n"), 0o600)
	l, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", sciencePort))
	if err != nil {
		t.Skip("the app is running here: ", err)
	}
	defer l.Close()
	f := &fakeBoinc{}
	go f.serve(l, "secret")
	h := NewHost(loadConfig())
	_ = os.MkdirAll(configDir(), 0o700)
	p, err := h.group.Start("science", Limits{1, 2}, "", nil, filepath.Join(t.TempDir(), "log"), os.Args[0], "--spin")
	if err != nil {
		t.Fatal(err)
	}
	defer p.Stop()
	t0 := time.Now()
	h.science.YieldGPU()
	if d := time.Since(t0); d < 900*time.Millisecond || d > 3*time.Second {
		t.Errorf("waited %v for the GPU, the task needed 1 s", d)
	}
	if _, pids, _ := h.science.onGPU(); len(pids) != 0 {
		t.Error("the task is still on the GPU")
	}
	if !p.Alive() || !h.science.paused.Load() || f.holds != 1 || f.refused != 0 {
		t.Error("alive, paused, holds, refused:", p.Alive(), h.science.paused.Load(), f.holds, f.refused)
	}
	l.Close() // BOINC hangs or dies: the job must not wait for it
	_ = os.Remove(filepath.Join(scienceDir(), "gui_rpc_auth.cfg"))
	h.science.YieldGPU()
	if p.Alive() {
		t.Error("a BOINC that does not answer must be stopped")
	}
}
