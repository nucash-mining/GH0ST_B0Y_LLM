package main

import (
	"math"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Sample is what this computer uses at one moment. The network shows it and keeps it in memory only.
type Sample struct {
	GPUUtil      *float64 `json:"gpuUtil,omitempty"`
	VRAMUsedMB   *float64 `json:"vramUsedMb,omitempty"`
	VRAMTotalMB  *float64 `json:"vramTotalMb,omitempty"`
	EngineVRAMMB float64  `json:"engineVramMb"`
	CPUPct       *float64 `json:"cpuPct,omitempty"`
	RAMUsedMB    *float64 `json:"ramUsedMb,omitempty"`
	RAMTotalMB   *float64 `json:"ramTotalMb,omitempty"`
	PowerW       *float64 `json:"powerW,omitempty"`
	TempC        *float64 `json:"tempC,omitempty"`
}

// JobUsage is the hardware one job used, measured here.
type JobUsage struct {
	Seconds      float64  `json:"seconds"`
	GPUSeconds   *float64 `json:"gpuSeconds,omitempty"`
	CPUSeconds   *float64 `json:"cpuSeconds,omitempty"`
	VRAMMB       float64  `json:"vramMb"`
	RAMMB        float64  `json:"ramMb"`
	EnergyWh     *float64 `json:"energyWh,omitempty"`
	TokensPerSec float64  `json:"tokensPerSec,omitempty"`
	PromptTokens int      `json:"promptTokens"`
	OutputTokens int      `json:"outputTokens"`
}

func round1(x float64) *float64 { x = math.Round(x*10) / 10; return &x }

type gpuNow struct{ util, usedMB, totalMB, powerW, tempC *float64 }

func readGPU() (g gpuNow) {
	out, err := run("nvidia-smi", "--query-gpu=utilization.gpu,memory.used,memory.total,power.draw,temperature.gpu", "--format=csv,noheader,nounits")
	if err != nil {
		return
	}
	var sum [5]float64
	var seen [5]int
	for _, line := range strings.Split(out, "\n") {
		for i, f := range strings.Split(line, ",") {
			if v, err := strconv.ParseFloat(strings.TrimSpace(f), 64); err == nil && i < 5 {
				if i == 4 {
					sum[i] = max(sum[i], v)
				} else {
					sum[i] += v
				}
				seen[i]++
			}
		}
	}
	at := func(i int, avg bool) *float64 {
		if seen[i] == 0 {
			return nil
		}
		if avg {
			return round1(sum[i] / float64(seen[i]))
		}
		return round1(sum[i])
	}
	return gpuNow{at(0, true), at(1, false), at(2, false), at(3, false), at(4, false)}
}

// cpuMeter turns the system's running CPU counters into a percentage between two calls.
type cpuMeter struct {
	mu          sync.Mutex
	busy, total uint64
}

func (c *cpuMeter) Pct() *float64 {
	busy, total, ok := cpuTimes()
	if !ok {
		return nil
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	b, t := busy-c.busy, total-c.total
	first := c.total == 0
	c.busy, c.total = busy, total
	if first || t == 0 || b > t {
		return nil
	}
	return round1(float64(b) / float64(t) * 100)
}

func (h *Host) sample(cpu *cpuMeter) Sample {
	g := readGPU()
	s := Sample{GPUUtil: g.util, VRAMUsedMB: g.usedMB, VRAMTotalMB: g.totalMB, PowerW: g.powerW, TempC: g.tempC, CPUPct: cpu.Pct()}
	for _, m := range h.ollama.Loaded() {
		s.EngineVRAMMB += math.Round(float64(m.SizeVRAM) / (1 << 20))
	}
	if used, total, ok := memoryMB(); ok {
		s.RAMUsedMB, s.RAMTotalMB = round1(used), round1(total)
	}
	return s
}

// liveLoop sends a reading every 10 seconds while sharing.
func (h *Host) liveLoop() {
	defer h.wg.Done()
	cpu, said := &cpuMeter{}, false
	cpu.Pct()
	for {
		select {
		case <-h.stop:
			return
		case <-time.After(10 * time.Second):
		}
		if err := h.oracle().Live(h.sample(cpu)); err != nil && !said {
			said = true
			h.logf("warn", "Live reading not sent: %v", err)
		} else if err == nil {
			said = false
		}
	}
}

// gpuWatch adds up the GPU time of one job. Jobs that run side by side share it equally.
type gpuWatch struct {
	stop chan struct{}
	done chan gpuUse
}

type gpuUse struct {
	seconds *float64 // nil without a GPU reading
	share   float64  // this job's part of the computer, 1 when it ran alone
}

func watchGPU(jobs func() int) *gpuWatch {
	w := &gpuWatch{make(chan struct{}), make(chan gpuUse, 1)}
	go func() {
		t0, sum, n, shares, looks := time.Now(), 0.0, 0, 0.0, 0
		for {
			part := 1 / float64(max(1, jobs()))
			shares, looks = shares+part, looks+1
			if g := readGPU(); g.util != nil {
				sum += *g.util * part
				n++
			}
			select {
			case <-w.stop:
				share := shares / float64(looks)
				if n == 0 {
					w.done <- gpuUse{nil, share}
					return
				}
				s := sum / float64(n) / 100 * time.Since(t0).Seconds()
				w.done <- gpuUse{&s, share}
				return
			case <-time.After(time.Second):
			}
		}
	}()
	return w
}

func (w *gpuWatch) Stop() gpuUse { close(w.stop); return <-w.done }

// isCloud tells models that Ollama would send to its cloud. Chats only ever run on this computer.
func (m OllamaModel) isCloud() bool {
	return m.RemoteHost != "" || m.RemoteModel != "" || strings.HasSuffix(m.Name, "-cloud") || strings.HasSuffix(m.Name, ":cloud")
}
