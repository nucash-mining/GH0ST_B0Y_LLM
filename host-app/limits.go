package main

import (
	"fmt"
	"os"
	"os/exec"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Limits is what everything this app runs (model engine, chain node, science) may use together.
type Limits struct {
	CPU int // logical processors
	RAM int // GB
}

// Proc is one program started under the limits. It ends when Stop is called and also when this app
// dies for any reason, so nothing is ever left running without its limits.
type Proc struct {
	name string
	cmd  *exec.Cmd
	done chan struct{}
	stop func()
}

func (p *Proc) Alive() bool {
	if p == nil {
		return false
	}
	select {
	case <-p.done:
		return false
	default:
		return true
	}
}

func (p *Proc) Stop() {
	if !p.Alive() {
		return
	}
	p.stop()
	select {
	case <-p.done:
	case <-time.After(20 * time.Second):
		_ = p.cmd.Process.Kill()
		<-p.done
	}
}

// Group starts programs under one shared set of limits. group_linux.go and group_windows.go hold the
// system's part: startLimited, and hard, which says whether the system itself enforces the RAM limit.
type Group struct {
	mu     sync.Mutex
	limits Limits
	procs  map[string]*Proc
	sys    groupSys
}

func NewGroup() *Group { return &Group{procs: map[string]*Proc{}} }

// Start runs a program under the limits; logPath collects its output.
func (g *Group) Start(name string, l Limits, dir string, env []string, logPath, exe string, args ...string) (*Proc, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if old := g.procs[name]; old.Alive() {
		return old, nil
	}
	if l.CPU < 1 {
		l.CPU = 1
	}
	if l.RAM < minRAM {
		l.RAM = minRAM
	}
	g.limits = l
	logf, err := os.OpenFile(logPath, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err != nil {
		return nil, err
	}
	defer logf.Close()
	p, err := g.startLimited(name, l, dir, env, logf, exe, args)
	if err != nil {
		return nil, err
	}
	g.procs[name] = p
	return p, nil
}

const minRAM = 2 // GB: less than this can't run a model at all

// Pids lists a program's processes, or those of all programs when name is "".
func (g *Group) Pids(name string) []int {
	g.mu.Lock()
	var roots []int
	for n, p := range g.procs {
		if (name == "" || n == name) && p.Alive() {
			roots = append(roots, p.cmd.Process.Pid)
		}
	}
	g.mu.Unlock()
	return descendants(roots, processTable())
}

type procInfo struct {
	pid, ppid int
	rss       int64 // memory of its own, without files the system can drop
	name      string
}

func descendants(roots []int, table []procInfo) []int {
	kids := map[int][]int{}
	for _, p := range table {
		kids[p.ppid] = append(kids[p.ppid], p.pid)
	}
	seen, out := map[int]bool{}, []int{}
	for len(roots) > 0 {
		p := roots[0]
		roots = roots[1:]
		if seen[p] {
			continue
		}
		seen[p] = true
		out = append(out, p)
		roots = append(roots, kids[p]...)
	}
	sort.Ints(out)
	return out
}

// Used is the RAM all programs hold right now, in bytes.
func (g *Group) Used() int64 {
	mine := map[int]bool{}
	for _, p := range g.Pids("") {
		mine[p] = true
	}
	var sum int64
	for _, p := range processTable() {
		if mine[p.pid] {
			sum += p.rss
		}
	}
	return sum
}

// Watch enforces the RAM limit where the system can't: it stops the biggest program that is over.
// The system's own limit, where there is one, acts first and this never triggers.
func (g *Group) Watch(quit <-chan struct{}, say func(string)) {
	for {
		select {
		case <-quit:
			return
		case <-time.After(2 * time.Second):
		}
		g.mu.Lock()
		limit, any := int64(g.limits.RAM)<<30, len(g.procs) > 0
		g.mu.Unlock()
		if !any || g.Used() <= limit+limit/20 {
			continue
		}
		var worst *Proc
		var most int64
		table := processTable()
		g.mu.Lock()
		for _, p := range g.procs {
			if !p.Alive() {
				continue
			}
			mine := map[int]bool{}
			for _, id := range descendants([]int{p.cmd.Process.Pid}, table) {
				mine[id] = true
			}
			var sum int64
			for _, t := range table {
				if mine[t.pid] {
					sum += t.rss
				}
			}
			if sum > most {
				worst, most = p, sum
			}
		}
		g.mu.Unlock()
		if worst != nil {
			say(fmt.Sprintf("Over the %d GB RAM limit: stopped the %s", limit>>30, worst.name))
			worst.Stop()
		}
	}
}

func (g *Group) StopAll() {
	g.mu.Lock()
	ps := make([]*Proc, 0, len(g.procs))
	for _, p := range g.procs {
		ps = append(ps, p)
	}
	g.mu.Unlock()
	var wg sync.WaitGroup
	for _, p := range ps {
		wg.Add(1)
		go func(p *Proc) { defer wg.Done(); p.Stop() }(p)
	}
	wg.Wait()
}

// ---- GPU time -----------------------------------------------------------------------------------

// Throttle holds programs back to a percentage of the time by pausing them briefly, five times a second.
// It runs as a separate copy of this program (--throttle), which lets everything run again when this
// app closes its input, so a crash can't leave a program frozen.
type Throttle struct {
	mu    sync.Mutex
	cmd   *exec.Cmd
	in    interface{ Write([]byte) (int, error) }
	last  string
	ended bool
}

func (t *Throttle) Set(share int, pids []int) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if share >= 100 || share <= 0 {
		pids = nil
	}
	parts := make([]string, len(pids))
	for i, p := range pids {
		parts[i] = strconv.Itoa(p)
	}
	line := strconv.Itoa(share) + " " + strings.Join(parts, " ")
	if t.cmd == nil {
		if len(pids) == 0 || t.ended {
			return
		}
		exe, err := os.Executable()
		if err != nil {
			return
		}
		c := exec.Command(exe, "--throttle")
		detach(c)
		in, err := c.StdinPipe()
		if err != nil || c.Start() != nil {
			return
		}
		t.cmd, t.in, t.last = c, in, ""
		go func() {
			_ = c.Wait()
			t.mu.Lock()
			if t.cmd == c {
				t.cmd = nil
			}
			t.mu.Unlock()
		}()
	}
	if line != t.last {
		t.last = line
		_, _ = t.in.Write([]byte(line + "\n"))
	}
}

// Close ends the helper, which first lets everything run again.
func (t *Throttle) Close() {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.ended = true
	if t.cmd != nil {
		if c, ok := t.in.(interface{ Close() error }); ok {
			_ = c.Close()
		}
		t.cmd = nil
	}
}

const throttlePeriod = 200 * time.Millisecond

// throttleMain is the helper: lines of "SHARE PID PID..." on its input, end of input to finish.
func throttleMain(lines <-chan string) {
	share, pids := 100, []int{}
	read := func(line string) {
		share, pids = 100, nil
		for i, f := range strings.Fields(line) {
			n, err := strconv.Atoi(f)
			if err != nil {
				continue
			}
			if i == 0 {
				share = min(100, max(5, n))
			} else if n > 1 {
				pids = append(pids, n)
			}
		}
	}
	for {
		if len(pids) == 0 || share >= 100 {
			line, ok := <-lines
			if !ok {
				return
			}
			read(line)
			continue
		}
		run := throttlePeriod * time.Duration(share) / 100
		time.Sleep(run)
		var frozen []func()
		for _, p := range pids {
			if thaw := freeze(p); thaw != nil {
				frozen = append(frozen, thaw)
			}
		}
		time.Sleep(throttlePeriod - run)
		for _, thaw := range frozen {
			thaw()
		}
		if len(frozen) == 0 {
			pids = nil // they are gone
		}
		select {
		case line, ok := <-lines:
			if !ok {
				return
			}
			read(line)
		default:
		}
	}
}
