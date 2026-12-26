import Link from 'next/link';
import { GlowCard } from '@/components/ui/GlowCard';
import { LADDER } from '@/lib/model-ladder';

export const metadata = {
  title: 'Run a node & mine | GH0ST_B0Y EV-LLM',
  description: 'Install the GH0ST_B0Y node agent, share your GPU, CPU, RAM, storage and bandwidth, and earn for every request your hardware serves.',
};

const SITE = 'https://llm.wattxchange.app';
const API = 'https://llm-api.wattxchange.app';

const APP_DL = (process.env.NEXT_PUBLIC_DOWNLOADS_BASE || '/downloads').replace(/\/$/, '');
const HOST_APP = [
  { label: 'Windows 10/11 (beta)', file: 'gh0st-host-windows-amd64.zip' },
  { label: 'Linux x86-64', file: 'gh0st-host-linux-amd64.tar.gz' },
  { label: 'Linux ARM64', file: 'gh0st-host-linux-arm64.tar.gz' },
];

const DOWNLOADS = [
  { name: 'install.sh', href: '/install.sh', what: 'Linux & macOS installer: Ollama, agent, private Python env, systemd service' },
  { name: 'install.ps1', href: '/install.ps1', what: 'Windows installer: agent + auto-start at login (Task Scheduler)' },
  { name: 'ghostboy-agent.py', href: '/ghostboy-agent.py', what: 'The node agent itself (Python 3.8+, one file)' },
  { name: 'Ollama', href: 'https://ollama.com/download', what: 'Runs the models. The Linux/macOS installer installs it for you' },
  { name: 'Python 3', href: 'https://www.python.org/downloads/', what: 'Needed by the agent. Windows: tick "Add Python to PATH"' },
  { name: 'NVIDIA driver', href: 'https://www.nvidia.com/Download/index.aspx', what: 'Optional, for GPU inference. Without it the agent serves on CPU' },
];

function Code({ children }: { children: string }) {
  return (
    <pre className="bg-black/60 border border-ghost-border rounded-lg p-4 overflow-x-auto font-mono text-xs text-ghost-green whitespace-pre">
      {children}
    </pre>
  );
}

function Step({ n, title, children }: { n: string; title: string; children: React.ReactNode }) {
  return (
    <GlowCard glow="cyan" className="p-6">
      <div className="flex items-baseline gap-3 mb-3">
        <span className="font-mono text-ghost-cyan text-sm">{n}</span>
        <h3 className="font-mono font-bold text-ghost-text">{title}</h3>
      </div>
      <div className="space-y-3 text-sm text-ghost-muted leading-relaxed">{children}</div>
    </GlowCard>
  );
}

