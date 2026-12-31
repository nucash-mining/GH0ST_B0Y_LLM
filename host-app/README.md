# GH0ST_B0Y Host

Share this computer with the GH0ST_B0Y EV-LLM network and see what it earns. One app for Windows and
Linux that runs three things, all inside limits you choose:

- **LLM jobs**, on its own copy of the Ollama engine.
- **The 7 hardware chains**: your own node, which copies the chains from its peers and checks every block.
- **GooseCoin science** (Kessler@Home) on the GPU while no LLM job needs it.

The dashboard is a local web page opened as an app window (Edge, Chrome, Chromium or Brave in app mode,
or the default browser).

How hosting, payouts and pricing work: https://llm.wattxchange.app/docs/hosting

## Use

1. Extract the whole download and keep the `node` folder next to the app. On Linux, `./install.sh` adds it to the menu.
2. Install [Ollama](https://ollama.com/download). It runs the models.
3. Get an agent token on https://llm.wattxchange.app/contribute (sign in with your payout wallet).
4. Start the app, paste the token, choose what to share, press **Start sharing**.
5. Chains tab: turn on the chain node.
6. Science tab: install [BOINC](https://boinc.berkeley.edu/download.php), paste your Kessler@Home account key, and link
   the account in your GooseCoin wallet to earn GOOSE.

Servers: `gh0st-host --headless --token YOUR_TOKEN` (logs to the terminal and starts sharing).

| Flag | |
|---|---|
| `--token` | agent token (saved for next time) |
| `--api` | oracle URL (default `https://llm-api.wattxchange.app`) |
| `--port` | dashboard port on 127.0.0.1 (default 17870) |
| `--background` | start without opening the window (used at login) |
| `--headless` | no window, log to the terminal, share right away |

Settings, the job log (`jobs.jsonl`) and `host.log` are kept in `~/.config/gh0st-host` on Linux and
`%APPDATA%\gh0st-host` on Windows. The settings file holds your agent token and is readable only by you.

Models are kept in your own `~/.ollama/models` if you already have some, else in the app's data folder
(`~/.local/share/gh0st-host`, `%LOCALAPPDATA%\gh0st-host`), which also holds the chains and science data.
`modelsDir` in `config.json` changes it.

## Limits

They cover everything the app runs, together. New limits restart what is running.

| Limit | How it is held |
|---|---|
| GPU memory | the engine must leave the rest free; a model that still goes over is unloaded and runs on the CPU; science over the limit is paused |
| GPU speed | the programs using the GPU are paused for part of every 0.2 s |
| CPU threads | programs are bound to that many processors |
| RAM | Linux: a systemd slice with a kernel limit and no swap (without systemd the app checks every 2 s and stops the biggest program). Windows: a job object |
| Storage | downloads that don't fit are refused before they start; the chain node and science don't start without room |
| Upload speed | one limit for everything the app itself sends (jobs, chains). BOINC gets the same number as its own limit |

GPU memory can only be measured on NVIDIA cards for science; model sizes are measured on all.
When the app ends for any reason, everything it started ends too.

## What it does

- Sends a heartbeat about once a minute with the hardware you share and the models Ollama has.
- Polls for jobs, runs each on its own Ollama engine (an Ollama you run yourself is left alone) and returns the reply.
  The network counts tokens itself from the text; the app's own counts are for your information.
- On NVIDIA GPUs, samples `nvidia-smi` power every 250 ms and records the energy of each job
  (GPU + 25 W for the rest of the PC, ÷ 0.9 for the power supply), so it can show your electricity cost
  per million tokens next to what you are paid.
- Shows your node's served counts, running payout estimate per epoch, and posted payouts ready to claim.
- Optionally downloads the models the network recommends for your shared VRAM, through Ollama.
- Optionally starts at sign-in (XDG autostart on Linux, the per-user Run key on Windows).

It never downloads or runs installers. The dashboard listens on 127.0.0.1 only and every API call needs
a per-install key (passed to the app window in the URL fragment) plus a loopback Host header, so other
programs and web pages can't control it.

## Build

```sh
./fetch-node-deps.sh /tmp/deps          # Python runtime and libraries of the chain node, checked by checksum
NODE_DEPS=/tmp/deps ./build.sh          # → dist/: Windows .zip, Linux amd64 and arm64 .tar.gz, SHA256SUMS.txt
NODE_FROM=EARLIER_RELEASE ./build.sh OUT # the same, with the node of an earlier release if the chain code is unchanged
go test ./...                           # limits, crash cleanup, science giving way
python3 e2e_test.py APP_FOLDER CHAINS_COPY WORK_DIR   # the whole app on Linux
```

Needs Go 1.22+. The Windows icon and version info need `x86_64-w64-mingw32-windres`
(Debian/Ubuntu: `binutils-mingw-w64-x86-64`); without it the .exe builds without an icon.
