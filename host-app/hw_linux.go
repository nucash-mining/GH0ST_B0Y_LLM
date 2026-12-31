//go:build !windows

package main

import (
	"bufio"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
)

func hideWindow(cmd *exec.Cmd) {}

func cpuName() string {
	f, err := os.Open("/proc/cpuinfo")
	if err != nil {
		return "Unknown CPU"
	}
	defer f.Close()
	s := bufio.NewScanner(f)
	for s.Scan() {
		if line := s.Text(); strings.HasPrefix(line, "model name") {
			if i := strings.Index(line, ":"); i >= 0 {
				return strings.TrimSpace(line[i+1:])
			}
		}
	}
	return "Unknown CPU"
}

func ramGB() int {
	f, err := os.Open("/proc/meminfo")
	if err != nil {
		return 0
	}
	defer f.Close()
	s := bufio.NewScanner(f)
	for s.Scan() {
		fields := strings.Fields(s.Text())
		if len(fields) >= 2 && fields[0] == "MemTotal:" {
			kb, _ := strconv.ParseFloat(fields[1], 64)
			return int(kb/1024/1024 + 0.5)
		}
	}
	return 0
}

func diskFreeGB(path string) int {
	for p := path; p != "" && p != "/" && p != "."; p = filepath.Dir(p) {
		if _, err := os.Stat(p); err == nil {
			path = p
			break
		}
	}
	var st syscall.Statfs_t
	if err := syscall.Statfs(path, &st); err != nil {
		if err := syscall.Statfs("/", &st); err != nil {
			return 0
		}
	}
	return int(float64(st.Bavail) * float64(st.Bsize) / 1e9)
}

func otherGPU() (string, string, int) {
	if out, err := run("rocm-smi", "--showproductname"); err == nil {
		for _, line := range strings.Split(out, "\n") {
			if strings.Contains(line, "Card series") || strings.Contains(line, "Card SKU") {
				name := strings.TrimSpace(line[strings.LastIndex(line, ":")+1:])
				vram := 0
				if m, err := run("rocm-smi", "--showmeminfo", "vram", "--csv"); err == nil {
					for _, l := range strings.Split(m, "\n")[1:] {
						parts := strings.Split(l, ",")
						if len(parts) >= 2 {
							b, _ := strconv.ParseFloat(strings.TrimSpace(parts[1]), 64)
							vram += int(b/1e9 + 0.5)
						}
					}
				}
				return name, "amd", vram
			}
		}
	}
	if out, err := run("lspci"); err == nil {
		for _, line := range strings.Split(out, "\n") {
			if strings.Contains(line, "VGA") || strings.Contains(line, "3D controller") {
				name := strings.TrimSpace(line[strings.LastIndex(line, ":")+1:])
				vendor := "other"
				if strings.Contains(strings.ToLower(name), "amd") || strings.Contains(name, "Radeon") {
					vendor = "amd"
				}
				return name, vendor, 0
			}
		}
	}
	return "", "", 0
}

func ollamaCandidates() []string {
	home, _ := os.UserHomeDir()
	return []string{"/usr/local/bin/ollama", "/usr/bin/ollama", filepath.Join(home, ".local/bin/ollama"), "/opt/ollama/bin/ollama"}
}

// cpuTimes returns busy and total CPU time of the whole computer since it started.
func cpuTimes() (busy, total uint64, ok bool) {
	b, err := os.ReadFile("/proc/stat")
	if err != nil {
		return
	}
	line, _, _ := strings.Cut(string(b), "\n")
	f := strings.Fields(line)
	if len(f) < 6 || f[0] != "cpu" {
		return
	}
	for i, x := range f[1:min(len(f), 9)] { // the rest is guest time, already counted in user
		v, _ := strconv.ParseUint(x, 10, 64)
		total += v
		if i != 3 && i != 4 { // idle, iowait
			busy += v
		}
	}
	return busy, total, true
}

func memoryMB() (used, total float64, ok bool) {
	b, err := os.ReadFile("/proc/meminfo")
	if err != nil {
		return
	}
	var free float64
	for _, line := range strings.Split(string(b), "\n") {
		if f := strings.Fields(line); len(f) >= 2 {
			kb, _ := strconv.ParseFloat(f[1], 64)
			switch f[0] {
			case "MemTotal:":
				total = kb / 1024
			case "MemAvailable:":
				free = kb / 1024
			}
		}
	}
	return total - free, total, total > 0
}
