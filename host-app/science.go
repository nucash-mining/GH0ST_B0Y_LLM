package main

import (
	"crypto/md5"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// Science runs GPU work for Kessler@Home, which GooseCoin rewards, while no LLM job needs the GPU.
// It uses its own copy of the BOINC client inside the limits. Before an LLM job the GPU work is
// paused, and it goes on from its last save when the GPU has been free for a while. The pauses are
// timed and renewed, never lasting, so nothing stays switched off if this app stops.
const (
	sciencePort = 17875
	kessler     = "https://kesslerathome.org/"
	holdSeconds = 60
)

type Science struct {
	h      *Host
	mu     sync.Mutex // one conversation with BOINC at a time
	paused atomic.Bool

	st       sync.Mutex
	status   string
	account  string
	tasks    int
	gpuPids  []int // its processes on the GPU, for the GPU speed limit
	credit   float64
	lastSeen string
}

type ScienceState struct {
	Installed bool    `json:"installed"`
	Status    string  `json:"status"`
	Account   string  `json:"account"`
	Tasks     int     `json:"tasks"`
	Credit    float64 `json:"credit"`
}

func scienceDir() string { return filepath.Join(dataDir(), "science") }

func findBoinc() string {
	names := []string{"/usr/bin/boinc", "/usr/local/bin/boinc", "/usr/bin/boinc-client", "/run/current-system/sw/bin/boinc"}
	if runtime.GOOS == "windows" {
		names = []string{filepath.Join(os.Getenv("ProgramFiles"), "BOINC", "boinc.exe")}
	}
	if p, err := exec.LookPath("boinc"); err == nil {
		return p
	}
	for _, p := range names {
		if st, err := os.Stat(p); err == nil && !st.IsDir() {
			return p
		}
	}
	return ""
}

func (s *Science) State() ScienceState {
	s.st.Lock()
	defer s.st.Unlock()
	return ScienceState{findBoinc() != "", s.status, s.account, s.tasks, s.credit}
}

func (s *Science) say(status string) {
	s.st.Lock()
	changed := s.status != status
	s.status = status
	s.st.Unlock()
	if changed && status != "" {
		s.h.logf("info", "Science: %s", status)
	}
}

const sciencePrefs = `<global_preferences>
<run_if_user_active>1</run_if_user_active>
<run_gpu_if_user_active>1</run_gpu_if_user_active>
<run_on_batteries>0</run_on_batteries>
<suspend_cpu_usage>0</suspend_cpu_usage>
<max_ncpus_pct>1</max_ncpus_pct>
<disk_interval>15</disk_interval>
<disk_max_used_gb>%d</disk_max_used_gb>
<max_bytes_sec_up>%d</max_bytes_sec_up>
<work_buf_min_days>0.01</work_buf_min_days>
<work_buf_additional_days>0.01</work_buf_additional_days>
</global_preferences>
`

func (s *Science) Start() error {
	bin := findBoinc()
	if bin == "" {
		return errors.New("BOINC is not installed")
	}
	a := s.h.allocation()
	if a.VRAM < 1 {
		return errors.New("science needs some GPU memory: share at least 1 GB")
	}
	if s.h.group.running("science") {
		return nil
	}
	left := s.h.storageLeft() + dirSize(scienceDir())
	if left < 1e9 {
		return errors.New("science needs 1 GB of the storage share")
	}
	if portBusy(sciencePort) {
		return fmt.Errorf("port %d is used by another program", sciencePort)
	}
	if err := os.MkdirAll(scienceDir(), 0o700); err != nil {
		return err
	}
	prefs := fmt.Sprintf(sciencePrefs, min(5, left/1e9), max(1, a.Bandwidth)*125000)
	if err := os.WriteFile(filepath.Join(scienceDir(), "global_prefs_override.xml"), []byte(prefs), 0o600); err != nil {
		return err
	}
	_, err := s.h.group.Start("science", s.h.limits(), scienceDir(), nil, filepath.Join(configDir(), "science.log"), bin,
		"--dir", scienceDir(), "--gui_rpc_port", strconv.Itoa(sciencePort), "--allow_multiple_clients")
	if err != nil {
		return err
	}
	s.paused.Store(false)
	s.say("starting")
	return nil
}

func (s *Science) Stop() {
	s.h.throttle.Set(100, nil)
	s.h.group.stop("science")
	s.say("")
}

func tag(xml, name string) string {
	m := regexp.MustCompile("<" + name + ">([^<]*)</" + name + ">").FindStringSubmatch(xml)
	if m == nil {
		return ""
	}
	return strings.TrimSpace(m[1])
}

// rpc signs in to our BOINC client's control port, sends the requests and returns the last answer.
func (s *Science) rpc(requests ...string) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	pw, err := os.ReadFile(filepath.Join(scienceDir(), "gui_rpc_auth.cfg"))
	if err != nil {
		return "", err
	}
	c, err := net.DialTimeout("tcp", fmt.Sprintf("127.0.0.1:%d", sciencePort), 5*time.Second)
	if err != nil {
		return "", err
	}
	defer c.Close()
	ask := func(body string) (string, error) {
		_ = c.SetDeadline(time.Now().Add(10 * time.Second))
		if _, err := io.WriteString(c, "<boinc_gui_rpc_request>\n"+body+"\n</boinc_gui_rpc_request>\n\x03"); err != nil {
			return "", err
		}
		var out []byte
		b := make([]byte, 65536)
		for len(out) == 0 || out[len(out)-1] != 3 {
			n, err := c.Read(b)
			if err != nil {
				return "", err
			}
			out = append(out, b[:n]...)
		}
		return string(out[:len(out)-1]), nil
	}
	a, err := ask("<auth1/>")
	if err != nil {
		return "", err
	}
	sum := md5.Sum([]byte(tag(a, "nonce") + strings.TrimSpace(string(pw))))
	a, err = ask("<auth2>\n<nonce_hash>" + hex.EncodeToString(sum[:]) + "</nonce_hash>\n</auth2>")
	if err != nil {
		return "", err
	}
	if !strings.Contains(a, "<authorized") {
		return "", errors.New("BOINC refused the sign-in")
	}
	for _, q := range requests {
		if a, err = ask(q); err != nil {
			return "", err
		}
		if strings.Contains(a, "<error") || strings.Contains(a, "<unauthorized") {
			return "", errors.New("BOINC refused the request")
		}
	}
	return a, nil
}

