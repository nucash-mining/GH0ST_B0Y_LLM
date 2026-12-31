#!/usr/bin/env python3
"""
GH0ST_B0Y Node Agent v2
Connects your PC hardware to the decentralized EV-LLM network.
Usage: python3 ghostboy-agent.py --token YOUR_AGENT_TOKEN

  --headless            plain log lines instead of the full-screen display (used by the desktop node manager)
  --no-install          never install Ollama; exit with a message if it isn't running
  --no-pull             never download models; serve only what Ollama already has
  --allocation-file F   JSON {"allocation": {vram,cpu,ram,storage,bandwidth}, "hoursPerDay": n}, re-read on
                        every heartbeat, so what you share can change without restarting the agent
  --science DIR         run BOINC science (e.g. Kessler@Home for GooseCoin) on the GPU while no LLM work is
                        waiting. DIR is the BOINC client's data folder (the one holding gui_rpc_auth.cfg)
  --science-port N      that client's control port (31416; the GooseCoin mainnet wallet's own client uses 31429)
  --science-client EXE  start this BOINC program as the agent's own client in DIR, and stop it with the agent. Use it
                        where the installed BOINC runs as another user (Ubuntu, Debian), whose files the agent can't read
  --science-idle S      seconds without LLM work before the GPU goes back to science (180)
  --science-share P     percent of the time science may use the GPU, to keep it cooler (100; Linux and Windows)
  $KESSLER_KEY          account key from your Kessler@Home account page (123_ and 32 letters and digits): signs that
                        BOINC client in if it isn't yet (or put the key in DIR/kessler_key, deleted once used). The GooseCoin wallet's own client signs in in the wallet
"""

import http.client
import argparse
import atexit
import base64
import binascii
import hashlib
import json
import os
import platform
import re
import shutil
import signal
import socket
import subprocess
import sys
import time
import threading
import urllib.request
import urllib.error
import urllib.parse
from datetime import datetime

API_BASE = os.environ.get("GHOSTBOY_API", "https://llm-api.wattxchange.app").rstrip("/")  # override with --api
AGENT_VERSION = "1.7"
AGENT_UA = f"GH0ST_B0Y-node-agent/{AGENT_VERSION} (+https://llm-api.wattxchange.app)"
OLLAMA_BASE = "http://127.0.0.1:11434"
POLL_INTERVAL = 5      # seconds between job polls when the network can't keep one open
POLL_WAIT = 20         # seconds a request for work stays open, so a chat arrives the moment it is sent
LIVE_INTERVAL = 10     # seconds between live hardware readings
HEARTBEAT_INTERVAL = 60
HEADLESS = False
ALLOCATION_FILE = None
NO_PULL = False
CHATS = 1              # chats answered at once (--chats)


def ollama_env():
    """The `ollama` CLI ignores --ollama-url; point it at the same server via OLLAMA_HOST."""
    return dict(os.environ, OLLAMA_HOST=OLLAMA_BASE)


# ── Packages the agent needs; installed if missing ────────────────────────────────────

def ensure_packages():
    for module, why in (("rich", "display"), ("cryptography", "chat encryption")):
        try:
            __import__(module)
        except ImportError:
            print(f"[GH0ST_B0Y] Installing {module} ({why})...")
            subprocess.check_call([sys.executable, "-m", "pip", "install", module, "-q"])

ensure_packages()

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

from rich.console import Console
from rich.layout import Layout
from rich.live import Live
from rich.panel import Panel
from rich.table import Table
from rich.text import Text
from rich.progress import Progress, SpinnerColumn, TextColumn
from rich import box

console = Console()


# ── Encrypted chat ────────────────────────────────────────────────────────────

# WATTx encrypted messaging (WATTx Core, src/wallet/messaging.cpp): the key is SHA256(SHA256(compressed
# secp256k1 shared point)), the payload nonce(12) || AES-256-GCM ciphertext || tag(16). The key pair is
# made at every start and only lives in memory. No chat text is written to disk or to the log.
MSG_KEY = ec.generate_private_key(ec.SECP256K1())
MSG_PUB = MSG_KEY.public_key().public_bytes(Encoding.X962, PublicFormat.CompressedPoint).hex()
MAX_SEALED, MAX_TURNS, MAX_CHARS, MAX_MEMORY, MAX_AGE = 400_000, 200, 160_000, 32_000, 15 * 60
# Must match webapp/src/lib/identity.ts word for word: model checks compare answers given the same prompt.
IDENTITY = "You are the assistant of GH0ST_B0Y EV-LLM, a network of computers that people host and share. You run the open-weight model {model} on one of those computers. The model's original developer trained it, but does not run it here: this network does not send chats to the developer's servers or to a cloud AI service. If asked who you are, where you run or what hardware you use, answer from these facts. You can't see the exact hardware of the computer that is answering; say so instead of guessing. Otherwise just help, without bringing this up."
MEMORY_HEADER = "GH0ST.MD — the user's persistent instructions and memory:\n\n"


class Refused(Exception):
    """A job this computer won't run. Its text never holds chat content."""


def shared_keys(pub):
    """Both possible keys: the library gives the shared point's x only, and its y is even or odd."""
    try:
        point = ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256K1(), bytes.fromhex(pub))
    except (ValueError, TypeError):
        raise Refused("bad public key")
    x = MSG_KEY.exchange(ec.ECDH(), point)
    return [hashlib.sha256(hashlib.sha256(head + x).digest()).digest() for head in (b"\x02", b"\x03")]


def open_sealed(pub, sealed):
    """Returns the message and the key that opened it (the answer uses the same one)."""
    if not isinstance(sealed, str) or len(sealed) > MAX_SEALED:
        raise Refused("sealed message is not valid")
    try:
        raw = base64.b64decode(sealed, validate=True)
    except (binascii.Error, ValueError):
        raise Refused("sealed message is not valid")
    if len(raw) <= 28:
        raise Refused("sealed message is not valid")
    for key in shared_keys(pub):
        try:
            return json.loads(AESGCM(key).decrypt(raw[:12], raw[12:], None)), key
        except InvalidTag:
            continue
        except ValueError:
            break
    raise Refused("sealed message can't be opened with this key")


def seal(key, value):
    nonce = os.urandom(12)
    return base64.b64encode(nonce + AESGCM(key).encrypt(nonce, json.dumps(value, ensure_ascii=False).encode(), None)).decode()


def clean_turns(v):
    """Plain text from the user and the assistant. Other roles, images, tool calls and unknown fields are refused."""
    if not isinstance(v, list) or not 0 < len(v) <= MAX_TURNS:
        raise Refused("messages are not plain text turns")
    total = 0
    for m in v:
        if not isinstance(m, dict) or set(m) != {"role", "content"} or m["role"] not in ("user", "assistant") or not isinstance(m["content"], str):
            raise Refused("messages are not plain text turns")
        total += len(m["content"])
    if total > MAX_CHARS:
        raise Refused("the conversation is too long")
    return [{"role": m["role"], "content": m["content"]} for m in v]


