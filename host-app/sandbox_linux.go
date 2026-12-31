//go:build !windows

package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"unsafe"
)

// The model engine runs in a Landlock sandbox. It can write to the folders in $GH0ST_WRITE and to
// devices, read programs and system files, and open nothing else: the owner's files stay out of reach
// even if a flaw in the engine were found. A model itself only turns text into text: the app gives it
// no tools, files or commands.
const sandboxVar, sandboxReadVar = "GH0ST_WRITE", "GH0ST_READ"

const (
	llExecute  = 1 << 0
	llWrite    = 1 << 1
	llReadFile = 1 << 2
	llReadDir  = 1 << 3
	llAllV1    = 1<<13 - 1
	llTruncate = 1 << 14 // from version 3
)

// sandboxThread confines the calling thread and every program it starts from now on.
func sandboxThread(write, read []string) error {
	version, _, e := syscall.Syscall(444, 0, 0, 1)
	if e != 0 || version < 1 {
		return fmt.Errorf("Landlock is not available in this kernel")
	}
	all := uint64(llAllV1)
	if version >= 3 {
		all |= llTruncate
	}
	fd, _, e := syscall.Syscall(444, uintptr(unsafe.Pointer(&all)), 8, 0)
	if e != 0 {
		return e
	}
	defer syscall.Close(int(fd))
	add := func(path string, rights uint64) error {
		p, err := syscall.Open(path, 0x200000|syscall.O_CLOEXEC, 0) // O_PATH
		if err != nil {
			return nil // not on this system
		}
		defer syscall.Close(p)
		var st syscall.Stat_t
		if syscall.Fstat(p, &st) == nil && st.Mode&syscall.S_IFMT != syscall.S_IFDIR {
			rights &= llExecute | llWrite | llReadFile | llTruncate // what applies to a single file
		}
		rule := struct {
			rights uint64
			fd     int32
		}{rights, int32(p)}
		if _, _, e := syscall.Syscall6(445, fd, 1, uintptr(unsafe.Pointer(&rule)), 0, 0, 0); e != 0 {
			return fmt.Errorf("%s: %v", path, e)
		}
		return nil
	}
	for _, p := range write {
		if err := add(p, all); err != nil {
			return err
		}
	}
	system := []string{"/usr", "/bin", "/sbin", "/lib", "/lib64", "/etc", "/opt", "/nix", "/snap", "/sys",
		"/run/opengl-driver", "/run/opengl-driver-32", "/run/current-system", "/run/nvidia-persistenced", "/run/systemd/resolve"}
	for _, p := range append(system, read...) {
		if err := add(p, llExecute|llReadFile|llReadDir); err != nil {
			return err
		}
	}
	// NVIDIA's driver names its threads in /proc and finds no GPU if it can't. Other programs' memory and
	// environment stay closed: the kernel lets a sandboxed program look only into programs of its own sandbox.
	if err := add("/proc", llWrite|llReadFile|llReadDir); err != nil {
		return err
	}
	if _, _, e := syscall.RawSyscall6(syscall.SYS_PRCTL, 38, 1, 0, 0, 0, 0); e != 0 { // no new privileges
		return e
	}
	if _, _, e := syscall.RawSyscall(446, fd, 0, 0); e != 0 {
		return e
	}
	return nil
}

// engineSandbox gives the engine a home of its own and says what it may use.
func engineSandbox(bin, models, data string) ([]string, error) {
	home := filepath.Join(data, "engine")
	tmp := filepath.Join(home, "tmp")
	if err := os.MkdirAll(tmp, 0o700); err != nil {
		return nil, err
	}
	if r, err := filepath.EvalSymlinks(bin); err == nil {
		bin = r
	}
	root := filepath.Dir(bin)
	read := []string{bin, filepath.Join(root, "lib", "ollama"), filepath.Join(root, "..", "lib", "ollama")}
	return []string{"HOME=" + home, "TMPDIR=" + tmp, "XDG_CACHE_HOME=" + filepath.Join(home, "cache"), "XDG_CONFIG_HOME=" + home, "XDG_DATA_HOME=" + home,
		sandboxVar + "=" + strings.Join([]string{models, home, "/dev"}, "\n"), sandboxReadVar + "=" + strings.Join(read, "\n")}, nil
}

func sandboxFromEnv() {
	w := os.Getenv(sandboxVar)
	if w == "" {
		return
	}
	if err := sandboxThread(strings.Split(w, "\n"), strings.Split(os.Getenv(sandboxReadVar), "\n")); err != nil {
		fmt.Fprintln(os.Stderr, "SANDBOX OFF:", err)
	} else {
		fmt.Fprintln(os.Stderr, "SANDBOX ON")
	}
}
