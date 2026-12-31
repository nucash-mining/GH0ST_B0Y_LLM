//go:build linux

package main

import (
	"fmt"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"time"
	"unsafe"
)

const slice = "gh0sthost.slice"

type groupSys struct {
	checked bool
	hard    bool // systemd holds the RAM limit for all programs together
}

func systemd(args ...string) []string {
	if os.Geteuid() != 0 {
		return append([]string{"--user"}, args...)
	}
	return args
}

// HardRAM reports whether the kernel enforces the RAM limit (cgroup), rather than this app watching it.
func (g *Group) HardRAM() bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.hardRAM()
}

func (g *Group) hardRAM() bool {
	if !g.sys.checked {
		g.sys.checked = true
		if _, err := exec.LookPath("systemd-run"); err == nil {
			_, err = run("systemd-run", systemd("--scope", "-q", "--collect", "--slice="+slice, "-p", "MemoryMax=64M", "true")...)
			b, _ := os.ReadFile("/sys/fs/cgroup/cgroup.controllers")
			g.sys.hard = err == nil && strings.Contains(string(b), "memory")
		}
	}
	return g.sys.hard
}

// startLimited runs: [systemd scope in the shared slice] -> this program as keeper -> the program.
func (g *Group) startLimited(name string, l Limits, dir string, env []string, logf *os.File, exe string, args []string) (*Proc, error) {
	self, err := os.Executable()
	if err != nil {
		return nil, err
	}
	argv := append([]string{self, "--keep", strconv.Itoa(l.CPU), exe}, args...)
	if g.hardRAM() {
		if _, err := run("systemctl", systemd("start", slice)...); err != nil {
			return nil, fmt.Errorf("could not set up the RAM limit: %v", err)
		}
		if _, err := run("systemctl", systemd("set-property", "--runtime", slice, fmt.Sprintf("MemoryMax=%dG", l.RAM), "MemorySwapMax=0")...); err != nil {
			return nil, fmt.Errorf("could not set the RAM limit: %v", err)
		}
		argv = append(append([]string{"systemd-run"}, systemd("--scope", "-q", "--collect", "--slice="+slice, "--")...), argv...)
	}
	cmd := exec.Command(argv[0], argv[1:]...)
	cmd.Dir, cmd.Stdout, cmd.Stderr = dir, logf, logf
	cmd.Env = append(os.Environ(), env...)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	in, err := cmd.StdinPipe() // the keeper stops the program when this closes
	if err != nil {
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	p := &Proc{name: name, cmd: cmd, done: make(chan struct{}), stop: func() { _ = in.Close() }}
	go func() { _ = cmd.Wait(); close(p.done) }()
	return p, nil
}

// keepMain is the keeper: it binds itself to CPU processors, starts the program (which inherits that), and stops
// it when the app goes away.
func keepMain(cpus string, argv []string) int {
	n, _ := strconv.Atoi(cpus)
	runtime.LockOSThread()
	if err := bindCPUs(n); err != nil {
		fmt.Fprintln(os.Stderr, "CPU limit:", err)
		return 1
	}
	sandboxFromEnv()       // this thread only, which also starts the program
	r, w, err := os.Pipe() // stays open as long as the keeper lives
	if err != nil {
		return 1
	}
	c := exec.Command(argv[0], argv[1:]...)
	c.Stdin, c.Stdout, c.Stderr = r, os.Stdout, os.Stderr
	c.SysProcAttr = &syscall.SysProcAttr{Setpgid: true, Pdeathsig: syscall.SIGKILL}
	if err := c.Start(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	r.Close()
	defer w.Close()
	stop := make(chan struct{}, 2)
	sig := make(chan os.Signal, 1)
	signal.Notify(sig, syscall.SIGTERM, syscall.SIGINT, syscall.SIGHUP)
	go func() { <-sig; stop <- struct{}{} }()
	go func() {
		b := make([]byte, 1)
		for {
			if _, err := os.Stdin.Read(b); err != nil {
				stop <- struct{}{}
				return
			}
		}
	}()
	go func() {
		<-stop
		_ = syscall.Kill(-c.Process.Pid, syscall.SIGCONT)
		_ = syscall.Kill(-c.Process.Pid, syscall.SIGTERM)
		time.Sleep(12 * time.Second)
		_ = syscall.Kill(-c.Process.Pid, syscall.SIGKILL)
	}()
	err = c.Wait()
	_ = syscall.Kill(-c.Process.Pid, syscall.SIGKILL) // helpers it left behind
	if err != nil {
		return 1
	}
	return 0
}

// bindCPUs keeps this thread, and what it starts, on n of the processors it may use now.
func bindCPUs(n int) error {
	var mask [128]uint64
	size, _, e := syscall.RawSyscall(syscall.SYS_SCHED_GETAFFINITY, 0, unsafe.Sizeof(mask), uintptr(unsafe.Pointer(&mask)))
	if e != 0 {
		return e
	}
	left := n
	for i := int(size)*8 - 1; i >= 0; i-- { // from the top: the system itself leans on the first ones
		bit := uint64(1) << (i % 64)
		if mask[i/64]&bit == 0 {
			continue
		}
		if left > 0 {
			left--
		} else {
			mask[i/64] &^= bit
		}
	}
	if _, _, e := syscall.RawSyscall(syscall.SYS_SCHED_SETAFFINITY, 0, unsafe.Sizeof(mask), uintptr(unsafe.Pointer(&mask))); e != 0 {
		return e
	}
	return nil
}

func processTable() []procInfo {
	dirs, _ := filepath.Glob("/proc/[0-9]*/stat")
	page := int64(os.Getpagesize())
	out := make([]procInfo, 0, len(dirs))
	for _, d := range dirs {
		b, err := os.ReadFile(d)
		if err != nil {
			continue
		}
		s := string(b)
		open, end := strings.IndexByte(s, '('), strings.LastIndexByte(s, ')')
		if open < 0 || end < open {
			continue
		}
		f := strings.Fields(s[end+1:])
		if len(f) < 2 {
			continue
		}
		pid, _ := strconv.Atoi(strings.TrimSpace(s[:open]))
		ppid, _ := strconv.Atoi(f[1])
		var rss int64
		if m, err := os.ReadFile(filepath.Join(filepath.Dir(d), "statm")); err == nil {
			if v := strings.Fields(string(m)); len(v) > 2 {
				res, _ := strconv.ParseInt(v[1], 10, 64)
				shared, _ := strconv.ParseInt(v[2], 10, 64)
				rss = (res - shared) * page
			}
		}
		out = append(out, procInfo{pid, ppid, rss, s[open+1 : end]})
	}
	return out
}

func freeze(pid int) func() {
	if syscall.Kill(pid, syscall.SIGSTOP) != nil {
		return nil
	}
	return func() { _ = syscall.Kill(pid, syscall.SIGCONT) }
}

// detach keeps a helper out of the terminal's Ctrl+C, which would end it before it can clean up.
func detach(c *exec.Cmd) { c.SysProcAttr = &syscall.SysProcAttr{Setpgid: true} }