def read_job(job):
    """Opens and checks a job before anything reaches the model: (messages, options, reply(text) -> body to send)."""
    model = job.get("model")
    if model not in get_loaded_models() and f"{model}:latest" not in get_loaded_models():
        raise Refused("this computer does not share the model")
    if not job.get("sealed"):   # only the network's own model checks may come unencrypted
        return clean_turns(job.get("messages")), job.get("options"), lambda text: {"result": text}
    r, key = open_sealed(job.get("clientPub"), job["sealed"])
    if not isinstance(r, dict) or r.get("v") != 1 or r.get("t") != "req" or not re.fullmatch(r"[\w-]{8,64}", str(r.get("rid")), re.A):
        raise Refused("not a chat request")
    if r.get("model") != model:
        raise Refused("model does not match the job")
    ts = r.get("ts")
    if not isinstance(ts, (int, float)) or abs(time.time() - ts / 1000) > MAX_AGE:
        raise Refused("request is too old (is this computer's clock right?)")
    messages, memory = clean_turns(r.get("messages")), r.get("memory") or ""
    if not isinstance(memory, str) or len(memory) > MAX_MEMORY:
        raise Refused("memory is not valid")
    if memory.strip():
        messages.insert(0, {"role": "system", "content": MEMORY_HEADER + memory.strip()})
    return messages, r.get("options"), lambda text: {"sealedResult": seal(key, {"v": 1, "t": "res", "rid": r["rid"], "model": model, "content": text})}


# ── Hardware detection ────────────────────────────────────────────────────────

def detect_gpu():
    # NVIDIA
    try:
        out = subprocess.check_output(
            ["nvidia-smi", "--query-gpu=name,memory.total", "--format=csv,noheader,nounits"],
            stderr=subprocess.DEVNULL, text=True
        ).strip().splitlines()
        if out:
            name, vram_mib = out[0].rsplit(",", 1)
            return name.strip(), round(float(vram_mib.strip()) / 1024)   # nvidia-smi reports MiB
    except Exception:
        pass
    # AMD ROCm
    try:
        out = subprocess.check_output(["rocm-smi", "--showproductname"], stderr=subprocess.DEVNULL, text=True)
        for line in out.splitlines():
            if "GPU" in line and ":" in line:
                return line.split(":")[-1].strip(), None
    except Exception:
        pass
    # AMD/Intel via lspci
    try:
        out = subprocess.check_output(["lspci"], stderr=subprocess.DEVNULL, text=True)
        for line in out.splitlines():
            if "VGA" in line or "3D" in line or "Display" in line:
                return line.split(":")[-1].strip(), None
    except Exception:
        pass
    return None, None


def detect_cpu():
    try:
        if platform.system() == "Linux":
            with open("/proc/cpuinfo") as f:
                for line in f:
                    if line.startswith("model name"):
                        return line.split(":", 1)[1].strip()
        elif platform.system() == "Darwin":
            return subprocess.check_output(["sysctl", "-n", "machdep.cpu.brand_string"], text=True).strip()
        elif platform.system() == "Windows":
            import winreg
            key = winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE,
                                  r"HARDWARE\DESCRIPTION\System\CentralProcessor\0")
            return winreg.QueryValueEx(key, "ProcessorNameString")[0]
    except Exception:
        pass
    return platform.processor() or "Unknown CPU"


def detect_ram_gb():
    try:
        if platform.system() == "Linux":
            with open("/proc/meminfo") as f:
                for line in f:
                    if line.startswith("MemTotal"):
                        return round(int(line.split()[1]) / 1024 / 1024)
        elif platform.system() == "Darwin":
            return round(int(subprocess.check_output(["sysctl", "-n", "hw.memsize"], text=True)) / 2**30)
        elif platform.system() == "Windows":
            import ctypes
            class MEMSTATUS(ctypes.Structure):
                _fields_ = [("length", ctypes.c_ulong), ("load", ctypes.c_ulong), ("total", ctypes.c_ulonglong),
                            ("rest", ctypes.c_ulonglong * 6)]
            m = MEMSTATUS(length=ctypes.sizeof(MEMSTATUS))
            if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(m)):   # the older call stops at 4 GB
                return round(m.total / 2**30)
    except Exception:
        pass
    return None


def detect_storage_gb():
    try:
        return round(shutil.disk_usage("/").total / 2**30)
    except Exception:
        return None


def get_vram_used_mb():
    try:
        out = subprocess.check_output(
            ["nvidia-smi", "--query-gpu=memory.used", "--format=csv,noheader,nounits"],
            stderr=subprocess.DEVNULL, text=True
        ).strip()
        return int(out.splitlines()[0].strip())
    except Exception:
        return None


def read_gpu():
    """Utilization %, memory used and total (MB), watts and temperature over all NVIDIA GPUs; {} without one."""
    try:
        out = subprocess.check_output(["nvidia-smi", "--query-gpu=utilization.gpu,memory.used,memory.total,power.draw,temperature.gpu",
                                       "--format=csv,noheader,nounits"], stderr=subprocess.DEVNULL, text=True, timeout=10)
    except Exception:
        return {}
    cols = [[], [], [], [], []]
    for line in out.strip().splitlines():
        for col, v in zip(cols, line.split(",")):
            try:
                col.append(float(v))
            except ValueError:
                pass
    how = (("gpuUtil", lambda c: sum(c) / len(c)), ("vramUsedMb", sum), ("vramTotalMb", sum), ("powerW", sum), ("tempC", max))
    return {name: round(f(c), 1) for (name, f), c in zip(how, cols) if c}


_cpu_last = None


def cpu_percent():
    """CPU use of the whole computer since the last call (Linux and Windows)."""
    global _cpu_last
    try:
        if platform.system() == "Linux":
            with open("/proc/stat") as f:
                t = [int(x) for x in f.readline().split()[1:9]]
            total, idle = sum(t), t[3] + t[4]
        elif platform.system() == "Windows":
            import ctypes
            idle_, kernel, user = (ctypes.c_ulonglong() for _ in range(3))
            ctypes.windll.kernel32.GetSystemTimes(ctypes.byref(idle_), ctypes.byref(kernel), ctypes.byref(user))
            total, idle = kernel.value + user.value, idle_.value
        else:
            return None
    except Exception:
        return None
    last, _cpu_last = _cpu_last, (total, idle)
    if not last or total <= last[0]:
        return None
    return round(max(0.0, 100 * (1 - (idle - last[1]) / (total - last[0]))), 1)


def memory_mb():
    try:
        with open("/proc/meminfo") as f:
            m = {k: int(v.split()[0]) / 1024 for k, v in (line.split(":", 1) for line in f)}
        return {"ramUsedMb": round(m["MemTotal"] - m["MemAvailable"]), "ramTotalMb": round(m["MemTotal"])}
    except Exception:
        return {}


