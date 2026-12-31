import Link from 'next/link';
import type { Metadata } from 'next';
import { LADDER } from '@/lib/model-ladder';
import { PROVIDER_SHARE } from '@/lib/billing';
import { ELECTRICITY_USD_PER_KWH, HOST_MARGIN, PSU_EFFICIENCY, REFERENCE, SYSTEM_W, modelEnergy } from '@/lib/energy-pricing';

export const metadata: Metadata = {
  title: 'Hosting and payouts | GH0ST_B0Y',
  description: 'Share your GPU with the GH0ST_B0Y EV-LLM network: the host app, how work is counted, how each subscription is split between the hosts that served it, and how prices are set from electricity cost.',
};

const DL = (process.env.NEXT_PUBLIC_DOWNLOADS_BASE || '/downloads').replace(/\/$/, '');
const usd = (x: number, d = 2) => `$${x.toFixed(d)}`;
const pct = (x: number) => `${Math.round(x * 100)}%`;
const share = pct(PROVIDER_SHARE);
const kwh = usd(ELECTRICITY_USD_PER_KWH);

// Worked example: one $5 qwen2.5:7b month served by two hosts.
const EX = (() => {
  const e = modelEnergy('qwen2.5:7b');
  const pool = 5 * PROVIDER_SHARE;
  const a = { out: 300_000, inp: 900_000 }, b = { out: 100_000, inp: 300_000 };
  const ua = a.out + a.inp * e.inputWeight, ub = b.out + b.inp * e.inputWeight;
  const cost = (x: { out: number; inp: number }) => (x.out * e.outputCostPerMTok + x.inp * e.inputCostPerMTok) / 1e6;
  const fullOut = (5 / e.outputPerMTok) * 1e6;          // allowance spent entirely on generated tokens
  return { e, pool, a, b, ua, ub, payA: pool * ua / (ua + ub), payB: pool * ub / (ua + ub), costA: cost(a), costB: cost(b), fullOut, fullCost: fullOut * e.outputCostPerMTok / 1e6 };
})();
const CROSS = {
  measuredJ: (REFERENCE.crossCheck.decodeGpuW + SYSTEM_W) / REFERENCE.crossCheck.decodeTps / PSU_EFFICIENCY,
  scaledJ: modelEnergy(REFERENCE.crossCheck.model).outputJ,
};
const idleWallW = (REFERENCE.idleLoadedGpuW + SYSTEM_W) / PSU_EFFICIENCY;

function H2({ id, children }: { id: string; children: React.ReactNode }) {
  return <h2 id={id} className="scroll-mt-24 font-mono text-lg font-bold text-ghost-cyan tracking-wide pt-4">{children}</h2>;
}
const P = ({ children }: { children: React.ReactNode }) => <p className="text-sm text-ghost-text/90 leading-relaxed">{children}</p>;
const Code = ({ children }: { children: React.ReactNode }) => <code className="font-mono text-[12px] bg-ghost-card border border-ghost-border rounded px-1.5 py-0.5 text-ghost-green">{children}</code>;

