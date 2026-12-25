//go:build windows

package main

import (
	"fmt"
	"os"
	"os/exec"
	"syscall"
	"unsafe"
)

var (
	k32                      = syscall.NewLazyDLL("kernel32.dll")
	ntdll                    = syscall.NewLazyDLL("ntdll.dll")
	psapi                    = syscall.NewLazyDLL("psapi.dll")
	createJobObject          = k32.NewProc("CreateJobObjectW")
	setInformationJobObject  = k32.NewProc("SetInformationJobObject")
	assignProcessToJobObject = k32.NewProc("AssignProcessToJobObject")
	terminateJobObject       = k32.NewProc("TerminateJobObject")
	getProcessAffinityMask   = k32.NewProc("GetProcessAffinityMask")
	ntSuspendProcess         = ntdll.NewProc("NtSuspendProcess")
	ntResumeProcess          = ntdll.NewProc("NtResumeProcess")
	getProcessMemoryInfo     = psapi.NewProc("GetProcessMemoryInfo")
)

// JOBOBJECT_EXTENDED_LIMIT_INFORMATION
type jobLimits struct {
	PerProcessUserTimeLimit, PerJobUserTimeLimit int64
	LimitFlags                                   uint32
	MinimumWorkingSetSize, MaximumWorkingSetSize uintptr
	ActiveProcessLimit                           uint32
	Affinity                                     uintptr
	PriorityClass, SchedulingClass               uint32
	IoInfo                                       [6]uint64
	ProcessMemoryLimit, JobMemoryLimit           uintptr
	PeakProcessMemoryUsed, PeakJobMemoryUsed     uintptr
}

const (
	limitAffinity    = 0x10
	limitJobMemory   = 0x200
	limitKillOnClose = 0x2000
	createSuspended  = 0x4
)

type groupSys struct{ job syscall.Handle } // the job closes with this app, and Windows then ends its programs

func (g *Group) HardRAM() bool { return true }

func newJob(l *jobLimits) (syscall.Handle, error) {
	h, _, err := createJobObject.Call(0, 0)
	if h == 0 {
		return 0, err
	}
	if ok, _, err := setInformationJobObject.Call(h, 9, uintptr(unsafe.Pointer(l)), unsafe.Sizeof(*l)); ok == 0 {
		return 0, err
	}
	return syscall.Handle(h), nil
}