export default function RunANodePage() {
  return (
    <div className="relative">
      <div className="fixed inset-0 bg-grid-pattern pointer-events-none" style={{ backgroundSize: '40px 40px' }} />

      <section className="relative max-w-4xl mx-auto px-4 pt-16 pb-10">
        <h1 className="font-mono text-3xl md:text-4xl font-bold text-ghost-text mb-4">
          Run a node <span className="text-ghost-green">&amp;</span> mine
        </h1>
        <p className="text-ghost-muted leading-relaxed max-w-2xl">
          Mining on GH0ST_B0Y means serving the LLM. Your machine runs models with Ollama, the node agent
          picks up chat requests from the network, and you earn for every request you answer and for every
          hour you keep hardware online. Each request and each hourly payout is also recorded on the matching
          hardware chain (GPU, CPU, memory, storage, network, input, output).
        </p>
        <p className="text-ghost-muted leading-relaxed max-w-2xl mt-3">
          No open ports and no public IP needed: the agent connects out to the network and pulls work.
        </p>
      </section>

      <section className="relative max-w-4xl mx-auto px-4 pb-10">
        <h2 className="font-mono text-lg font-bold text-ghost-cyan mb-2">Easiest: the GH0ST_B0Y Host app</h2>
        <p className="text-sm text-ghost-muted leading-relaxed mb-4 max-w-2xl">
          One program for Windows and Linux, no Python needed. Paste your agent token, choose what to share, and press
          Start sharing. The limits you set for GPU, CPU threads, RAM, storage and upload speed hold for everything it
          runs. It can also do GooseCoin science on the GPU while no LLM job needs it. You still need <a href="https://ollama.com/download" className="text-ghost-green underline">Ollama</a>.
        </p>
        <div className="grid gap-3 sm:grid-cols-3">
          {HOST_APP.map(d => (
            <a key={d.file} href={`${APP_DL}/${d.file}`} download className="block border border-ghost-green/40 rounded-lg p-4 hover:border-ghost-green transition-colors">
              <div className="font-mono text-sm text-ghost-green">{d.label}</div>
              <div className="text-[11px] text-ghost-muted mt-1 break-all font-mono">{d.file}</div>
            </a>
          ))}
        </div>
        <p className="text-xs text-ghost-muted mt-3">
          Extract the whole download first. The Windows version is new and has had little testing on real PCs yet, so
          start with low limits. One wallet can run several computers: add each one on Contribute, and give each its own token.
        </p>
        <p className="text-xs text-ghost-muted mt-3">
          <Link href="/docs/hosting" className="text-ghost-green underline">How hosting, payouts and pricing work</Link>
          {' '}· <a href={`${APP_DL}/SHA256SUMS.txt`} className="text-ghost-green underline">checksums</a>
          {' '}· Prefer a script or a server? Use the agent below.
        </p>
      </section>

      <section className="relative max-w-4xl mx-auto px-4 pb-10">
        <div className="border border-ghost-border rounded-lg p-4">
          <h2 className="font-mono text-lg font-bold text-ghost-cyan mb-2">Coming soon: mine GooseCoin and WATTx together</h2>
          <p className="text-sm text-ghost-muted leading-relaxed max-w-2xl">
            Your CPU will mine both coins with the same RandomX work. It starts at WATTx block 150,000, around January 22,
            2027. GooseCoin science on your GPU already works today.
          </p>
        </div>
      </section>

      <section className="relative max-w-4xl mx-auto px-4 pb-10">
        <h2 className="font-mono text-lg font-bold text-ghost-cyan mb-4">Downloads</h2>
        <div className="grid gap-3 sm:grid-cols-2">
          {DOWNLOADS.map(d => (
            <a key={d.name} href={d.href} className="block border border-ghost-border rounded-lg p-4 hover:border-ghost-green transition-colors">
              <div className="font-mono text-sm text-ghost-green">{d.name}</div>
              <div className="text-xs text-ghost-muted mt-1">{d.what}</div>
            </a>
          ))}
        </div>
      </section>

      <section className="relative max-w-4xl mx-auto px-4 pb-10 space-y-4">
        <h2 className="font-mono text-lg font-bold text-ghost-cyan mb-2">Install in four steps</h2>

        <Step n="01" title="Sign in and register your machine">
          <p>
            Open <Link href="/contribute" className="text-ghost-green underline">Contribute</Link>, connect your wallet,
            and register this machine as a node. Choose how much GPU memory, CPU threads, RAM, storage and upload
            bandwidth to share. You can change this any time.
          </p>
          <p>
            The page then shows your <span className="text-ghost-text">agent token</span>. It identifies your node and
            receives your earnings, so treat it like a password.
          </p>
        </Step>

        <Step n="02" title="Install the agent">
          <p className="text-ghost-text font-mono text-xs">Linux / macOS</p>
          <Code>{`curl -fsSL ${SITE}/install.sh | bash -s -- --token YOUR_TOKEN`}</Code>
          <p>
            This installs Ollama if it is missing, puts the agent in <code>~/.ghostboy</code> with its own Python
            environment, saves your token in a private file and (on Linux) creates a <code>ghostboy</code> service.
            On Ubuntu/Debian you may first need <code>sudo apt install python3-venv</code>.
          </p>
          <p className="text-ghost-text font-mono text-xs pt-2">Windows (PowerShell)</p>
          <Code>{`& ([scriptblock]::Create((irm ${SITE}/install.ps1))) -Token "YOUR_TOKEN"`}</Code>
          <p>Install <a href="https://ollama.com/download/windows" className="text-ghost-green underline">Ollama</a> and Python first. The agent then starts at every login.</p>
          <p>
            On Linux and Windows the installer also asks whether to do GooseCoin science (Kessler@Home) when your GPU is
            free. LLM work, yours or another user's, always goes first. You need a
            free <a href="https://kesslerathome.org/signup.php" className="text-ghost-green underline">Kessler@Home account</a>.
          </p>
          <p className="text-ghost-text font-mono text-xs pt-2">Manual (any OS)</p>
          <Code>{`curl -O ${SITE}/ghostboy-agent.py
python3 -m pip install rich
python3 ghostboy-agent.py --token YOUR_TOKEN --api ${API}`}</Code>
        </Step>

        <Step n="03" title="Start mining">
          <Code>{`# Linux: run it as a background service that restarts on its own
sudo systemctl enable --now ghostboy
journalctl -u ghostboy -f          # watch it work

# or run it in a terminal with a live display
bash ~/.ghostboy/start.sh`}</Code>
          <p>
            On first start the agent checks your hardware, picks the best models your share can run smoothly and
            downloads them through Ollama, then checks in every minute. Useful options:
          </p>
          <ul className="list-disc pl-5 space-y-1">
            <li><code>--headless</code>: plain log lines instead of the full-screen display</li>
            <li><code>--no-pull</code>: never download models; serve only what Ollama already has</li>
            <li><code>--no-install</code>: never install Ollama automatically</li>
            <li><code>--ollama-url http://127.0.0.1:11434</code>: use an Ollama running elsewhere</li>
          </ul>
        </Step>

        <Step n="04" title="Check it is earning">
          <p>
            Within a minute your node shows as online on <Link href="/contribute" className="text-ghost-green underline">Contribute</Link> and
            in the <Link href="/explorer" className="text-ghost-green underline">Explorer</Link>. Earnings appear on
            your <Link href="/dashboard" className="text-ghost-green underline">Dashboard</Link>.
          </p>
        </Step>
      </section>

      <section className="relative max-w-4xl mx-auto px-4 pb-10">
        <h2 className="font-mono text-lg font-bold text-ghost-cyan mb-2">How mining pays</h2>
        <div className="text-sm text-ghost-muted leading-relaxed space-y-3">
          <p>
            80% of what users pay goes to hosts. Half of that is paid straight to the node that served each request.
            The other half goes into an hourly pool, split between every node that kept hardware online that hour,
            by how much it shared and how scarce that hardware is on the network.
          </p>
          <p>
            To share the hourly pool, a node must have served at least one request in the last 24 hours. Failed
            requests lower your share. The hardware chains only grow while the network has a node that can actually
            run a model.
          </p>
          <p>
            $5 model plans are paid separately, on Polygon: 80% of each plan goes to the hosts that served that
            subscriber, split by the work each did, in the coin the subscriber paid with. Prices are set so hosts earn
            more than their electricity costs at $0.11/kWh. <Link href="/docs/hosting" className="text-ghost-green underline">Details</Link>.
          </p>
        </div>
      </section>

      <section className="relative max-w-4xl mx-auto px-4 pb-10">
        <h2 className="font-mono text-lg font-bold text-ghost-cyan mb-2">What your hardware can run</h2>
        <p className="text-sm text-ghost-muted mb-4">
          A model runs on your GPU if it fits in 90% of the VRAM you share. Smaller models (up to 8B) can also run on
          CPU with enough RAM and threads. The agent only serves models it can run at a usable speed.
        </p>
        <div className="overflow-x-auto">
          <table className="w-full font-mono text-xs">
            <thead>
              <tr className="text-ghost-muted text-left border-b border-ghost-border">
                <th className="py-2 pr-4">Model</th><th className="py-2 pr-4">GPU VRAM</th>
                <th className="py-2 pr-4">or CPU: RAM / threads</th><th className="py-2">Disk</th>
              </tr>
            </thead>
            <tbody>
              {LADDER.map(m => (
                <tr key={m.id} className="border-b border-ghost-border/40 text-ghost-text">
                  <td className="py-2 pr-4">{m.id}</td>
                  <td className="py-2 pr-4">{m.vramGb} GB</td>
                  <td className="py-2 pr-4">{m.paramsB <= 8 ? `${Math.ceil(m.ramGb * 1.25)} GB / ${m.minThreads}` : 'GPU only'}</td>
                  <td className="py-2">{m.diskGb} GB</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="text-xs text-ghost-muted mt-3">
          The network&apos;s default model is <span className="text-ghost-green">qwen2.5:7b</span> (about 6 GB of VRAM).
        </p>
      </section>

      <section className="relative max-w-4xl mx-auto px-4 pb-20">
        <h2 className="font-mono text-lg font-bold text-ghost-cyan mb-2">Troubleshooting</h2>
        <ul className="text-sm text-ghost-muted space-y-2 list-disc pl-5">
          <li><span className="text-ghost-text">Node shows offline:</span> check the agent is running (<code>systemctl status ghostboy</code>) and that Ollama answers: <code>curl http://127.0.0.1:11434/api/version</code>.</li>
          <li><span className="text-ghost-text">Using CPU instead of GPU:</span> install the NVIDIA driver, then run <code>ollama ps</code> while a request runs. It should say GPU.</li>
          <li><span className="text-ghost-text">&quot;externally-managed-environment&quot; from pip:</span> re-run the installer, which uses its own Python environment, after <code>sudo apt install python3-venv</code>.</li>
          <li><span className="text-ghost-text">No requests arriving:</span> the network routes each request to a free node that has the model loaded. Sharing more VRAM lets you serve bigger, busier models.</li>
          <li><span className="text-ghost-text">Lost your token:</span> sign in with the same wallet and open your <Link href="/dashboard" className="text-ghost-green underline">Dashboard</Link>, which shows it again.</li>
        </ul>
      </section>
    </div>
  );
}
