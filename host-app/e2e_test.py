#!/usr/bin/env python3
"""End-to-end check of the app on Linux: e2e_test.py APP_FOLDER CHAINS_COPY WORK_DIR
Runs the real app, Ollama and chain node against a stand-in for the network server and a second chain
node that serves CHAINS_COPY. Uses the app's usual engine/node ports, so quit the app first."""
import json, os, re, subprocess, sys, threading, time, urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
app, chains, work = map(os.path.abspath, sys.argv[1:4])
MODEL, ORACLE, PEER, PORT = "qwen2.5:0.5b", 28730, 28720, 28740
beats, jobs, done, fails = [], [], {}, 0
class O(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def out(self, v):
        b = json.dumps(v).encode(); self.send_response(200); self.send_header("Content-Length", str(len(b))); self.end_headers(); self.wfile.write(b)
    def do_GET(self): self.out({"job": jobs.pop(0) if self.path.endswith("/jobs") and jobs else None})
    def do_POST(self):
        b = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if self.path.endswith("heartbeat"): beats.append(b); self.out({"ok": True, "nodeId": "test", "allocation": b.get("allocation"), "recommendedModels": [], "hoursPerDay": 24})
        else: done[self.path.rsplit("/", 1)[1]] = b; self.out({"ok": True})
threading.Thread(target=ThreadingHTTPServer(("127.0.0.1", ORACLE), O).serve_forever, daemon=True).start()
def ok(name, cond, info=""):
    global fails; fails += not cond; print("PASS" if cond else "FAIL", name, info, flush=True)
def wait(f, s):
    end = time.time() + s
    while time.time() < end:
        try:
            v = f()
            if v: return v
        except Exception: pass
        time.sleep(.5)
def pids(pat): return subprocess.run(["pgrep", "-f", pat], capture_output=True, text=True).stdout.split()
cfgd = f"{work}/config/gh0st-host"; os.makedirs(cfgd, exist_ok=True)
json.dump({"api": f"http://127.0.0.1:{ORACLE}", "token": "t" * 32, "hoursPerDay": 24, "gpuShare": 100, "port": PORT, "modelsDir": f"{work}/models",
  "allocation": {"vram": 2, "cpu": 4, "ram": 3, "storage": 3, "bandwidth": 5}, "node": {"on": True, "peers": [f"http://127.0.0.1:{PEER}"]}}, open(f"{cfgd}/config.json", "w"))
env = {**os.environ, "XDG_CONFIG_HOME": f"{work}/config", "GH0ST_HOST_DATA": f"{work}/data"}
py = f"{app}/node/python/bin/python3"
peer = subprocess.Popen([py, "-B", "-m", "genesis.light_node"], stdin=subprocess.PIPE, stdout=open(f"{work}/peer.log", "w"), stderr=subprocess.STDOUT,
  env={**os.environ, "PYTHONPATH": f"{app}/node/app", "GENESIS_HOME": chains, "GENESIS_NODE_KEY": "p" * 32, "GENESIS_NODE_LISTEN": "127.0.0.1:28721", "GENESIS_P2P_LISTEN": f"127.0.0.1:{PEER}"})
def start(): return subprocess.Popen([f"{app}/gh0st-host", "--background"], env=env, stdout=open(f"{work}/app.out", "a"), stderr=subprocess.STDOUT)
p = start()
def call(path, body=None, key=True):
    k = open(next(f"{cfgd}/{f}" for f in os.listdir(cfgd) if "key" in f)).read().strip()
    r = urllib.request.Request(f"http://127.0.0.1:{PORT}{path}", None if body is None else json.dumps(body).encode(), {"Content-Type": "application/json", **({"X-Gh0st-Key": k} if key else {})})
    return json.load(urllib.request.urlopen(r, timeout=120))
st = lambda: call("/api/state")
try:
    ok("app starts", wait(st, 20) is not None)
    try: call("/api/state", key=False); ok("dashboard needs its key", False)
    except urllib.error.HTTPError as e: ok("dashboard needs its key", e.code in (401, 403), e.code)
    ask = lambda: {c["name"]: c["blocks"] for c in json.load(urllib.request.urlopen(urllib.request.Request("http://127.0.0.1:28721/status", headers={"X-Node-Key": "p" * 32}), timeout=5))["chains"]}
    src = wait(ask, 30)
    def synced():
        i = st()["node"]["info"]; return i and {c["name"]: c["blocks"] for c in i["chains"]} == src and i["genesisOk"]
    ok("7 chains sync from another node", bool(wait(synced, 60)), src)
    r = call("/api/models/pull", {"model": "llama3.1:70b"}); wait(lambda: any(x.get("error") for x in st()["pulls"].values()) if isinstance(st()["pulls"], dict) else any(x.get("error") for x in st()["pulls"]), 30)
    ok("a model over the storage share is refused", "storage share" in json.dumps(st()["pulls"]), json.dumps(st()["pulls"])[:200])
    call("/api/models/pull", {"model": MODEL})
    ok("a model that fits downloads", bool(wait(lambda: any(m["name"] == MODEL for m in st()["ollama"]["models"]), 100)))
    call("/api/sharing", {"on": True}); ok("the GPU is prepared before the network may send jobs", bool(wait(lambda: "GPU ready after" in json.dumps(st()), 60)), re.findall("GPU ready after \\d+ s", json.dumps(st())))
    ok("network hears of the fitting model only", bool(wait(lambda: beats and MODEL in beats[-1]["models"], 75)), beats[-1]["models"] if beats else "no beat")
    def job(n, tokens=60):
        jobs.append({"id": n, "model": MODEL, "messages": [{"role": "user", "content": "Count from 1 to 200."}], "options": {"num_predict": tokens, "temperature": 0}})
        t = time.time(); r = wait(lambda: done.get(n), 90); return r, time.time() - t
    r, s = job("a"); ok("a job is answered", bool(r and r.get("result")), f"{s:.1f} s, {str(r)[:70]}")
    lm = json.load(urllib.request.urlopen("http://127.0.0.1:17874/api/ps"))["models"]; v = sum(m["size_vram"] for m in lm)
    ok("GPU memory within the 2 GB share", 0 < v <= 2 << 30, f"{v / 2**30:.2f} GB")
    cg = subprocess.run("systemctl --user show gh0sthost.slice -p MemoryMax -p MemoryCurrent -p MemorySwapMax", shell=True, capture_output=True, text=True).stdout.split()
    ok("kernel holds RAM at 3 GB", f"MemoryMax={3 << 30}" in cg and "MemorySwapMax=0" in cg, cg)
    procs = subprocess.run("cat $(find /sys/fs/cgroup -path '*gh0sthost.slice*' -name cgroup.procs)", shell=True, capture_output=True, text=True).stdout.split()
    names = {open(f"/proc/{x}/comm").read().strip(): len(os.sched_getaffinity(int(x))) for x in procs}
    ok("engine, model runner and node run on 4 processors", all(n == 4 for c, n in names.items() if c != "systemd-run") and any("ollama" in c for c in names) and any("python" in c for c in names), names)
    call("/api/config", {"gpuShare": 30}); time.sleep(1)
    def speed(n):
        t = time.time(); b = json.dumps({"model": MODEL, "prompt": "Count from 1 to 900.", "stream": False, "options": {"num_predict": 500, "temperature": 0}}).encode()
        o = json.load(urllib.request.urlopen(urllib.request.Request("http://127.0.0.1:17874/api/generate", b), timeout=100)); return o["eval_count"] / (o["eval_duration"] / 1e9)
    speed(0); slow = speed(1); call("/api/config", {"gpuShare": 100}); time.sleep(2); fast = speed(2)
    ok("GPU speed 30% slows the work", slow < fast * .6, f"{slow:.0f} against {fast:.0f} tokens a second")
    call("/api/config", {"allocation": {"vram": 0, "cpu": 2, "ram": 3, "storage": 3, "bandwidth": 5}})
    ok("new limits restart everything", bool(wait(lambda: "New limits are active" in json.dumps(st()), 60)))
    r, s = job("b", 20); v = sum(m["size_vram"] for m in json.load(urllib.request.urlopen("http://127.0.0.1:17874/api/ps"))["models"])
    ok("0 GB of GPU memory means CPU only", bool(r and r.get("result")) and v == 0, f"{s:.1f} s, {v} bytes on the GPU")
    r = call("/api/science", {"on": True}); ok("science needs GPU memory", "GPU memory" in r.get("error", ""), r)
    print("used:", st()["used"])
    p.kill(); p.wait(); time.sleep(3)
    left = subprocess.run("cat $(find /sys/fs/cgroup -path '*gh0sthost.slice*' -name cgroup.procs) 2>/dev/null", shell=True, capture_output=True, text=True).stdout.split()
    ok("nothing keeps running after the app is killed", not left, left)
    p = start(); ok("it starts again after a crash", bool(wait(lambda: synced(), 60)))
    p.terminate(); ok("quits cleanly", p.wait(40) is not None)
finally:
    p.kill(); peer.stdin.close()
    try: peer.wait(15)
    except Exception: peer.kill()
print("failed:", fails); sys.exit(bool(fails))