func (g *Group) startLimited(name string, l Limits, dir string, env []string, logf *os.File, exe string, args []string) (*Proc, error) {
	self, _ := syscall.GetCurrentProcess()
	var mine, system uintptr
	getProcessAffinityMask.Call(uintptr(self), uintptr(unsafe.Pointer(&mine)), uintptr(unsafe.Pointer(&system)))
	mask, left := uintptr(0), l.CPU
	for i := 63; i >= 0 && left > 0; i-- {
		if bit := uintptr(1) << i; mine&bit != 0 {
			mask |= bit
			left--
		}
	}
	lim := jobLimits{LimitFlags: limitAffinity | limitJobMemory | limitKillOnClose, Affinity: mask, JobMemoryLimit: uintptr(l.RAM) << 30}
	if g.sys.job == 0 {
		h, err := newJob(&lim)
		if err != nil {
			return nil, fmt.Errorf("could not set up the limits: %v", err)
		}
		g.sys.job = h
	} else if ok, _, err := setInformationJobObject.Call(uintptr(g.sys.job), 9, uintptr(unsafe.Pointer(&lim)), unsafe.Sizeof(lim)); ok == 0 {
		return nil, fmt.Errorf("could not change the limits: %v", err)
	}
	cmd := exec.Command(exe, args...)
	cmd.Dir, cmd.Stdout, cmd.Stderr = dir, logf, logf
	cmd.Env = append(os.Environ(), env...)
	// Suspended until it is inside the job, so it can't start anything outside the limits first.
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: createNoWindow | createSuspended}
	in, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	fail := func(err error) (*Proc, error) { _ = cmd.Process.Kill(); _ = cmd.Wait(); return nil, err }
	const access = 0x1 | 0x100 | 0x400 | 0x800 | 0x100000 // terminate, set quota, query, resume, wait
	h, err := syscall.OpenProcess(access, false, uint32(cmd.Process.Pid))
	if err != nil {
		return fail(err)
	}
	defer syscall.CloseHandle(h)
	if ok, _, err := assignProcessToJobObject.Call(uintptr(g.sys.job), uintptr(h)); ok == 0 {
		return fail(fmt.Errorf("could not apply the limits: %v", err))
	}
	// A job of its own inside the shared one takes its helpers along when it stops. Where jobs can't be
	// nested (before Windows 8), the helpers are looked up and stopped one by one.
	own, err := newJob(&jobLimits{LimitFlags: limitKillOnClose})
	if err != nil {
		return fail(err)
	}
	nested, _, _ := assignProcessToJobObject.Call(uintptr(own), uintptr(h))
	if r, _, _ := ntResumeProcess.Call(uintptr(h)); r != 0 {
		return fail(fmt.Errorf("could not start it (0x%x)", r))
	}
	end := func() {
		if nested != 0 {
			terminateJobObject.Call(uintptr(own), 0)
			return
		}
		for _, id := range descendants([]int{cmd.Process.Pid}, processTable()) {
			if p, err := os.FindProcess(id); err == nil {
				_ = p.Kill()
				_ = p.Release()
			}
		}
	}
	p := &Proc{name: name, cmd: cmd, done: make(chan struct{}), stop: func() {
		_ = in.Close() // the chain node ends by itself when its input closes
		if name != "chain node" {
			end()
		}
	}}
	go func() { _ = cmd.Wait(); end(); syscall.CloseHandle(own); close(p.done) }()
	return p, nil
}

func keepMain(string, []string) int { return 1 } // Linux only

func processTable() []procInfo {
	snap, err := syscall.CreateToolhelp32Snapshot(syscall.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return nil
	}
	defer syscall.CloseHandle(snap)
	var e syscall.ProcessEntry32
	e.Size = uint32(unsafe.Sizeof(e))
	var out []procInfo
	for err = syscall.Process32First(snap, &e); err == nil; err = syscall.Process32Next(snap, &e) {
		out = append(out, procInfo{int(e.ProcessID), int(e.ParentProcessID), privateBytes(e.ProcessID), syscall.UTF16ToString(e.ExeFile[:])})
	}
	return out
}

func privateBytes(pid uint32) int64 {
	h, err := syscall.OpenProcess(0x1000, false, pid) // query limited information
	if err != nil {
		return 0
	}
	defer syscall.CloseHandle(h)
	var m struct { // PROCESS_MEMORY_COUNTERS_EX
		cb, faults uint32
		v          [9]uintptr
	}
	m.cb = uint32(unsafe.Sizeof(m))
	if ok, _, _ := getProcessMemoryInfo.Call(uintptr(h), uintptr(unsafe.Pointer(&m)), uintptr(m.cb)); ok == 0 {
		return 0
	}
	if m.v[8] == 0 { // not filled in: what it has in memory now
		return int64(m.v[1])
	}
	return int64(m.v[8]) // private bytes
}

func freeze(pid int) func() {
	h, err := syscall.OpenProcess(0x800, false, uint32(pid)) // suspend and resume
	if err != nil {
		return nil
	}
	if r, _, _ := ntSuspendProcess.Call(uintptr(h)); r != 0 {
		syscall.CloseHandle(h)
		return nil
	}
	return func() { ntResumeProcess.Call(uintptr(h)); syscall.CloseHandle(h) }
}

func detach(c *exec.Cmd) {
	c.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: createNoWindow | syscall.CREATE_NEW_PROCESS_GROUP}
}