func (s *Science) project() (string, error) {
	a, err := s.rpc("<get_project_status/>")
	for _, p := range strings.Split(a, "<project>")[1:] {
		if strings.Contains(tag(p, "master_url"), "kesslerathome.org") {
			return p, err
		}
	}
	return "", err
}

var accountKey = regexp.MustCompile(`^\d+_[0-9a-f]{32}$`)

// SignIn attaches the client to the owner's Kessler@Home account. BOINC keeps the key; this app doesn't.
func (s *Science) SignIn(key string) error {
	key = strings.TrimSpace(key)
	if !accountKey.MatchString(key) {
		return errors.New("that isn't an account key: it is a number, _ and 32 letters and digits")
	}
	if err := s.Start(); err != nil {
		return err
	}
	for i := 0; ; i++ {
		if _, err := s.rpc("<get_cc_status/>"); err == nil {
			break
		} else if i > 40 {
			return fmt.Errorf("BOINC does not answer: %v", err)
		}
		time.Sleep(500 * time.Millisecond)
	}
	detach := "<project_detach>\n<project_url>" + kessler + "</project_url>\n</project_detach>"
	if p, _ := s.project(); p != "" { // a different account, or one that was never accepted
		_, _ = s.rpc(detach)
		time.Sleep(3 * time.Second)
	}
	if _, err := s.rpc("<project_attach>\n<project_url>" + kessler + "</project_url>\n<authenticator>" + key + "</authenticator>\n<project_name>Kessler@home</project_name>\n</project_attach>"); err != nil {
		return err
	}
	for i := 0; i < 45; i++ { // the project names the account once it accepts the key
		time.Sleep(2 * time.Second)
		if p, _ := s.project(); tag(p, "user_name") != "" {
			s.h.logf("ok", "Signed in to Kessler@Home")
			return nil
		}
	}
	_, _ = s.rpc(detach) // a wrong key would otherwise block the right one
	return errors.New("Kessler@Home did not accept the key, or did not answer. Check it and try again")
}

// hold pauses GPU science for a minute, unless it is already paused for longer.
func (s *Science) hold() error {
	a, err := s.rpc("<get_cc_status/>")
	if err != nil {
		return err
	}
	left, _ := strconv.ParseFloat(tag(a, "gpu_mode_delay"), 64)
	if tag(a, "gpu_mode") == "3" && (tag(a, "gpu_mode_perm") == "3" || left > holdSeconds) {
		return nil
	}
	_, err = s.rpc(fmt.Sprintf("<set_gpu_mode>\n<never/>\n<duration>%d</duration>\n</set_gpu_mode>", holdSeconds))
	return err
}

