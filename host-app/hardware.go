package main

import (
	"os/exec"
	"runtime"
	"strconv"
	"strings"
)

type Hardware struct {
	GPU        string `json:"gpu"`
	GPUVendor  string `json:"gpuVendor"` // nvidia | amd | other | ""
	VRAMGB     int    `json:"vramGb"`
	GPUs       int    `json:"gpus"`
	CPU        string `json:"cpu"`
	Threads    int    `json:"threads"`
	RAMGB      int    `json:"ramGb"`
	DiskFreeGB int    `json:"diskFreeGb"`
	OS         string `json:"os"`
	Arch       string `json:"arch"`
	PowerMeter bool   `json:"powerMeter"` // GPU power can be read (nvidia-smi)
}

func run(name string, args ...string) (string, error) {
	cmd := exec.Command(name, args...)
	hideWindow(cmd)
	out, err := cmd.Output()
	return strings.TrimSpace(string(out)), err
}

func detectHardware(modelsDir string) Hardware {
	h := Hardware{OS: runtime.GOOS, Arch: runtime.GOARCH, Threads: runtime.NumCPU()}
	if out, err := run("nvidia-smi", "--query-gpu=name,memory.total", "--format=csv,noheader,nounits"); err == nil && out != "" {
		total := 0
		names := []string{}
		for _, line := range strings.Split(out, "\n") {
			parts := strings.Split(line, ",")
			if len(parts) < 2 {
				continue
			}
			names = append(names, strings.TrimSpace(parts[0]))
			mib, _ := strconv.ParseFloat(strings.TrimSpace(parts[1]), 64)
			total += int(mib/1024 + 0.5)
		}
		if len(names) > 0 {
			h.GPU, h.GPUVendor, h.VRAMGB, h.PowerMeter, h.GPUs = strings.Join(names, " + "), "nvidia", total, true, len(names)
		}
	}
	if h.GPU == "" {
		h.GPU, h.GPUVendor, h.VRAMGB = otherGPU()
	}
	h.CPU = cpuName()
	h.RAMGB = ramGB()
	h.DiskFreeGB = diskFreeGB(modelsDir)
	return h
}

// suggestedAllocation shares most of the machine but leaves room for the operator.
func suggestedAllocation(h Hardware) Allocation {
	a := Allocation{VRAM: h.VRAMGB, CPU: h.Threads - 2, RAM: max(minRAM, h.RAMGB/2), Storage: h.DiskFreeGB / 2, Bandwidth: 0}
	if a.CPU < 1 {
		a.CPU = 1
	}
	if a.Storage > 200 {
		a.Storage = 200
	}
	return a
}