export default function HostingDocs() {
  return (
    <div className="max-w-4xl mx-auto px-4 py-16 space-y-6">
      <header className="space-y-3">
        <div className="font-mono text-xs text-ghost-muted tracking-widest">DOCS</div>
        <h1 className="text-3xl font-mono font-bold text-ghost-green tracking-wide">Hosting the EV-LLM and getting paid</h1>
        <P>
          GH0ST_B0Y runs on computers its users share. Hosts run open models with Ollama; the GH0ST_B0Y Host app connects
          that computer to the network, serves the jobs routed to it, and shows what it earns. This page explains how jobs
          reach you, how your work is counted, how every subscription is divided between the hosts that served it, and how
          prices are set so that hosting pays more than the electricity it uses.
        </P>
        <nav className="flex flex-wrap gap-x-4 gap-y-1 font-mono text-xs">
          {[['app', 'The app'], ['jobs', 'Jobs'], ['bigger', 'Bigger models'], ['counting', 'Counting work'], ['payouts', 'Plan payouts'], ['timeline', 'Timeline'],
            ['credits', 'Credit payouts'], ['pricing', 'Pricing'], ['fairness', 'Fairness'], ['trust', 'What you trust'], ['faq', 'FAQ']]
            .map(([id, label]) => <a key={id} href={`#${id}`} className="text-ghost-cyan hover:underline">{label}</a>)}
        </nav>
      </header>

      <H2 id="app">1. Get the GH0ST_B0Y Host app</H2>
      <div className="grid sm:grid-cols-3 gap-3">
        {[
          ['Windows 10/11 (64-bit, beta)', `${DL}/gh0st-host-windows-amd64.zip`, 'gh0st-host-windows-amd64.zip'],
          ['Linux (x86-64)', `${DL}/gh0st-host-linux-amd64.tar.gz`, 'gh0st-host-linux-amd64.tar.gz'],
          ['Linux (ARM64)', `${DL}/gh0st-host-linux-arm64.tar.gz`, 'gh0st-host-linux-arm64.tar.gz'],
        ].map(([label, href, file]) => (
          <a key={file} href={href} download className="block bg-ghost-card border border-ghost-border hover:border-ghost-green rounded-xl p-4 transition-colors">
            <div className="font-mono text-sm text-ghost-green">{label}</div>
            <div className="font-mono text-[11px] text-ghost-muted mt-1 break-all">{file}</div>
          </a>
        ))}
      </div>
      <p className="font-mono text-[11px] text-ghost-muted">
        Checksums: <a href={`${DL}/SHA256SUMS.txt`} className="text-ghost-cyan hover:underline">SHA256SUMS.txt</a>. Source code:{' '}
        <a href="https://github.com/nucash-mining/GH0ST_B0Y_LLM/tree/main/host-app" className="text-ghost-cyan hover:underline">host-app</a>{' '}
        (Go). The Windows version is a beta: it has had little testing on real PCs yet. It is not code-signed, so Windows asks you
        to confirm the first run.
      </p>
      <ol className="list-decimal pl-5 space-y-2 text-sm text-ghost-text/90">
        <li>Install <a href="https://ollama.com/download" className="text-ghost-cyan hover:underline">Ollama</a> (it runs the models). On Linux: <Code>curl -fsSL https://ollama.com/install.sh | sh</Code></li>
        <li>On the <Link href="/contribute" className="text-ghost-cyan hover:underline">Contribute page</Link>, sign in with the wallet that should receive payouts and copy your agent token.</li>
        <li>Extract the whole download, keep its folder together, and start the app. On Linux, run <Code>./install.sh</Code> to add it to your app menu. Paste the token, choose what to share, and press Start sharing.</li>
      </ol>
      <P>
        The app opens its dashboard in an app window and keeps running in the background when you close it. It detects your
        GPU, CPU, memory and disk, suggests what to share, downloads the models the network recommends for your hardware,
        and lists every job it served. On NVIDIA cards it reads the GPU&apos;s power draw during each job, so it can show
        your real electricity cost per million tokens next to what you are paid for them. It can start itself when you sign in.
      </P>
      <P>
        Servers without a screen: <Code>gh0st-host --headless --token YOUR_TOKEN</Code> runs it in the terminal and starts
        sharing straight away. The dashboard only listens on 127.0.0.1 and needs a key that only the app window gets, so other
        programs and web pages on your computer can&apos;t control it. The app never installs or runs anything it downloads:
        models come through Ollama, and app updates are your choice.
      </P>

      <H2 id="jobs">2. How jobs reach your computer</H2>
      <P>
        About once a minute the app sends a heartbeat with what you share (GPU memory, CPU threads, RAM, disk) and the models
        Ollama has. The network routes a request to a host that has its model, has room for it in the memory it shares, and
        has passed the model checks (the network sends known prompts to new hosts and spot-checks them later, so a host
        can&apos;t pretend to run a model it doesn&apos;t). Each user has a share of
        the network&apos;s answering time, set by how many hosts are online and how many people are using them, so nobody can fill
        your queue. The app picks up the job, runs it on Ollama with at most the
        CPU threads you allowed, and returns the reply.
      </P>

      <H2 id="bigger">3. How the network moves up to bigger models</H2>
      <P>
        The models on offer are not fixed: they grow with the hardware hosts share. Each model goes through the same steps,
        shown live on the <Link href="/stats" className="text-ghost-cyan hover:underline">stats page</Link>:
      </P>
      <ol className="list-decimal pl-5 space-y-2 text-sm text-ghost-text/90">
        <li><b>Hosts can run it.</b> A host that shares enough GPU memory and RAM to run a bigger model at a usable speed (8 tokens/s or more) is counted as able to run it. Upgrade your GPU or share more and the app offers to share the new capacity.</li>
        <li><b>The network can verify it.</b> Hosts are only paid for models the network can check (section 2). Checking a model needs a reference copy on a machine big enough to hold it, so the largest models open when the network adds a bigger reference machine. Until then, the app lists them as upgrades your hardware is ready for, and hosts are never asked to download a model that can&apos;t earn.</li>
        <li><b>It is served.</b> Once verifiable, hosts whose hardware fits are told to download it, each is checked, and verified hosts get its jobs. Anyone can pick it in chat, and &quot;auto&quot; switches to it once at least two verified hosts are free to run it. Subscribers on &quot;auto&quot; stay on the model their plan covers.</li>
        <li><b>It gets a $5 plan.</b> After verified hosts have kept it online for a sustained stretch (72 host-hours in a week), it is ready for a monthly plan, and the plan contract&apos;s owner lists it with one transaction. Like every plan, it costs $5 a month and includes $5 of usage at its list price, so a bigger model includes fewer tokens but pays hosts the same margin over their electricity.</li>
      </ol>
      <P>
        Bigger models cost more per token because they take more energy per token (section 8), and hosts running them are
        paid more per token in the same proportion.
      </P>

      <H2 id="counting">4. How your work is counted</H2>
      <P>
        Hosts never report their own token counts. The network counts tokens itself from the text of each prompt and reply
        (about 4 characters per token), so no host can inflate its numbers. A generated token costs far more energy than a
        prompt token: generating reads the whole model from memory for every token, while a prompt is processed in large
        batches. So work is counted in generated-token equivalents:
      </P>
      <div className="bg-ghost-card border border-ghost-border rounded-xl p-4 font-mono text-sm text-ghost-text">
        work = generated tokens + prompt tokens × input weight
      </div>
      <P>
        The input weight is a prompt token&apos;s energy divided by a generated token&apos;s, from the measurements in{' '}
        <a href="#pricing" className="text-ghost-cyan hover:underline">Pricing</a>. For qwen2.5:7b it is{' '}
        {EX.e.inputWeight.toFixed(4)}: about {Math.round(1 / EX.e.inputWeight)} prompt tokens cost as much to serve as one generated token.
      </P>

      <H2 id="payouts">5. How each $5 model plan is paid out</H2>
      <P>
        A model plan costs $5 a month for one model and is paid on Polygon in USDC, USDT, DAI, POL, ETH or wGHOST, or in native GHOST (which is paid into the same contract on the subscriber&apos;s behalf). The plan
        contract keeps {share} of every payment for hosts (the provider pool) and books each paid month to the 30-day epoch it
        covers. Hosts are paid in the same coin the subscriber paid with.
      </P>
      <P>Each plan-month is paid out on its own, to the hosts that served that subscriber:</P>
      <ol className="list-decimal pl-5 space-y-2 text-sm text-ghost-text/90">
        <li><b>Its share of the pool.</b> A plan-month&apos;s slice is the epoch&apos;s provider pool × (what that month paid ÷ all months booked to the epoch in that coin), so if prices or coin values move, everyone in the epoch is affected equally.</li>
        <li><b>Who served it.</b> The network takes every job it served for that subscriber, on that model, from the time they paid (or the start of the epoch) until 7 days after the epoch ends. The 7 days let a month&apos;s last usage count.</li>
        <li><b>Split by work.</b> Each host gets the slice × its work ÷ the total work on those jobs.</li>
        <li><b>Nobody used it?</b> If the subscriber made no requests, the slice is split by the work each host did for everyone with a plan for that model in the same window. Requests from a host&apos;s own operator don&apos;t count here. If no plan holder used the model at all, it goes to the hosts that kept it online, by hours.</li>
        <li><b>Nobody served or hosted it?</b> The slice is not assigned and rolls into the next epoch&apos;s pool for that coin. A node with no payout wallet set also doesn&apos;t receive its part; that rolls forward too.</li>
      </ol>
      <div className="bg-ghost-card border border-ghost-border rounded-xl p-5 space-y-2 text-sm text-ghost-text/90">
        <div className="font-mono text-xs text-ghost-muted tracking-widest">WORKED EXAMPLE</div>
        <p>
          Alice pays $5 in USDC for one month of qwen2.5:7b. Her slice of the pool is {usd(EX.pool)}. Two hosts served her:
        </p>
        <ul className="list-disc pl-5 space-y-1 font-mono text-xs">
          <li>Host A: {EX.a.out.toLocaleString()} generated + {EX.a.inp.toLocaleString()} prompt tokens = {Math.round(EX.ua).toLocaleString()} work, paid {usd(EX.payA)} (electricity used about {usd(EX.costA, 3)})</li>
          <li>Host B: {EX.b.out.toLocaleString()} generated + {EX.b.inp.toLocaleString()} prompt tokens = {Math.round(EX.ub).toLocaleString()} work, paid {usd(EX.payB)} (electricity used about {usd(EX.costB, 3)})</li>
        </ul>
        <p>
          Most subscribers use a small part of their allowance, so hosts usually earn many times their electricity cost. The
          plan is sized for the opposite case too: a subscriber who spends the whole allowance on qwen2.5:7b gets about{' '}
          {(EX.fullOut / 1e6).toFixed(1)} million generated tokens, which cost hosts about {usd(EX.fullCost)} of electricity,
          and they are paid {usd(EX.pool)}, {pct(EX.pool / EX.fullCost - 1)} more.
        </p>
      </div>

      <H2 id="timeline">6. When you are paid</H2>
      <ul className="list-disc pl-5 space-y-2 text-sm text-ghost-text/90">
        <li><b>During the epoch</b> the app shows a running estimate that grows as the subscribers you served keep using the network.</li>
        <li><b>7 days after the epoch ends</b> (when usage stops counting) the network builds the epoch&apos;s payout tree: a list of every host&apos;s amount, with a proof for each. The tree and the rule it was built by are published.</li>
        <li><b>The root of the tree is posted on Polygon</b>, at the latest 30 days after the epoch ends. If it isn&apos;t, anyone can roll that epoch&apos;s money into the next epoch, so it can&apos;t get stuck.</li>
        <li><b>2-day review window.</b> The guardian can veto a wrong root during these two days; after that it is final.</li>
        <li><b>Claim within 180 days.</b> Anyone can send a host&apos;s claim (so the network or a friend can pay the gas); the coin always goes to the host&apos;s wallet, once. Use the <Link href="/host-payouts" className="text-ghost-cyan hover:underline">payouts page</Link> or the Claim button in the app. Unclaimed money rolls forward after 180 days.</li>
      </ul>

      <H2 id="credits">7. Requests paid with credits</H2>
      <P>
        Requests paid with credits (pay-as-you-go or the monthly credit plans) pay hosts {share} of each request&apos;s list
        price. All of it goes to the host that served the request, when it finishes, so pay follows usage: a host that
        answers twice the work earns twice as much. This pay is credited to your node&apos;s balance on the network.
      </P>

      <H2 id="pricing">8. How prices are set</H2>
      <P>
        Prices are set from what it costs a host to serve each model, at an average electricity price of {kwh} per kWh. The
        energy was measured on an {REFERENCE.host} on {REFERENCE.measuredOn}, reading the GPU&apos;s power every 100 ms
        while it served {REFERENCE.model}: {REFERENCE.decodeTps} tokens/s generating at {REFERENCE.decodeGpuW} W, and{' '}
        {REFERENCE.prefillTps.toLocaleString()} tokens/s reading prompts at {REFERENCE.prefillGpuW} W. To that we add{' '}
        {SYSTEM_W} W for the rest of the computer and a {pct(PSU_EFFICIENCY)} efficient power supply. Generation speed is
        limited by memory bandwidth, so the cost per token scales with the model&apos;s size. A qwen2.5:7b run on the same
        laptop ({REFERENCE.crossCheck.decodeTps} tokens/s at {REFERENCE.crossCheck.decodeGpuW} W) used{' '}
        {CROSS.measuredJ.toFixed(1)} J per generated token against {CROSS.scaledJ.toFixed(1)} J from scaling, about{' '}
        {pct(CROSS.measuredJ / CROSS.scaledJ - 1)} more, with 7% of that model running on the CPU because another program
        was using GPU memory. Differences of that size are what the host margin is for.
      </P>
      <div className="bg-ghost-card border border-ghost-border rounded-xl p-4 font-mono text-xs text-ghost-text space-y-1">
        <div>host cost / token = (GPU watts + {SYSTEM_W} W) ÷ tokens per second ÷ {PSU_EFFICIENCY} × {kwh} per kWh</div>
        <div>list price = host cost × {(1 + HOST_MARGIN).toFixed(2)} (host margin) ÷ {PROVIDER_SHARE} (host share)</div>
      </div>
      <P>
        So a host is paid {pct(HOST_MARGIN)} more than its electricity cost even when every token is paid at list price,
        and the remaining {pct(1 - PROVIDER_SHARE)} of each payment funds the network (the oracle servers, model checks and
        payout transactions).
      </P>
      <div className="overflow-x-auto bg-ghost-card border border-ghost-border rounded-xl">
        <table className="w-full font-mono text-xs">
          <thead className="text-ghost-muted text-left">
            <tr className="border-b border-ghost-border">
              <th className="px-4 py-3 font-normal">Model</th>
              <th className="px-3 py-3 font-normal text-right">Energy / generated token</th>
              <th className="px-3 py-3 font-normal text-right">Host cost / MTok out</th>
              <th className="px-3 py-3 font-normal text-right">Host paid / MTok out</th>
              <th className="px-4 py-3 font-normal text-right">List in / out per MTok</th>
            </tr>
          </thead>
          <tbody>
            {LADDER.map(m => {
              const e = modelEnergy(m.id);
              return (
                <tr key={m.id} className="border-b border-ghost-border/50 last:border-0">
                  <td className="px-4 py-2 text-ghost-cyan">{m.id}</td>
                  <td className="px-3 py-2 text-right text-ghost-muted">{e.outputJ.toFixed(2)} J</td>
                  <td className="px-3 py-2 text-right text-ghost-muted">{usd(e.outputCostPerMTok, 4)}</td>
                  <td className="px-3 py-2 text-right text-ghost-green">{usd(e.outputPerMTok * PROVIDER_SHARE, 4)}</td>
                  <td className="px-4 py-2 text-right text-ghost-text">{usd(e.inputPerMTok, 4)} / {usd(e.outputPerMTok, 4)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <P>
        Your own cost may differ: faster cards use less energy per token, and electricity prices vary. The app measures
        your real numbers and shows them next to what you are paid. One cost these prices don&apos;t cover is a computer
        left on only for hosting. With a model loaded and no jobs, the reference laptop drew about{' '}
        {Math.round(idleWallW)} W from the wall (about {usd(idleWallW * 24 / 1000 * ELECTRICITY_USD_PER_KWH)} a day at{' '}
        {kwh}/kWh). Ollama unloads a model 5 minutes after its last job, and the GPU then drew {'<'}5 W. Hosting pays best on
        a computer that is on anyway; use Hours per day in the app if it is not.
      </P>

      <H2 id="fairness">9. Why it is fair, and hard to cheat</H2>
      <ul className="list-disc pl-5 space-y-2 text-sm text-ghost-text/90">
        <li><b>You are paid for the subscribers you served.</b> A plan is not pooled with plans other hosts served. Serve more of someone&apos;s requests and you get more of their plan.</li>
        <li><b>Work is weighted by energy,</b> so a host serving long replies is paid for the harder work, and one serving long prompts isn&apos;t overpaid.</li>
        <li><b>Token counts come from the network,</b> not from hosts, and a reply can&apos;t be charged for more tokens than a computer could write in the time it took.</li>
        <li><b>Claiming more hardware doesn&apos;t pay more.</b> Pay comes from requests served, not from the hardware numbers a computer reports.</li>
        <li><b>No big-model pay without a check.</b> A model the network can&apos;t verify can only serve if it is no bigger than the 7B class, so a host can&apos;t claim a large model while running a small one.</li>
        <li><b>Serving yourself doesn&apos;t pay.</b> A host that buys a plan and sends itself requests gets back at most {share} of what it paid, and less if anyone else served those requests.</li>
        <li><b>Uptime can&apos;t be faked.</b> Each heartbeat counts at most 150 seconds since the previous one. Pay for hours online only applies to plans for a model that no plan holder used, and only to hosts that passed the model checks.</li>
        <li><b>Payouts can&apos;t exceed the pool.</b> The contract refuses a payout tree larger than the epoch&apos;s provider pool and pays each host&apos;s claim once, to the host&apos;s own address.</li>
      </ul>

      <H2 id="trust">10. What you are trusting</H2>
      <P>
        The network&apos;s oracle routes jobs, counts tokens and builds the payout trees; the payment contract can&apos;t see
        who served what. The trees are published together with the plan-months they split and the rule above, so anyone can
        check them against the usage the network reports. A single reporter key posts tree roots on-chain, and a guardian
        can veto a root during its 2-day review window. Everything else is enforced by the contract: the {share} host share,
        the pool limit, one claim per host per epoch, and the deadlines that roll unpaid money forward instead of leaving it
        stuck. Model plan contract on Polygon:{' '}
        <a href="https://polygonscan.com/address/0x12c0f8203dffe46f56740a9a2cbff758b74a2db6" className="text-ghost-cyan hover:underline break-all">0x12c0f8203dffe46f56740a9a2cbff758b74a2db6</a>.
      </P>

      <H2 id="faq">11. Questions</H2>
      <dl className="space-y-4 text-sm">
        {[
          ['Do I need a GPU?', 'It helps a lot. Small models run on a CPU, but the network routes most traffic to GPU hosts because they are many times faster and use less energy per token. Any GPU that Ollama supports works (NVIDIA, AMD, Apple Silicon); power readings are NVIDIA-only for now.'],
          ['Which models should I run?', 'The app downloads what the network recommends for the GPU memory you share, and only offers models that fit. More models means more of the traffic can reach you.'],
          ['Does sharing slow my computer down?', 'Only while a job runs, and only within the limits you set. Jobs use at most the CPU threads you allow, and the model only occupies the GPU memory you shared.'],
          ['Can other people see what I run?', 'Hosts see the prompts they serve, which is why private users can choose own-node-only mode. Your dashboard is only reachable from your own computer.'],
          ['What do I need to receive payouts?', 'A payout wallet on your node (set on the Contribute page). Plan payouts arrive on Polygon, so to send a claim yourself you need a little POL for gas, or anyone else can send it for you.'],
          ['What if the network has no subscribers this month?', 'Then plan pools are empty and there is nothing to split. Requests paid with credits still pay as described in section 7.'],
        ].map(([q, a]) => (
          <div key={q}>
            <dt className="font-mono text-ghost-cyan">{q}</dt>
            <dd className="text-ghost-text/90 mt-1">{a}</dd>
          </div>
        ))}
      </dl>
      <p className="font-mono text-[11px] text-ghost-muted pt-4">
        Electricity price {kwh}/kWh, host margin {pct(HOST_MARGIN)}, host share {share}. Prices follow these settings.
      </p>
    </div>
  );
}
