//go:build linux

package main

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// The engine must be able to name its threads in /proc (NVIDIA's driver finds no GPU otherwise), and must not
// reach the owner's files or other programs.
func TestSandboxProc(t *testing.T) {
	if os.Getenv("GH0ST_SANDBOX_CHILD") != "" {
		sandboxFromEnv()
		out, err := exec.Command("/bin/sh", "-c", os.Getenv("GH0ST_SANDBOX_CHILD")).CombinedOutput()
		fmt.Printf("OUT<%s>%v\n", out, err)
		return
	}
	dir := t.TempDir()
	open, private := filepath.Join(dir, "open"), filepath.Join(dir, "private")
	_ = os.Mkdir(open, 0o700)
	_ = os.WriteFile(private, []byte("owner's file"), 0o600)
	other := exec.Command("sleep", "60")
	other.Env = []string{"OWNER=secret"}
	if err := other.Start(); err != nil {
		t.Fatal(err)
	}
	defer other.Process.Kill()
	proc := fmt.Sprintf("/proc/%d/", other.Process.Pid)
	script := fmt.Sprintf(`try() { if sh -c "$2" >/dev/null 2>&1; then echo "$1=yes"; else echo "$1=no"; fi; }
try thread 'echo gpu > /proc/self/comm'; try write 'echo x > %s/f'; try private 'cat %s'; try create 'echo x > %s/new'
try environ 'cat %senviron'; try memory 'dd if=/dev/zero of=%smem bs=1 count=1 conv=notrunc seek=4096'`, open, private, dir, proc, proc)
	c := exec.Command(os.Args[0], "-test.run=^TestSandboxProc$", "-test.v")
	c.Env = append(os.Environ(), "GH0ST_SANDBOX_CHILD="+script, sandboxVar+"="+open+"\n/dev", sandboxReadVar+"=")
	b, _ := c.CombinedOutput()
	got := string(b)
	if strings.Contains(got, "SANDBOX OFF") {
		t.Skip("no Landlock in this kernel")
	}
	for _, want := range []string{"thread=yes", "write=yes", "private=no", "create=no", "environ=no", "memory=no"} {
		if !strings.Contains(got, want) {
			t.Errorf("want %s in:\n%s", want, got)
		}
	}
}