def engine_models():
    """Models Ollama holds in memory now, with their sizes."""
    try:
        with urllib.request.urlopen(f"{OLLAMA_BASE}/api/ps", timeout=5) as r:
            return json.loads(r.read()).get("models") or []
    except Exception:
        return []


def live_sample():
    s = {**read_gpu(), **memory_mb(), "engineVramMb": sum(m.get("size_vram", 0) for m in engine_models()) >> 20}
    cpu = cpu_percent()
    return s if cpu is None else {**s, "cpuPct": cpu}


class JobMeter:
    """Measures the hardware one job uses: GPU time and energy sampled every second, memory from Ollama.
    Jobs that run side by side share the GPU time and energy equally."""

    def __init__(self):
        self.t0, self.stop, self.samples = time.time(), threading.Event(), []
        self.thread = threading.Thread(target=self.watch, daemon=True)
        self.thread.start()

    def watch(self):
        while True:
            part = 1 / max(1, len(state.running))
            self.samples.append({k: v * part if k in ("gpuUtil", "powerW") else v for k, v in read_gpu().items() if v is not None})
            if self.stop.wait(1):
                return

    def finish(self, model, data=None):
        seconds = time.time() - self.t0
        self.stop.set()
        self.thread.join(12)
        use = {"seconds": round(seconds, 2)}
        util, watts = ([s[k] for s in self.samples if k in s] for k in ("gpuUtil", "powerW"))
        if util:
            use["gpuSeconds"] = round(sum(util) / len(util) / 100 * seconds, 2)
        if watts:
            use["energyWh"] = round(sum(watts) / len(watts) * seconds / 3600, 5)
        for m in engine_models():
            if m.get("name") in (model, f"{model}:latest"):
                use["vramMb"], use["ramMb"] = m.get("size_vram", 0) >> 20, max(0, m.get("size", 0) - m.get("size_vram", 0)) >> 20
        out = (data or {}).get("eval_count") or 0
        use.update(promptTokens=(data or {}).get("prompt_eval_count") or 0, outputTokens=out)
        if out and seconds > 0:
            use["tokensPerSec"] = round(out / seconds, 1)
        return use


# ── Ollama management ─────────────────────────────────────────────────────────

def is_ollama_running(base=None):
    base = base or OLLAMA_BASE
    try:
        urllib.request.urlopen(f"{base}/api/tags", timeout=3)
        return True
    except Exception:
        return False


def install_ollama():
    console.print("[cyan]Installing Ollama...[/cyan]")
    if platform.system() == "Linux":
        os.system("curl -fsSL https://ollama.com/install.sh | sh")
    elif platform.system() == "Darwin":
        console.print("[yellow]Download Ollama from https://ollama.com/download then restart this agent.[/yellow]")
        sys.exit(1)
    elif platform.system() == "Windows":
        console.print("[yellow]Download Ollama from https://ollama.com/download then restart this agent.[/yellow]")
        sys.exit(1)


