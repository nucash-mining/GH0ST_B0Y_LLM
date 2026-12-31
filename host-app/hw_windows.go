//go:build windows

package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"unsafe"
)

const createNoWindow = 0x08000000

// hideWindow keeps helper programs (nvidia-smi, reg, ollama) from flashing a console window.
func hideWindow(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: createNoWindow}
}

var (
	kernel32                 = syscall.NewLazyDLL("kernel32.dll")
	procGlobalMemoryStatusEx = kernel32.NewProc("GlobalMemoryStatusEx")
	procGetDiskFreeSpaceExW  = kernel32.NewProc("GetDiskFreeSpaceExW")
)

type memoryStatusEx struct {
	Length               uint32
	MemoryLoad           uint32
	TotalPhys            uint64
	AvailPhys            uint64
	TotalPageFile        uint64
	AvailPageFile        uint64
	TotalVirtual         uint64
	AvailVirtual         uint64
	AvailExtendedVirtual uint64
}

func ramGB() int {
	var m memoryStatusEx
	m.Length = uint32(unsafe.Sizeof(m))
	if r, _, _ := procGlobalMemoryStatusEx.Call(uintptr(unsafe.Pointer(&m))); r == 0 {
		return 0
	}
	return int(float64(m.TotalPhys)/(1<<30) + 0.5)
}

func diskFreeGB(path string) int {
	for p := path; p != "" && p != filepath.Dir(p); p = filepath.Dir(p) {
		if _, err := os.Stat(p); err == nil {
			path = p
			break
		}
	}
	if path == "" {
		path = os.Getenv("SystemDrive") + `\`
	}
	ptr, err := syscall.UTF16PtrFromString(path)
	if err != nil {
		return 0
	}
	var free, total, totalFree uint64
	if r, _, _ := procGetDiskFreeSpaceExW.Call(uintptr(unsafe.Pointer(ptr)), uintptr(unsafe.Pointer(&free)),
		uintptr(unsafe.Pointer(&total)), uintptr(unsafe.Pointer(&totalFree))); r == 0 {
		return 0
	}
	return int(float64(free) / 1e9)
}

func cpuName() string {
	out, err := run("reg", "query", `HKLM\HARDWARE\DESCRIPTION\System\CentralProcessor\0`, "/v", "ProcessorNameString")
	if err == nil {
		for _, line := range strings.Split(out, "\n") {
			if i := strings.Index(line, "REG_SZ"); i >= 0 {
				return strings.TrimSpace(line[i+len("REG_SZ"):])
			}
		}
	}
	return "Unknown CPU"
}

func otherGPU() (string, string, int) {
	out, err := run("powershell", "-NoProfile", "-NonInteractive", "-Command",
		"(Get-CimInstance Win32_VideoController | Select-Object -First 1 -ExpandProperty Name)")
	if err != nil || out == "" {
		return "", "", 0
	}
	vendor := "other"
	if strings.Contains(out, "AMD") || strings.Contains(out, "Radeon") {
		vendor = "amd"
	}
	return out, vendor, 0 // VRAM isn't reported reliably here; the operator sets it
}

func ollamaCandidates() []string {
	return []string{
		filepath.Join(os.Getenv("LOCALAPPDATA"), "Programs", "Ollama", "ollama.exe"),
		filepath.Join(os.Getenv("ProgramFiles"), "Ollama", "ollama.exe"),
	}
}

var procGetSystemTimes = kernel32.NewProc("GetSystemTimes")

// cpuTimes returns busy and total CPU time of the whole computer since it started.
func cpuTimes() (busy, total uint64, ok bool) {
	var idle, kernel, user syscall.Filetime
	if r, _, _ := procGetSystemTimes.Call(uintptr(unsafe.Pointer(&idle)), uintptr(unsafe.Pointer(&kernel)), uintptr(unsafe.Pointer(&user))); r == 0 {
		return
	}
	n := func(f syscall.Filetime) uint64 { return uint64(f.HighDateTime)<<32 | uint64(f.LowDateTime) }
	total = n(kernel) + n(user) // kernel time includes idle time
	return total - n(idle), total, true
}

func memoryMB() (used, total float64, ok bool) {
	var m memoryStatusEx
	m.Length = uint32(unsafe.Sizeof(m))
	if r, _, _ := procGlobalMemoryStatusEx.Call(uintptr(unsafe.Pointer(&m))); r == 0 {
		return
	}
	return float64(m.TotalPhys-m.AvailPhys) / (1 << 20), float64(m.TotalPhys) / (1 << 20), true
}
