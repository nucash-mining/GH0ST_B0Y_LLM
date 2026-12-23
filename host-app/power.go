package main

import (
	"bufio"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"time"
)

// PowerMeter samples GPU board power with nvidia-smi (every 250 ms, all GPUs summed), so each
// job's energy can be measured. Other GPUs and the rest of the computer can't be read without
// admin rights, so the app adds the same flat allowance the network's pricing uses.
type PowerMeter struct {
	mu      sync.Mutex
	samples []powerSample // last 15 minutes
	ok      bool
	cmd     *exec.Cmd
}

type powerSample struct {
	t time.Time
	w float64
}

const (
	systemW       = 25.0 // rest of the computer while the GPU serves (same as the oracle's pricing)
	psuEfficiency = 0.9
)

func (p *PowerMeter) Start() {
	go func() {
		for {
			p.runOnce()
			time.Sleep(30 * time.Second) // nvidia-smi missing or exited: retry later
		}
	}()
}

func (p *PowerMeter) runOnce() {
	cmd := exec.Command("nvidia-smi", "--query-gpu=timestamp,power.draw", "--format=csv,noheader,nounits", "-lms", "250")
	hideWindow(cmd)
	out, err := cmd.StdoutPipe()
	if err != nil {
		return
	}
	if err := cmd.Start(); err != nil {
		return
	}
	p.mu.Lock()
	p.cmd = cmd
	p.mu.Unlock()
	s := bufio.NewScanner(out)
	var curTs string
	var curW float64
	flush := func() {
		if curTs == "" {
			return
		}
		p.mu.Lock()
		p.ok = true
		now := time.Now()
		p.samples = append(p.samples, powerSample{now, curW})
		cut := 0
		for cut < len(p.samples) && now.Sub(p.samples[cut].t) > 15*time.Minute {
			cut++
		}
		p.samples = p.samples[cut:]
		p.mu.Unlock()
	}
	for s.Scan() {
		parts := strings.Split(s.Text(), ",")
		if len(parts) < 2 {
			continue
		}
		ts := strings.TrimSpace(parts[0])
		w, err := strconv.ParseFloat(strings.TrimSpace(parts[1]), 64)
		if err != nil {
			continue
		}
		if ts != curTs { // one line per GPU per tick; same timestamp = same tick
			flush()
			curTs, curW = ts, 0
		}
		curW += w
	}
	flush()
	_ = cmd.Wait()
}

func (p *PowerMeter) Available() bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.ok
}

// Average GPU watts over [a, b]; ok=false if there were no samples.
func (p *PowerMeter) Average(a, b time.Time) (float64, bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	sum, n := 0.0, 0
	for _, s := range p.samples {
		if !s.t.Before(a) && !s.t.After(b) {
			sum += s.w
			n++
		}
	}
	if n == 0 {
		return 0, false
	}
	return sum / float64(n), true
}

func (p *PowerMeter) Now() (float64, bool) {
	return p.Average(time.Now().Add(-2*time.Second), time.Now())
}

// WallJoules turns measured GPU joules over a duration into an electricity estimate.
func WallJoules(gpuJ float64, d time.Duration) float64 {
	return (gpuJ + systemW*d.Seconds()) / psuEfficiency
}

func (p *PowerMeter) Stop() {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.cmd != nil && p.cmd.Process != nil {
		_ = p.cmd.Process.Kill()
	}
}