def start_ollama():
    if is_ollama_running():
        return True
    if not shutil.which("ollama"):
        install_ollama()
    subprocess.Popen(["ollama", "serve"], env=dict(os.environ, OLLAMA_NUM_PARALLEL=str(CHATS)), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    for _ in range(30):
        time.sleep(1)
        if is_ollama_running():
            return True
    return False


def get_loaded_models():
    try:
        with urllib.request.urlopen(f"{OLLAMA_BASE}/api/tags", timeout=5) as r:
            # Ollama's cloud models would send the chat to another company's servers: never offered, never run.
            return [m["name"] for m in json.loads(r.read()).get("models", [])
                    if not (m.get("remote_host") or m.get("remote_model") or re.search(r"[:-]cloud$", m["name"]))]
    except Exception:
        return []


def pick_default_model(vram_gb, ram_gb=None):
    """First-start model, matching the oracle's model ladder (src/lib/model-ladder.ts).
    After the first heartbeat the oracle sends recommendedModels for the operator's
    allocation and the agent pulls those instead."""
    if vram_gb:
        if vram_gb >= 49:
            return "llama3.1:70b"
        if vram_gb >= 25:
            return "qwen2.5:32b"
        if vram_gb >= 13:
            return "qwen2.5:14b"
        if vram_gb >= 7:
            return "qwen2.5:7b"
        if vram_gb >= 4:
            return "phi3.5"
        if vram_gb >= 3:
            return "llama3.2:3b"
    # CPU-only: small models stay smooth
    ram = ram_gb or 0
    if ram >= 14:
        return "phi3.5"
    if ram >= 6:
        return "qwen2.5:1.5b"
    if ram >= 3:
        return "llama3.2:1b"
    return "qwen2.5:0.5b"


_pulling = set()
_pull_lock = threading.Lock()


def ensure_models(models):
    """Pull recommended models we don't have yet, one at a time, in the background."""
    if NO_PULL:
        have = set(get_loaded_models())
        missing = [m for m in models if m not in have and f"{m}:latest" not in have]
        if missing and missing != getattr(state, "skipped_pulls", None):
            state.log(f"Recommended for your allocation (not downloading, --no-pull): {', '.join(missing)}", "yellow")
            state.skipped_pulls = missing
        return
    have = set(get_loaded_models())
    missing = [m for m in models if m not in have and f"{m}:latest" not in have]
    with _pull_lock:
        missing = [m for m in missing if m not in _pulling]
        if not missing:
            return
        _pulling.update(missing)

    def worker():
        for m in missing:
            state.log(f"Pulling {m} (fits your allocation)...", "yellow")
            try:
                subprocess.run(["ollama", "pull", m], check=False, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                               env=ollama_env())
                state.log(f"Ready: {m}", "green")
            finally:
                with _pull_lock:
                    _pulling.discard(m)
        state.update(models=get_loaded_models())

    threading.Thread(target=worker, daemon=True).start()


def pull_model(model):
    console.print(f"[cyan]Pulling {model} — this may take a few minutes...[/cyan]")
    subprocess.run(["ollama", "pull", model], check=False, env=ollama_env())


# Decoding settings a job may set. Only randomness and length: a job can never change
# threads, context size, GPU use or anything else about how this machine runs Ollama.
JOB_OPTION_KEYS = {"temperature": float, "seed": int, "top_k": int, "top_p": float, "num_predict": int}


def job_options(raw):
    out = {}
    if isinstance(raw, dict):
        for k, typ in JOB_OPTION_KEYS.items():
            if k in raw:
                try:
                    out[k] = typ(raw[k])
                except (TypeError, ValueError):
                    pass
    if "num_predict" in out:
        out["num_predict"] = max(1, min(out["num_predict"], 4096))
    else:
        out["num_predict"] = 4096
    return out


def with_identity(model, messages):
    """Tells the model where it really runs; otherwise Qwen says it is on Alibaba Cloud."""
    own = IDENTITY.replace("{model}", model)
    if messages and messages[0]["role"] == "system":
        return [{"role": "system", "content": own + "\n\n" + messages[0]["content"]}] + messages[1:]
    return [{"role": "system", "content": own}] + messages


def run_inference(messages, model, options=None):
    body = {"model": model, "messages": with_identity(model, messages), "stream": False}
    opts = job_options(options)
    # Respect the operator's CPU allocation (threads Ollama may use for this request).
    cpu_threads = int(state.allocation.get("cpu") or 0)
    if cpu_threads > 0:
        opts["num_thread"] = cpu_threads
    if opts:
        body["options"] = opts
    if science:
        body["keep_alive"] = science.idle   # then Ollama frees the GPU and science gets it back
    payload = json.dumps(body).encode()
    req = urllib.request.Request(
        f"{OLLAMA_BASE}/api/chat",
        data=payload,
        headers={"Content-Type": "application/json"},
        method="POST"
    )
    with urllib.request.urlopen(req, timeout=300) as r:
        data = json.loads(r.read())
        return data


# ── GPU science in the idle time ──────────────────────────────────────────────

# Keeps science at SHARE percent of the GPU by freezing its process for part of every second, which loses
# no work. It is a process of its own so that a task is never left frozen: when the agent stops for any
# reason its input closes, and it lets the task run on. It only touches processes in BOINC's slot folders.
LIMITER = r"""
import os, select, signal, sys, time
slots, run = os.path.realpath(sys.argv[1]) + os.sep, int(sys.argv[2]) / 100
frozen = []
def thaw(*_):
    while frozen:
        try: os.kill(frozen.pop(), signal.SIGCONT)
        except OSError: pass
def stop(*_):
    thaw(); os._exit(0)
signal.signal(signal.SIGTERM, stop); signal.signal(signal.SIGINT, stop)
pids, buf = [], b""
def listen(seconds):
    global pids, buf
    end = time.monotonic() + seconds
    while (left := end - time.monotonic()) > 0:
        if select.select([0], [], [], left)[0]:
            part = os.read(0, 4096)
            if not part: stop()
            *lines, buf = (buf + part).split(b"\n")
            if lines:
                old, pids = pids, [int(x) for x in lines[-1].split()]
                if pids != old: return
while True:
    listen(run if pids else 3600)
    for pid in pids:
        try:
            if (os.readlink(f"/proc/{pid}/cwd") + os.sep).startswith(slots):
                frozen.append(pid)
                os.kill(pid, signal.SIGSTOP)
        except OSError: pass
    if frozen: listen(1 - run)
    thaw()
"""

# The same for Windows, which has no signals and cannot select() on a pipe. A task's program lives in BOINC's
# projects folder. The handle stays open while a task is frozen, so a reused process number is never touched.
LIMITER_WINDOWS = r"""
import ctypes, os, queue, sys, threading, time
from ctypes import wintypes as w
data, run = sys.argv[1], int(sys.argv[2]) / 100
programs = os.path.normcase(os.path.realpath(os.path.join(os.path.dirname(data), "projects"))) + os.sep
k, nt = ctypes.WinDLL("kernel32"), ctypes.WinDLL("ntdll")
k.OpenProcess.restype, k.OpenProcess.argtypes = w.HANDLE, [w.DWORD, w.BOOL, w.DWORD]
k.CloseHandle.argtypes = nt.NtSuspendProcess.argtypes = nt.NtResumeProcess.argtypes = [w.HANDLE]
k.QueryFullProcessImageNameW.argtypes = [w.HANDLE, w.DWORD, w.LPWSTR, ctypes.POINTER(w.DWORD)]
frozen, pids, inbox = [], [], queue.Queue()
def read():
    for line in sys.stdin.buffer: inbox.put([int(x) for x in line.split()])
    inbox.put(None)
    time.sleep(3600)   # a thread that ends while the process exits can hang the exit
def freeze(pid):
    h = k.OpenProcess(0x1800, False, pid)   # suspend/resume, query
    if not h: return
    name, size = ctypes.create_unicode_buffer(32768), w.DWORD(32768)
    if k.QueryFullProcessImageNameW(h, 0, name, ctypes.byref(size)) and \
            os.path.normcase(os.path.realpath(name.value)).startswith(programs) and nt.NtSuspendProcess(h) >= 0:
        frozen.append(h)
    else: k.CloseHandle(h)
def thaw():
    while frozen:
        h = frozen.pop(); nt.NtResumeProcess(h); k.CloseHandle(h)
def listen(seconds):
    global pids
    end = time.monotonic() + seconds
    while (left := end - time.monotonic()) > 0:
        try: new = inbox.get(timeout=left)
        except queue.Empty: return
        if new is None: thaw(); os._exit(0)
        old, pids = pids, new
        if pids != old: return
threading.Thread(target=read, daemon=True).start()
while True:
    listen(run if pids else 3600)
    for pid in pids: freeze(pid)
    if frozen: listen(1 - run)
    thaw()
"""
LIMITERS = {"linux": LIMITER, "win32": LIMITER_WINDOWS}


class Science:
    """Shares the GPU between BOINC science and LLM work: science runs by default, LLM work goes first.

    The agent only ever sets a short timed pause on BOINC's GPU work and renews it while Ollama holds the
    GPU. It never changes BOINC's lasting setting, so if the agent dies science comes back by itself, and
    a stop the owner made in BOINC (or in the GooseCoin wallet) stays as it is."""

    HOLD = 60        # seconds one pause lasts; renewed every LOOK
    LOOK = 5
    RELEASE = 20     # longest wait for the science app to leave the GPU

    def __init__(self, folder, port, idle, share=100, client=None):
        self.folder, self.port, self.idle, self.share = os.path.expanduser(folder), port, idle, share
        self.client, self.process, self.started = client, None, 0
        self.limiter = None
        self.paused = False
        self.problem = None

    def start_client(self):
        """Run our own BOINC client (--science-client), and start it again if it ever stops."""
        if not self.client or (self.process and self.process.poll() is None):
            return
        self.started = time.monotonic()
        os.makedirs(self.folder, mode=0o700, exist_ok=True)
        prefs = os.path.join(self.folder, "global_prefs_override.xml")
        if not os.path.exists(prefs):
            with open(prefs, "w") as f:
                f.write(CLIENT_PREFS)
        options = {"preexec_fn": die_with_agent} if sys.platform == "linux" else \
            {"creationflags": getattr(subprocess, "CREATE_NO_WINDOW", 0)}
        self.process = subprocess.Popen(
            [self.client, "--dir", self.folder, "--gui_rpc_port", str(self.port), "--allow_multiple_clients", "--redirectio"],
            cwd=self.folder, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, **options)
        if sys.platform == "win32":
            die_with_agent_windows(self.process)

    def stop_client(self):
        if self.process and self.process.poll() is None:
            self.process.terminate()   # science goes on from its last save
            try:
                self.process.wait(10)
            except subprocess.TimeoutExpired:
                self.process.kill()

    def rpc(self, *requests):
        """Log in to the client's control port, send the requests, return the last answer."""
        with open(os.path.join(self.folder, "gui_rpc_auth.cfg")) as f:
            password = f.read().strip()
        with socket.create_connection(("127.0.0.1", self.port), timeout=5) as s:
            def ask(body):
                s.sendall(f"<boinc_gui_rpc_request>\n{body}\n</boinc_gui_rpc_request>\n\x03".encode())
                buf = b""
                while not buf.endswith(b"\x03"):
                    part = s.recv(65536)
                    if not part:
                        raise OSError("BOINC closed the connection")
                    buf += part
                return buf[:-1].decode("utf-8", "replace")

            nonce = self.tag(ask("<auth1/>"), "nonce") or ""
            proof = hashlib.md5((nonce + password).encode()).hexdigest()
            if "<authorized" not in ask(f"<auth2>\n<nonce_hash>{proof}</nonce_hash>\n</auth2>"):
                raise OSError("BOINC refused the password in gui_rpc_auth.cfg")
            answer = ""
            for body in requests:
                answer = ask(body)
                if "<error" in answer or "<unauthorized" in answer:
                    raise OSError("BOINC refused the request")
            return answer

    @staticmethod
    def tag(xml, name):
        m = re.search(rf"<{name}>([^<]*)</{name}>", xml)
        return m.group(1).strip() if m else None

    def sign_in(self, key):
        """Attach the client to Kessler@Home with the owner's account key, unless it already is."""
        def project():
            for part in self.rpc("<get_project_status/>").split("<project>")[1:]:
                if "kesslerathome.org" in (self.tag(part, "master_url") or ""):
                    return part
        key_file = os.path.join(self.folder, "kessler_key")
        def forget():
            if os.path.exists(key_file):
                os.remove(key_file)   # BOINC keeps its own copy from here on
        def go():
            for _ in range(60 if self.client else 0):   # our own client was only just started
                try:
                    self.rpc("<get_cc_status/>")
                    break
                except OSError:
                    time.sleep(1)
            attached = project()
            if attached and (self.tag(attached, "user_name") or not os.path.exists(key_file)):
                forget()
                return
            if attached:   # stopped before an earlier key was checked
                self.rpc(f"<project_detach>\n<project_url>{KESSLER}</project_url>\n</project_detach>")
                time.sleep(3)
            self.rpc(f"<project_attach>\n<project_url>{KESSLER}</project_url>\n<authenticator>{key}</authenticator>\n"
                     "<project_name>Kessler@home</project_name>\n</project_attach>")
            for _ in range(45):   # the project names the account once it has accepted the key
                time.sleep(2)
                if self.tag(project() or "", "user_name"):
                    state.log("Signed in to Kessler@Home", "green")
                    forget()
                    return
            # a wrong key would otherwise stay attached and block the right one
            self.rpc(f"<project_detach>\n<project_url>{KESSLER}</project_url>\n</project_detach>")
            state.log("Kessler@Home did not accept the account key (or did not answer). Check it and start again", "red")
        if not re.fullmatch(r"\d+_[0-9a-f]{32}", key):
            state.log("That is not a Kessler@Home account key: expected a number, _ and 32 letters and digits", "red")
            return
        self.guard(go)

    def hold(self):
        """Pause GPU science for HOLD seconds, unless the owner already stopped it for longer."""
        cc = self.rpc("<get_cc_status/>")
        mode, lasting = self.tag(cc, "gpu_mode"), self.tag(cc, "gpu_mode_perm")
        left = float(self.tag(cc, "gpu_mode_delay") or 0)
        if mode == "3" and (lasting == "3" or left > self.HOLD):
            return
        self.rpc(f"<set_gpu_mode>\n<never/>\n<duration>{self.HOLD}</duration>\n</set_gpu_mode>")

    def on_gpu(self):
        """Process ids of the science tasks on the GPU, or still leaving it."""
        pids = []
        for task in self.rpc("<get_results>\n<active_only>1</active_only>\n</get_results>").split("<result>")[1:]:
            uses_gpu = "GPU" in (self.tag(task, "resources") or "") or \
                re.search("cuda|opencl|hip|nvidia|ati", self.tag(task, "plan_class") or "")
            if uses_gpu and self.tag(task, "active_task_state") in ("1", "8"):   # executing, quitting
                pids.append(self.tag(task, "pid") or "0")
        return pids

    def limit(self, pids):
        """Tell the limiter which science processes to hold back; none means let everything run."""
        if self.share >= 100 or not (pids or self.limiter):
            return
        if not self.limiter or self.limiter.poll() is not None:
            self.limiter = subprocess.Popen(
                [sys.executable, "-c", LIMITERS[sys.platform], os.path.join(self.folder, "slots"), str(self.share)],
                stdin=subprocess.PIPE, start_new_session=True,
                # its own hidden console: closing the agent's window must not kill it while a task is frozen
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        self.limiter.stdin.write((" ".join(pids) + "\n").encode())
        self.limiter.stdin.flush()

    def guard(self, fn):
        """LLM work never waits on, or fails because of, a BOINC that is missing or not answering."""
        try:
            fn()
            if self.problem:
                state.log("Science: BOINC answers again", "green")
            self.problem = None
            return True
        except (OSError, ValueError) as e:
            starting = self.client and time.monotonic() - self.started < 30   # our own client needs a moment
            if str(e) != self.problem and not starting:
                self.problem = str(e)
                state.log(f"Science: cannot control BOINC ({e})", "red")
            return False

    def yield_gpu(self):
        """Before an LLM job: pause science and wait until it has left the GPU."""
        def go():
            start = time.monotonic()
            self.limit([])   # a frozen task could not leave the GPU
            self.hold()
            while self.on_gpu():
                if time.monotonic() - start > self.RELEASE:
                    state.log("Science: still on the GPU, starting the job anyway", "yellow")
                    break
                time.sleep(0.25)
            if not self.paused:
                state.log(f"Science paused for LLM work ({time.monotonic() - start:.1f}s)", "cyan")
            self.paused = True
        self.guard(go)

    def llm_busy(self):
        """A job is running, or Ollama has a model in GPU memory (also covers chats sent straight to Ollama)."""
        if state.running:
            return True
        try:
            with urllib.request.urlopen(f"{OLLAMA_BASE}/api/ps", timeout=5) as r:
                return any(m.get("size_vram") for m in json.loads(r.read()).get("models") or [])
        except (OSError, ValueError):
            return False   # Ollama is down, so nothing of it is on the GPU

    def look(self):
        if self.llm_busy():
            self.limit([])
            self.hold()
            if not self.paused:
                state.log("Science paused for LLM work", "cyan")
            self.paused = True
        elif self.paused:
            state.log(f"LLM idle: GPU goes back to science within {self.HOLD}s", "cyan")
            self.paused = False
        elif self.share < 100:
            self.limit(self.on_gpu())

    def loop(self):
        while True:
            self.guard(self.start_client)
            self.guard(self.look)
            time.sleep(self.LOOK)


KESSLER = "https://kesslerathome.org/"

# For our own client: work while the computer is in use, with one CPU core to feed the GPU, and save often because
# LLM jobs interrupt it. It stops on battery power. Written once, so the owner can change it.
CLIENT_PREFS = """<global_preferences>
<run_if_user_active>1</run_if_user_active>
<run_gpu_if_user_active>1</run_gpu_if_user_active>
<run_on_batteries>0</run_on_batteries>
<suspend_cpu_usage>0</suspend_cpu_usage>
<max_ncpus_pct>1</max_ncpus_pct>
<disk_interval>15</disk_interval>
<disk_max_used_gb>5</disk_max_used_gb>
<work_buf_min_days>0.01</work_buf_min_days>
<work_buf_additional_days>0.01</work_buf_additional_days>
</global_preferences>
"""


# Our own client must never outlive the agent: nothing would move it off the GPU for LLM work.
def die_with_agent():
    import ctypes, signal
    ctypes.CDLL(None).prctl(1, signal.SIGTERM)   # PR_SET_PDEATHSIG


def die_with_agent_windows(process):
    """Put the client in a job that Windows ends when the agent's handle to it closes, however the agent stops."""
    global _client_job
    import ctypes
    k = ctypes.WinDLL("kernel32")
    k.CreateJobObjectW.restype = ctypes.c_void_p
    k.CreateJobObjectW.argtypes = [ctypes.c_void_p, ctypes.c_wchar_p]
    k.SetInformationJobObject.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_void_p, ctypes.c_ulong]
    k.AssignProcessToJobObject.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
    info = (ctypes.c_ulonglong * 18)()   # JOBOBJECT_EXTENDED_LIMIT_INFORMATION, 144 bytes on 64-bit Windows
    info[2] = 0x2000                     # LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    _client_job = k.CreateJobObjectW(None, None)
    if not k.SetInformationJobObject(_client_job, 9, info, ctypes.sizeof(info)) or \
            not k.AssignProcessToJobObject(_client_job, int(process._handle)):
        state.log("Science: BOINC may keep running if this agent is closed by force", "yellow")


science = None   # set by --science


# ── API calls ─────────────────────────────────────────────────────────────────

def api(method, path, data=None, token=None, timeout=15):
    url = f"{API_BASE}{path}"
    payload = json.dumps(data).encode() if data else None
    # Cloudflare's browser-integrity check (error 1010) rejects urllib's default
    # "Python-urllib/x.y" user agent, so every agent would be locked out.
    headers = {"Content-Type": "application/json", "User-Agent": AGENT_UA}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    req = urllib.request.Request(url, data=payload, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return json.loads(r.read()), None
    except urllib.error.HTTPError as e:
        return None, f"HTTP {e.code}: {e.read().decode()}"
    except Exception as e:
        return None, str(e)


# ── State ─────────────────────────────────────────────────────────────────────

class AgentState:
    def __init__(self):
        self.lock = threading.Lock()
        self.status = "starting"
        self.gpu_model = None
        self.vram_gb = None
        self.vram_used_mb = None
        self.cpu_model = None
        self.ram_gb = None
        self.storage_gb = None
        self.models = []
        self.tokens_served = 0
        self.jobs_completed = 0
        self.jobs_failed = 0
        self.running = {}         # jobs being answered now and their model
        self.last_heartbeat = None
        self.log_lines = []
        self.node_id = None
        self.earnings_usd = 0.0
        self.allocation = {}      # what the operator chose to share (from heartbeat)
        self.hours_per_day = 24

    def log(self, msg, style="dim"):
        ts = datetime.now().strftime("%H:%M:%S")
        with self.lock:
            if HEADLESS:
                print(f"{ts} {msg}", flush=True)
            self.log_lines.append((ts, msg, style))
            if len(self.log_lines) > 20:
                self.log_lines.pop(0)

    def update(self, **kwargs):
        with self.lock:
            for k, v in kwargs.items():
                setattr(self, k, v)


state = AgentState()


# ── TUI ───────────────────────────────────────────────────────────────────────

def build_display():
    layout = Layout()
    layout.split_column(
        Layout(name="header", size=4),
        Layout(name="body"),
        Layout(name="log", size=10),
    )
    layout["body"].split_row(
        Layout(name="hardware"),
        Layout(name="network"),
        Layout(name="jobs"),
    )

    # Header
    title = Text()
    title.append("  𝔾ℍ𝟘𝕊𝕋_𝔹𝟘𝕐  ", style="bold cyan")
    title.append("EV-LLM NODE AGENT  ", style="dim cyan")
    status_color = {"running": "green", "starting": "yellow", "error": "red"}.get(state.status, "white")
    title.append(f"● {state.status.upper()}", style=f"bold {status_color}")
    layout["header"].update(Panel(title, box=box.HEAVY, border_style="cyan"))

    # Hardware panel
    hw = Table(show_header=False, box=None, padding=(0, 1))
    hw.add_column("k", style="dim cyan", no_wrap=True)
    hw.add_column("v", style="white")
    hw.add_row("GPU", state.gpu_model or "Not detected")
    if state.vram_gb:
        vram_str = f"{state.vram_gb} GB"
        if state.vram_used_mb:
            vram_str += f"  ({state.vram_used_mb} MB used)"
        hw.add_row("VRAM", vram_str)
    hw.add_row("CPU", (state.cpu_model or "Unknown")[:35])
    hw.add_row("RAM", f"{state.ram_gb} GB" if state.ram_gb else "Unknown")
    hw.add_row("Disk", f"{state.storage_gb} GB" if state.storage_gb else "Unknown")
    hw.add_row("Models", ", ".join(state.models) if state.models else "None loaded")
    layout["hardware"].update(Panel(hw, title="[cyan]Hardware[/cyan]", border_style="cyan"))

    # Network panel
    net = Table(show_header=False, box=None, padding=(0, 1))
    net.add_column("k", style="dim cyan", no_wrap=True)
    net.add_column("v", style="white")
    net.add_row("Node ID", (state.node_id or "Pending")[:20])
    hb = state.last_heartbeat
    net.add_row("Last ping", hb.strftime("%H:%M:%S") if hb else "Never")
    net.add_row("Tokens", f"{state.tokens_served:,}")
    net.add_row("Earned", f"${state.earnings_usd:.4f}")
    net.add_row("Ollama", "[green]online[/green]" if is_ollama_running() else "[red]offline[/red]")
    layout["network"].update(Panel(net, title="[cyan]Network[/cyan]", border_style="cyan"))

    # Jobs panel
    jobs = Table(show_header=False, box=None, padding=(0, 1))
    jobs.add_column("k", style="dim cyan", no_wrap=True)
    jobs.add_column("v", style="white")
    jobs.add_row("Completed", str(state.jobs_completed))
    jobs.add_row("Failed", str(state.jobs_failed))
    if state.running:
        jobs.add_row("Current", f"[yellow]{len(state.running)} of {CHATS}[/yellow]")
    else:
        jobs.add_row("Current", "[dim]idle[/dim]")
    layout["jobs"].update(Panel(jobs, title="[cyan]Jobs[/cyan]", border_style="cyan"))

    # Log panel
    log_table = Table(show_header=False, box=None, padding=(0, 0))
    log_table.add_column("ts", style="dim", width=8)
    log_table.add_column("msg")
    with state.lock:
        for ts, msg, style in state.log_lines[-8:]:
            log_table.add_row(ts, Text(msg, style=style))
    layout["log"].update(Panel(log_table, title="[cyan]Activity[/cyan]", border_style="cyan"))

    return layout


# ── Worker threads ────────────────────────────────────────────────────────────

def read_allocation_file():
    """The operator's chosen allocation, if the desktop manager (or the user) wrote one."""
    if not ALLOCATION_FILE:
        return None
    try:
        with open(ALLOCATION_FILE) as f:
            d = json.load(f)
        return d if isinstance(d, dict) else None
    except FileNotFoundError:
        return None
    except (OSError, ValueError) as e:
        state.log(f"Ignoring unreadable allocation file: {e}", "red")
        return None


def heartbeat_loop(token, gpu_model, cpu_model, vram_gb, ram_gb, storage_gb=None):
    while True:
        models = get_loaded_models()
        beat = {
            "ollamaUrl": OLLAMA_BASE,
            "models": models,
            "msgPubKey": MSG_PUB,
            "agentVersion": AGENT_VERSION,
            "gpuModel": gpu_model,
            "cpuModel": cpu_model,
            "vramGb": vram_gb,
            "ramGb": ram_gb,
            "storageGb": storage_gb,
            "chats": CHATS,
        }
        chosen = read_allocation_file()
        if chosen:
            if isinstance(chosen.get("allocation"), dict):
                beat["allocation"] = chosen["allocation"]
            if chosen.get("hoursPerDay"):
                beat["hoursPerDay"] = chosen["hoursPerDay"]
        data, err = api("POST", "/api/nodes/heartbeat", beat, token=token)
        if data and data.get("ok"):
            alloc = data.get("allocation") or {}
            if data.get("recommendedModels"):
                ensure_models(data["recommendedModels"])
            if alloc != state.allocation:
                shared = ", ".join(f"{k}={v}" for k, v in alloc.items() if v)
                state.log(f"Allocation: {shared or 'nothing shared'}", "cyan")
            state.update(
                last_heartbeat=datetime.now(),
                models=models,
                node_id=data.get("nodeId", state.node_id),
                status="running",
                allocation=alloc,
                hours_per_day=data.get("hoursPerDay", 24),
            )
        else:
            state.log(f"Heartbeat failed: {err}", "red")
        time.sleep(HEARTBEAT_INTERVAL)


def job_loop(token):
    ended = threading.Event()
    while True:
        try:
            with state.lock:
                n, model = len(state.running), next(iter(state.running.values()), "")   # they are all the same model
            if n >= CHATS:
                ended.wait()
                ended.clear()
                continue
            # While jobs run, the network is told their model and sends no other one.
            asked = time.monotonic()
            data, err = api("GET", "/api/nodes/jobs" + (f"?running={urllib.parse.quote(model)}" if model else f"?wait={POLL_WAIT}"),
                            token=token, timeout=POLL_WAIT + 15)
            if err:
                state.log(f"Poll error: {err}", "red")
            job = data.get("job") if data and not err else None
            if not job:
                if not err and not model and time.monotonic() - asked > POLL_WAIT / 2:
                    continue   # the request was kept open: ask again at once
                ended.wait(POLL_INTERVAL)
                ended.clear()
                continue
            with state.lock:
                state.running[job["id"]] = job.get("model", "")
            threading.Thread(target=run_job, args=(token, job, ended), daemon=True).start()
        except Exception as e:
            state.log(f"Worker error: {e}", "red")
            time.sleep(POLL_INTERVAL)


def run_job(token, job, ended):
    job_id, model = job["id"], job.get("model", "")
    state.log(f"Job {job_id[:8]}… model={model}", "cyan")
    try:
        messages, options, reply = read_job(job)
        if science:
            science.yield_gpu()
        meter = JobMeter()
        data = None
        try:
            data = run_inference(messages, model, options)
        finally:
            usage = meter.finish(model, data)
        result = (data.get("message") or {}).get("content", "")
        tokens = usage["outputTokens"]
        _, err = api("POST", f"/api/nodes/jobs/{job_id}", {**reply(result), "usage": usage}, token=token)
        if err:
            raise RuntimeError(f"answer not accepted: {err}")
        with state.lock:
            state.jobs_completed += 1
            state.tokens_served += tokens
            state.earnings_usd += tokens / 100_000
        state.log(f"Done {job_id[:8]}… {tokens} tokens in {usage['seconds']:.1f} s", "green")
    except Exception as e:
        api("POST", f"/api/nodes/jobs/{job_id}", {"failed": True}, token=token)
        with state.lock:
            state.jobs_failed += 1
        state.log(f"Job {job_id[:8]}… failed: {e}", "red")
    finally:
        with state.lock:
            state.running.pop(job_id, None)
        ended.set()


def send_live(sample, token):
    """Sends a reading, then returns the code in the answer at once on the same connection: that is how the network times our ping."""
    u = urllib.parse.urlsplit(API_BASE)
    if urllib.request.getproxies().get(u.scheme):
        return api("POST", "/api/nodes/live", sample, token=token)[1]
    conn = (http.client.HTTPSConnection if u.scheme == "https" else http.client.HTTPConnection)(u.netloc, timeout=15)
    headers = {"Content-Type": "application/json", "User-Agent": AGENT_UA, "Authorization": f"Bearer {token}"}
    try:
        def post(body):
            conn.request("POST", f"{u.path}/api/nodes/live", json.dumps(body), headers)
            r = conn.getresponse()
            text = r.read()
            if r.status != 200:
                raise RuntimeError(f"HTTP {r.status}: {text[:200].decode(errors='replace')}")
            return json.loads(text)
        code = post(sample).get("ping")
        if code:
            post({"pong": code})
        return None
    except Exception as e:
        return str(e)
    finally:
        conn.close()


def live_loop(token):
    """Sends what this computer uses now. The network shows it and keeps it in memory only."""
    said = False
    cpu_percent()
    while True:
        time.sleep(LIVE_INTERVAL)
        err = send_live(live_sample(), token)
        if err and not said:
            state.log(f"Live reading not sent: {err}", "yellow")
        said = bool(err)


def vram_monitor():
    while True:
        used = get_vram_used_mb()
        if used is not None:
            state.update(vram_used_mb=used)
        time.sleep(10)


# ── Main ──────────────────────────────────────────────────────────────────────

def main():
    global OLLAMA_BASE
    parser = argparse.ArgumentParser(description="GH0ST_B0Y Node Agent")
    parser.add_argument("--token", default=os.environ.get("GHOSTBOY_TOKEN"), help="Agent token from the /contribute page (or $GHOSTBOY_TOKEN)")
    parser.add_argument("--api", default=None, help="Oracle API base URL (default: $GHOSTBOY_API or the hosted oracle)")
    parser.add_argument("--ollama-url", default=OLLAMA_BASE)
    parser.add_argument("--headless", action="store_true", help="Plain log output, no full-screen display")
    parser.add_argument("--no-install", action="store_true", help="Never install Ollama automatically")
    parser.add_argument("--no-pull", action="store_true", help="Never download models; serve only what Ollama already has")
    parser.add_argument("--allocation-file", default=None, help="JSON file with the allocation to share (re-read every heartbeat)")
    parser.add_argument("--chats", type=int, default=int(os.environ.get("GHOSTBOY_CHATS") or 1),
                        help="Chats to answer at once, 1-8. An Ollama that was already running needs OLLAMA_NUM_PARALLEL set to the same number")
    parser.add_argument("--science", metavar="DIR", default=None, help="BOINC data folder: run its GPU science while no LLM work is waiting")
    parser.add_argument("--science-port", type=int, default=31416, help="Control port of that BOINC client")
    parser.add_argument("--science-client", metavar="EXE", default=None, help="Start this BOINC program as the agent's own client in the --science folder")
    parser.add_argument("--science-idle", type=int, default=180, help="Seconds without LLM work before science gets the GPU back")
    parser.add_argument("--science-share", type=int, default=100, help="Percent of the time science may use the GPU (Linux and Windows)")
    args = parser.parse_args()
    global HEADLESS, ALLOCATION_FILE
    HEADLESS = args.headless
    global NO_PULL
    NO_PULL = args.no_pull
    global CHATS
    CHATS = min(8, max(1, args.chats))
    ALLOCATION_FILE = args.allocation_file
    if not args.token:
        parser.error("--token is required (or set GHOSTBOY_TOKEN)")
    if args.api:
        global API_BASE
        API_BASE = args.api.rstrip("/")

    # Chats only ever run on this computer: the engine has to be on its own loopback address.
    where = urllib.parse.urlsplit(args.ollama_url)
    if where.scheme != "http" or where.hostname not in ("127.0.0.1", "localhost", "::1"):
        parser.error("--ollama-url must be on this computer (http://127.0.0.1:PORT)")
    OLLAMA_BASE = args.ollama_url.rstrip("/")

    if not HEADLESS:
        console.print(Panel(
            "[bold cyan]𝔾ℍ𝟘𝕊𝕋_𝔹𝟘𝕐 Node Agent[/bold cyan]\n[dim]Initializing hardware detection...[/dim]",
            border_style="cyan"
        ))

    # Detect hardware
    state.log("Detecting hardware...", "cyan")
    gpu_model, vram_gb = detect_gpu()
    cpu_model = detect_cpu()
    ram_gb = detect_ram_gb()
    storage_gb = detect_storage_gb()

    state.update(
        gpu_model=gpu_model,
        vram_gb=vram_gb,
        cpu_model=cpu_model,
        ram_gb=ram_gb,
        storage_gb=storage_gb,
    )

    state.log(f"CPU: {cpu_model}", "cyan")
    if gpu_model:
        state.log(f"GPU: {gpu_model} ({vram_gb} GB VRAM)", "cyan")
    else:
        state.log("No GPU detected — CPU-only inference", "yellow")
    state.log(f"RAM: {ram_gb} GB  Storage: {storage_gb} GB", "cyan")

    # Start Ollama
    state.log("Starting Ollama...", "cyan")
    if args.no_install and not is_ollama_running() and not shutil.which("ollama"):
        state.log("Ollama is not installed. Install it from https://ollama.com/download, then start sharing again.", "red")
        sys.exit(3)
    if not start_ollama():
        state.log("Ollama failed to start", "red")
        if args.no_install:
            sys.exit(3)

    # Pull default model if none loaded
    models = get_loaded_models()
    if not models and NO_PULL:
        state.log("Ollama has no models and --no-pull is set: nothing to serve until you pull one.", "red")
    elif not models:
        model = pick_default_model(vram_gb, ram_gb)
        state.log(f"Pulling {model}...", "yellow")
        pull_model(model)
        models = get_loaded_models()
    state.update(models=models)
    state.log(f"Models ready: {', '.join(models)}", "green")

    # Start background threads
    threading.Thread(target=heartbeat_loop, args=(args.token, gpu_model, cpu_model, vram_gb, ram_gb, storage_gb), daemon=True).start()
    threading.Thread(target=job_loop, args=(args.token,), daemon=True).start()
    threading.Thread(target=live_loop, args=(args.token,), daemon=True).start()
    threading.Thread(target=vram_monitor, daemon=True).start()
    if args.science:
        global science
        science = Science(args.science, args.science_port, max(0, args.science_idle),
                          min(100, max(10, args.science_share)) if sys.platform in LIMITERS else 100, args.science_client)
        threading.Thread(target=science.loop, daemon=True).start()
        atexit.register(science.stop_client)
        if args.science_client:   # as a service we are stopped with SIGTERM: leave through atexit
            signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
        key = os.environ.get("KESSLER_KEY")
        try:
            with open(os.path.join(science.folder, "kessler_key")) as f:
                key = f.read()
        except OSError:
            pass
        if key:
            threading.Thread(target=science.sign_in, args=(key.strip(),), daemon=True).start()
        state.log("Science runs on the GPU while no LLM work is waiting", "cyan")

    state.log("Connected to GH0ST_B0Y network", "green")
    state.update(status="running")

    if HEADLESS:
        try:
            while True:
                time.sleep(1)
        except KeyboardInterrupt:
            state.log("GH0ST_B0Y agent stopped.")
        return

    # Live TUI
    try:
        with Live(build_display(), refresh_per_second=2, screen=True) as live:
            while True:
                live.update(build_display())
                time.sleep(0.5)
    except KeyboardInterrupt:
        console.print("\n[cyan]GH0ST_B0Y agent stopped.[/cyan]")


if __name__ == "__main__":
    main()