var gpuClass = regexp.MustCompile("cuda|opencl|hip|nvidia|ati")

// onGPU counts all tasks and lists the processes of those on the GPU, or still leaving it.
func (s *Science) onGPU() (tasks int, pids []int, err error) {
	a, err := s.rpc("<get_results>\n<active_only>0</active_only>\n</get_results>")
	if err != nil {
		return 0, nil, err
	}
	for _, t := range strings.Split(a, "<result>")[1:] {
		tasks++
		st := tag(t, "active_task_state")
		if (strings.Contains(tag(t, "resources"), "GPU") || gpuClass.MatchString(tag(t, "plan_class"))) && (st == "1" || st == "8") {
			pid, _ := strconv.Atoi(tag(t, "pid"))
			pids = append(pids, pid)
		}
	}
	return tasks, pids, nil
}

// YieldGPU makes room for an LLM job: science pauses and leaves the GPU. A BOINC that doesn't answer
// is stopped, so it can never be in the way of a job.
func (s *Science) YieldGPU() {
	if !s.h.group.running("science") {
		return
	}
	t0 := time.Now()
	s.paused.Store(true)
	s.h.throttle.Set(100, nil) // a paused program could not leave the GPU
	err := s.hold()
	for err == nil && time.Since(t0) < 20*time.Second {
		var pids []int
		if _, pids, err = s.onGPU(); len(pids) == 0 {
			break
		}
		time.Sleep(250 * time.Millisecond)
	}
	if err != nil {
		s.h.logf("warn", "Science did not answer, so it was stopped for this job (%v)", err)
		s.h.group.stop("science")
	}
	s.st.Lock()
	s.gpuPids = nil
	s.st.Unlock()
	s.say(fmt.Sprintf("paused for LLM work (GPU free after %.1f s)", time.Since(t0).Seconds()))
}

// look runs every few seconds: it keeps science paused while the LLM has the GPU and lets it go on after.
func (s *Science) look() {
	if !s.h.cfg.Science {
		return
	}
	if !s.h.group.running("science") {
		if err := s.Start(); err != nil {
			s.say(err.Error())
		}
		return
	}
	busy := s.h.busy()
	for _, m := range s.h.ollama.Loaded() {
		busy = busy || m.SizeVRAM > 0
	}
	if busy {
		_ = s.hold()
		if !s.paused.Load() {
			s.say("paused for LLM work")
		}
		s.paused.Store(true)
		return
	}
	s.paused.Store(false)
	p, err := s.project()
	if err != nil {
		return // still starting
	}
	name := tag(p, "user_name")
	credit, _ := strconv.ParseFloat(tag(p, "user_total_credit"), 64)
	tasks, pids, err := s.onGPU()
	s.st.Lock()
	s.account, s.credit, s.tasks, s.gpuPids = name, credit, tasks, pids
	s.st.Unlock()
	switch {
	case err != nil:
		return
	case name == "":
		s.say("waiting for your Kessler@Home account key")
	case len(pids) > 0:
		if used, limit := gpuMemory(s.h.group.Pids("science")), int64(s.h.allocation().VRAM)<<30; used > limit {
			_ = s.hold()
			s.say(fmt.Sprintf("paused: its work needs %.1f GB of GPU memory and you share %d GB", float64(used)/(1<<30), limit>>30))
			return
		}
		s.say("working on the GPU")
	case tasks > 0:
		s.say("has work, waiting for the GPU to be free")
	default:
		s.say("waiting for work from Kessler@Home")
	}
}

// gpuMemory is the GPU memory these processes hold, in bytes (NVIDIA; 0 where it can't be read).
func gpuMemory(pids []int) int64 {
	mine := map[int]bool{}
	for _, p := range pids {
		mine[p] = true
	}
	out, err := run("nvidia-smi", "--query-compute-apps=pid,used_memory", "--format=csv,noheader,nounits")
	if err != nil {
		return 0
	}
	var sum int64
	for _, l := range strings.Split(out, "\n") {
		a, b, _ := strings.Cut(l, ",")
		pid, _ := strconv.Atoi(strings.TrimSpace(a))
		mib, _ := strconv.ParseInt(strings.TrimSpace(b), 10, 64)
		if mine[pid] {
			sum += mib << 20
		}
	}
	return sum
}
