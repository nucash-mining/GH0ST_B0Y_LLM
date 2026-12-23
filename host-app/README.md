# GH0ST_B0Y Host

Share this computer's GPU and CPU with the GH0ST_B0Y EV-LLM network and see what it earns.
One Go program for Windows and Linux with no dependencies. The dashboard is a local web page
opened as an app window (Edge, Chrome, Chromium or Brave in app mode, or the default browser).

How hosting, payouts and pricing work: https://llm.wattxchange.app/docs/hosting

## Use

1. Install [Ollama](https://ollama.com/download). It runs the models.
2. Get an agent token on https://llm.wattxchange.app/contribute (sign in with your payout wallet).
3. Start the app, paste the token, choose what to share, press **Start sharing**.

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

## What it does

- Sends a heartbeat about once a minute with the hardware you share and the models Ollama has.
- Polls for jobs, runs each on your local Ollama (never more CPU threads than you allowed) and returns the reply.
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
./build.sh            # → dist/: windows-amd64 .exe, linux-amd64 and linux-arm64 .tar.gz, SHA256SUMS.txt
```

Needs Go 1.22+. The Windows icon and version info need `x86_64-w64-mingw32-windres`
(Debian/Ubuntu: `binutils-mingw-w64-x86-64`); without it the .exe builds without an icon.
