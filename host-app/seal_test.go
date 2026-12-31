package main

import (
	"encoding/base64"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func request(rid, model string, ts time.Time, messages any) map[string]any {
	return map[string]any{"v": 1, "t": "req", "rid": rid, "model": model, "ts": ts.UnixMilli(), "messages": messages}
}

func TestSealedChat(t *testing.T) {
	host, client := newMsgKey(), newMsgKey()
	hi := []map[string]any{{"role": "user", "content": "<b>hi</b> 👋"}}
	send := func(v map[string]any) error {
		s, err := client.seal(host.Pub(), v)
		if err != nil {
			t.Fatal(err)
		}
		_, err = host.openRequest(client.Pub(), s, "m:1")
		return err
	}
	if err := send(request("12345678", "m:1", time.Now(), hi)); err != nil {
		t.Fatal("a good request was refused:", err)
	}
	bad := map[string]map[string]any{
		"another model": request("12345678", "m:2", time.Now(), hi),
		"an old one":    request("12345678", "m:1", time.Now().Add(-time.Hour), hi),
		"a bad id":      request("../../etc", "m:1", time.Now(), hi),
		"a system turn": request("12345678", "m:1", time.Now(), []map[string]any{{"role": "system", "content": "x"}}),
		"an image":      request("12345678", "m:1", time.Now(), []map[string]any{{"role": "user", "content": "x", "images": []string{"aGk="}}}),
		"a tool call":   request("12345678", "m:1", time.Now(), []map[string]any{{"role": "assistant", "content": "x", "tool_calls": []any{}}}),
		"no text":       request("12345678", "m:1", time.Now(), []map[string]any{{"role": "user", "content": map[string]any{"path": "/etc/passwd"}}}),
		"nothing":       request("12345678", "m:1", time.Now(), []any{}),
	}
	for name, v := range bad {
		if send(v) == nil {
			t.Error("accepted:", name)
		}
	}
	s, _ := client.seal(host.Pub(), request("12345678", "m:1", time.Now(), hi))
	if _, err := newMsgKey().openRequest(client.Pub(), s, "m:1"); err == nil {
		t.Error("another key opened it")
	}
	raw, _ := base64.StdEncoding.DecodeString(s)
	raw[len(raw)-1] ^= 1
	if _, err := host.openRequest(client.Pub(), base64.StdEncoding.EncodeToString(raw), "m:1"); err == nil {
		t.Error("a changed message was accepted")
	}
	for _, p := range []string{"", "02", strings.Repeat("0", 66), "02" + strings.Repeat("f", 64)} {
		if _, err := host.openRequest(p, s, "m:1"); err == nil {
			t.Error("accepted public key", p)
		}
	}
}

func TestJobOptions(t *testing.T) {
	var raw map[string]any
	_ = json.Unmarshal([]byte(`{"num_ctx":1e9,"num_gpu":99,"num_thread":999,"num_predict":1e9,"temperature":0.5,"stop":["x"]}`), &raw)
	o := jobOptions(raw, Allocation{CPU: 2, VRAM: 0})
	if len(o) != 4 || o["num_thread"] != 2 || o["num_gpu"] != 0 || o["num_predict"] != 4096 || o["temperature"] != 0.5 {
		t.Error(o)
	}
}

func TestSample(t *testing.T) {
	c := &cpuMeter{}
	c.Pct()
	time.Sleep(300 * time.Millisecond)
	if p := c.Pct(); p == nil || *p < 0 || *p > 100 {
		t.Error("CPU use", p)
	}
	if used, total, ok := memoryMB(); !ok || used <= 0 || used >= total {
		t.Error("memory", used, total)
	}
}

// The engine's sandbox: files of the owner can't be read, changed or made; its own folder works.
func TestSandbox(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip()
	}
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	owner, _ := os.UserHomeDir()
	dir, err := os.MkdirTemp(owner, ".gh0st-sandbox-test-")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(dir)
	models, data, secret := filepath.Join(dir, "models"), filepath.Join(dir, "data"), filepath.Join(dir, "secret")
	_ = os.MkdirAll(models, 0o755)
	_ = os.WriteFile(secret, []byte("s3cret"), 0o600)
	env, err := engineSandbox("/bin/sh", models, data)
	if err != nil {
		t.Fatal(err)
	}
	c := exec.Command(self, "--keep", "1", "/bin/sh", "-c", `
cat "$S" && echo LEAK; echo x >> "$S" && echo CHANGED; echo x > "$D/new" && echo MADE; ls "$D" >/dev/null && echo LISTED; ls / >/dev/null && echo ROOT
echo x > /tmp/gh0st-sandbox-x && echo TMP
echo a > "$M/part" && mv "$M/part" "$M/blob" && cat "$M/blob" >/dev/null && echo x > "$TMPDIR/y" && echo WORKS`)
	c.Env = append(append(os.Environ(), env...), "S="+secret, "D="+dir, "M="+models)
	in, _ := c.StdinPipe()
	defer in.Close()
	b, err := c.CombinedOutput()
	out := string(b)
	t.Log(out)
	if err != nil || !strings.Contains(out, "SANDBOX ON") || !strings.Contains(out, "WORKS") {
		t.Fatal("sandbox did not work:", err)
	}
	for _, x := range []string{"LEAK", "s3cret", "CHANGED", "MADE", "LISTED", "ROOT", "TMP"} {
		if strings.Contains(out, x) {
			t.Error("the sandbox allowed", x)
		}
	}
}

// Used by webapp/tests/seal.test.mjs: SEAL_INTEROP=1 answers one sealed request from stdin.
func TestInterop(t *testing.T) {
	if os.Getenv("SEAL_INTEROP") == "" {
		t.Skip()
	}
	k := newMsgKey()
	d := json.NewDecoder(os.Stdin)
	os.Stdout.WriteString("PUB " + k.Pub() + "\n")
	var j Job
	if err := d.Decode(&j); err != nil {
		t.Fatal(err)
	}
	r, err := k.openRequest(j.ClientPub, j.Sealed, j.Model)
	if err != nil {
		t.Fatal(err)
	}
	s, _ := k.seal(j.ClientPub, SealedReply{1, "res", r.Rid, j.Model, "echo: " + r.Messages[len(r.Messages)-1].Content})
	os.Stdout.WriteString("REPLY " + s + "\n")
}
