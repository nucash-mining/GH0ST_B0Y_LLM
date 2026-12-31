// GH0ST_B0Y Host dashboard. Talks only to this app's own server on 127.0.0.1.
(() => {
  const key = new URLSearchParams(location.hash.slice(1)).get('k') || sessionStorage.getItem('k') || '';
  if (key) sessionStorage.setItem('k', key);
  history.replaceState(null, '', location.pathname);   // keep the key out of the address bar
  const $ = (id) => document.getElementById(id);
  const el = (tag, attrs = {}, ...kids) => {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'class') e.className = v; else if (k === 'text') e.textContent = v; else if (k.startsWith('on')) e.addEventListener(k.slice(2), v); else e.setAttribute(k, v);
    }
    for (const kid of kids) if (kid != null) e.append(kid);
    return e;
  };
  async function api(path, body) {
    const r = await fetch(path, {
      method: body ? 'POST' : 'GET',
      headers: { 'X-Gh0st-Key': key, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!r.ok) throw new Error((await r.text()) || `HTTP ${r.status}`);
    return r.json();
  }
  const fmtGb = (b) => b ? `${(b / 1e9).toFixed(1)} GB` : '';
  const fmtTime = (t) => { const d = new Date(t); return isNaN(d) || d.getFullYear() < 2000 ? '' : d.toLocaleString(); };
  const fmtAmt = (raw, dec) => {
    const n = BigInt(raw || '0'); const s = n.toString().padStart(dec + 1, '0');
    const whole = s.slice(0, s.length - dec);
    let frac = s.slice(s.length - dec).replace(/0+$/, '');
    frac = frac.slice(0, Math.max(6, frac.match(/^0*/)[0].length + 4));   // keep 4 significant digits of tiny amounts
    return frac ? `${whole}.${frac}` : whole;
  };
  const tbody = (id) => { const tb = $(id).querySelector('tbody'); tb.replaceChildren(); return tb; };
  const tr = (...cells) => el('tr', {}, ...cells.map(c => c instanceof Node ? el('td', {}, c) : el('td', { text: c == null ? '' : String(c) })));
  const kv = (dl, pairs) => { dl.replaceChildren(); for (const [k, v] of pairs) { dl.append(el('dt', { text: k }), v instanceof Node ? el('dd', {}, v) : el('dd', { text: v == null || v === '' ? '-' : String(v) })); } };

  let S = null, allocDirty = false, prefsDirty = false;

  document.addEventListener('click', (e) => {
    const a = e.target.closest('[data-open]');
    if (a) { e.preventDefault(); api('/api/open', { url: a.dataset.open }).catch(() => {}); }
  });
  for (const b of document.querySelectorAll('#tabs button')) {
    b.addEventListener('click', () => {
      for (const x of document.querySelectorAll('#tabs button')) x.classList.toggle('on', x === b);
      for (const p of document.querySelectorAll('[data-panel]')) p.hidden = p.dataset.panel !== b.dataset.tab;
      try { localStorage.setItem('tab', b.dataset.tab); } catch {}
    });
  }
  try { const t = localStorage.getItem('tab'); if (t) document.querySelector(`#tabs [data-tab="${t}"]`)?.click(); } catch {}

  function banner(msg, info) { const b = $('banner'); b.hidden = !msg; b.textContent = msg || ''; b.className = info ? 'banner info' : 'banner'; }

  $('toggle').onclick = async () => {
    const on = !S?.sharing;
    $('toggle').disabled = true;
    try { const r = await api('/api/sharing', { on }); if (!r.ok) banner(r.error); } catch (e) { banner(e.message); }
    setTimeout(() => { $('toggle').disabled = false; refresh(); }, 600);
  };
  const saveToken = async (inp) => {
    const v = $(inp).value.trim(); if (!v) return;
    try { await api('/api/config', { token: v }); $(inp).value = ''; banner('Token saved. Press Start sharing.', true); refresh(); } catch (e) { banner(e.message); }
  };
  $('tokenSave').onclick = () => saveToken('tokenIn');
  $('tokenSave2').onclick = () => saveToken('tokenIn2');
  $('apiSave').onclick = async () => { try { await api('/api/config', { api: $('apiIn').value.trim() }); banner('Saved.', true); } catch (e) { banner(e.message); } };
  $('autostart').onchange = async (e) => { try { const r = await api('/api/autostart', { on: e.target.checked }); if (!r.ok) banner(r.error); } catch (err) { banner(err.message); } };
  $('quit').onclick = async () => { await api('/api/quit', {}).catch(() => {}); document.body.replaceChildren(el('main', {}, el('div', { class: 'card' }, el('h2', { text: 'GH0ST_B0Y Host has quit.' }), el('p', { class: 'mut', text: 'Sharing stopped. You can close this window.' })))); };
  $('claimOpen').onclick = () => {
    const w = S?.me?.node?.walletAddress;
    api('/api/open', { url: `https://llm.wattxchange.app/host-payouts${w ? `?wallet=${w}` : ''}` }).catch(() => {});
  };

  const COMPONENTS = [
    ['vram', 'GPU memory', 'GB', 'The most GPU memory a model or science may hold. 0 means the GPU is not used.'],
    ['gpuShare', 'GPU speed', '%', 'The share of the time shared work may use the GPU. Lower keeps it cooler and slower.'],
    ['cpu', 'CPU threads', 'threads', 'Shared work can only run on this many.'],
    ['ram', 'RAM', 'GB', 'A program that needs more is stopped.'],
    ['storage', 'Storage', 'GB', 'Models, chains and science data. Downloads that don\'t fit are refused.'],
    ['bandwidth', 'Upload speed', 'Mbps', 'The fastest this app sends to others. 0 counts as 1 Mbps.'],
  ];
  function maxFor(id, hw) {
    return { gpuShare: 100, vram: hw.vramGb || 0, cpu: hw.threads || 16, ram: hw.ramGb || 64, storage: Math.max(10, (hw.diskFreeGb || 0) + Math.floor((S.used?.storage || 0) / 1e9)), bandwidth: 1000 }[id];
  }
  const LOW = { cpu: 1, ram: 2, gpuShare: 10 };
  function usedText(id) {
    const u = S.used || {}, gib = (b) => (b / 2 ** 30).toFixed(1);
    return { vram: ` Using ${gib(u.vram || 0)} GB now.`, ram: ` Using ${gib(u.ram || 0)} GB now.`, storage: ` Using ${((u.storage || 0) / 1e9).toFixed(1)} GB now.` }[id] || '';
  }
  function renderAlloc(a) {
    const box = $('alloc'); box.replaceChildren();
    for (const [id, label, unit, desc] of COMPONENTS) {
      const max = maxFor(id, S.hardware);
      const val = Math.min(a[id] ?? 0, max);
      const out = el('span', { class: 'v', text: `${val} ${unit}` });
      const r = el('input', { type: 'range', min: String(LOW[id] || 0), max: String(max), 'aria-label': label, step: '1', value: String(val), id: `al-${id}` });
      r.addEventListener('input', () => { out.textContent = `${r.value} ${unit}`; allocDirty = true; });
      box.append(el('div', { class: 'a' }, el('span', { text: label }), r, out, el('span', { class: 'd', text: desc + usedText(id) })));
    }
  }
  $('allocSave').onclick = async () => {
    const { gpuShare, ...allocation } = Object.fromEntries(COMPONENTS.map(([id]) => [id, Number($(`al-${id}`).value)]));
    try {
      await api('/api/config', { allocation, gpuShare, hoursPerDay: Number($('hours').value), kwhPrice: Number($('kwh').value), autoPull: $('autoPull').checked });
      allocDirty = prefsDirty = false; $('allocMsg').textContent = 'Saved. The new limits are being applied.'; refresh();
    } catch (e) { $('allocMsg').textContent = e.message; }
  };
  $('allocSuggest').onclick = () => { renderAlloc({ ...S.suggested, gpuShare: S.config.gpuShare }); allocDirty = true; };
  $('hwShare').onclick = async () => {
    try {
      await api('/api/config', { allocation: S.suggested, ackHardware: true });
      allocDirty = false; banner('Shared. The network will recommend models for the new hardware at the next heartbeat.', true); refresh();
    } catch (e) { banner(e.message); }
  };
  $('hwLater').onclick = async () => { await api('/api/config', { ackHardware: true }).catch(() => {}); refresh(); };
  for (const id of ['hours', 'kwh', 'autoPull']) $(id).addEventListener('input', () => { prefsDirty = true; });

  let signing = false;
  const post = async (path, body) => { try { const r = await api(path, body); banner(r.ok ? '' : r.error); return r.ok; } catch (e) { banner(e.message); } finally { refresh(); } };
  $('nodeOn').onchange = $('nodeOpen').onchange = () => post('/api/node', { on: $('nodeOn').checked, open: $('nodeOpen').checked });
  $('sciOn').onchange = (e) => post('/api/science', { on: e.target.checked });
  $('sciSave').onclick = async () => {
    const k = $('sciKey').value.trim(); if (!k) return;
    signing = true; $('sciSave').disabled = true; banner('Signing in to Kessler@Home. This can take a minute and a half.', true);
    if (await post('/api/science', { on: true, key: k })) { $('sciKey').value = ''; banner('Signed in to Kessler@Home.', true); }
    signing = false; refresh();
  };

  function render() {
    const s = S, me = s.me || null, hw = s.hardware;
    $('ver').textContent = `v${s.version}`;
    const pill = $('pill');
    const label = { sharing: s.chats ? `Answering ${s.chats} of ${s.slots} chats` : 'Sharing', starting: 'Starting', error: 'Problem', stopped: 'Stopped' }[s.status] || s.status;
    pill.textContent = label; pill.className = `pill ${s.status}`;
    $('toggle').textContent = s.sharing ? 'Stop sharing' : 'Start sharing';
    $('toggle').className = s.sharing ? '' : 'primary';
    $('setup').hidden = s.config.hasToken;
    if (s.error) banner(s.error); else if ($('banner').className === 'banner') banner('');

    kv($('hw'), [
      ['GPU', hw.gpu ? `${hw.gpu}${hw.vramGb ? ` (${hw.vramGb} GB)` : ''}` : 'None found (CPU only)'],
      ['CPU', `${hw.cpu} (${hw.threads} threads)`],
      ['RAM', `${hw.ramGb} GB`],
      ['Free disk', `${hw.diskFreeGb} GB`],
      ['Power meter', hw.powerMeter ? `GPU ${s.gpuWattsNow != null ? s.gpuWattsNow.toFixed(0) + ' W now' : 'readable'}` : 'Not available (NVIDIA only)'],
      ['System', `${hw.os} ${hw.arch}`],
    ]);

    const o = s.ollama, ob = $('ollama'); ob.replaceChildren();
    if (o.running) {
      ob.append(el('p', { class: 'ok', text: `Running${o.version ? ` (version ${o.version})` : ''}` }), el('p', { class: 'mut', text: `${(o.models || []).length} model(s) installed` }));
    } else if (o.installed) {
      ob.append(el('p', { class: 'warn', text: 'Ready. It starts when you share.' }), el('button', { text: 'Start now', onclick: async () => { const r = await api('/api/ollama/start', {}).catch(e => ({ error: e.message })); if (r.error) banner(r.error); refresh(); } }));
    } else {
      const isWin = hw.os === 'windows';
      ob.append(
        el('p', { class: 'bad', text: 'Ollama is not installed. This app needs it to run the models.' }),
        isWin
          ? el('button', { class: 'primary', text: 'Get Ollama for Windows', 'data-open': 'https://ollama.com/download/windows' })
          : el('p', {}, 'Install it with the official script, then press Refresh: ', el('code', { text: 'curl -fsSL https://ollama.com/install.sh | sh' })),
        el('div', { class: 'row' }, el('button', { text: 'Refresh', onclick: async () => { await api('/api/refresh', {}).catch(() => {}); refresh(); } })),
      );
    }

    const node = me?.node;
    kv($('net'), [
      ['Node', node ? `${node.name || ''} (${(node.id || '').slice(0, 8)})` : (s.nodeId ? s.nodeId.slice(0, 8) : 'Not connected')],
      ['Approved', node ? (node.approved ? 'Yes' : 'Waiting for approval') : '-'],
      ['Payout wallet', node?.walletAddress || (node ? 'None set: add one on the Contribute page' : '-')],
      ['Last heartbeat', fmtTime(s.lastBeat) || '-'],
      ['Verified models', node?.verified?.length ? node.verified.map(v => `${v.model} ${v.status}`).join(', ') : '-'],
      ...(s.meError ? [['Oracle', s.meError]] : []),
    ]);

    const tb = tbody('models');
    const installed = new Set((o.models || []).map(m => m.name.replace(/:latest$/, '')));
    const names = [...new Set([...(o.models || []).map(m => m.name), ...(s.recommended || [])])];
    for (const name of names) {
      const m = (o.models || []).find(x => x.name === name);
      const p = s.pulls[name];
      const rec = (s.recommended || []).includes(name.replace(/:latest$/, ''));
      let status = m ? 'Installed' : 'Not installed', action = null;
      if (p?.active) {
        status = p.total ? `${p.status} ${Math.floor((p.done / p.total) * 100)}%` : p.status;
        action = el('div', { class: 'bar' }, el('i', { style: `width:${p.total ? (p.done / p.total) * 100 : 3}%` }));
      } else if (!m && !installed.has(name)) {
        action = el('button', { text: 'Download', onclick: async () => { await api('/api/models/pull', { model: name }).catch(e => banner(e.message)); refresh(); } });
        if (!o.running) action.disabled = true;
      }
      if (p?.error) status = `Download failed: ${p.error}`;
      tb.append(tr(name + (rec ? ' (recommended)' : ''), m ? fmtGb(m.size) : '', status, action));
    }
    if (!names.length) tb.append(tr('No models yet. Start sharing once and the network recommends models for your hardware.', '', '', ''));
    const up = s.upgrades || [];
    $('upgrades').hidden = !up.length;
    $('upgrades').replaceChildren(
      `What you share could also run ${up.join(', ')}. The network asks hosts to download these once it can verify them, so there is nothing to do yet. `,
      el('a', { href: '#', 'data-open': 'https://llm.wattxchange.app/docs/hosting#bigger', text: 'How the network moves up' }));
    $('hwgrew').hidden = !s.hardwareGrew;
    if (s.hardwareGrew) $('hwgrewText').textContent = `Since you last chose what to share: ${s.hardwareGrew}.`;

    $('softRam').hidden = !s.used || !s.used.ram || s.used.hardRam;
    if (!allocDirty && !document.activeElement?.id?.startsWith('al-')) renderAlloc({ ...(s.config.allocation || s.suggested), gpuShare: s.config.gpuShare });

    const nd = s.node, info = nd.info;
    $('nodeOn').checked = nd.on; $('nodeOn').disabled = !nd.installed; $('nodeOpen').checked = nd.open; $('nodeOpen').disabled = !nd.on;
    $('nodeOpenHint').textContent = nd.open ? `Others connect on port ${nd.port}. To be reachable from the internet, your router must forward it to this computer.` : '';
    const peers = info?.peers || [], synced = peers.filter(p => !p.last_error && p.last_seen);
    $('nodeState').textContent = !nd.installed ? 'The chain node is missing: keep the node folder next to the app.' : !nd.on ? 'Off.' : !info ? 'Starting.' : !info.genesisOk ? 'These chains do not match the network.' : synced.length ? `Running, in step with ${synced.length === 1 ? 'one other node' : synced.length + ' other nodes'}.` : 'Running. Not connected to another node yet.';
    const ch = tbody('chains');
    for (const c of info?.chains || []) ch.append(tr({ cpu: 'CPU', gpu: 'GPU' }[c.name] || c.name[0].toUpperCase() + c.name.slice(1), c.blocks));

    const sc = s.science, ss = sc.state;
    $('sciOn').checked = sc.on; $('sciOn').disabled = !ss.installed; $('sciBoinc').hidden = ss.installed; $('sciSave').disabled = !ss.installed || signing;
    $('sciState').textContent = !sc.on ? 'Off.' : `${ss.status ? ss.status[0].toUpperCase() + ss.status.slice(1) : 'Starting'}.${ss.account ? ` Signed in as ${ss.account}, ${Math.round(ss.credit).toLocaleString()} credit.` : ''}`;
    if (!prefsDirty) { $('hours').value = s.config.hoursPerDay; $('kwh').value = s.config.kwhPrice; $('autoPull').checked = !!s.config.autoPull; }

    // earnings
    const coins = Object.fromEntries((me?.plans?.coins || []).map(c => [c.address.toLowerCase(), c]));
    const coinOf = (a) => coins[(a || '').toLowerCase()] || { symbol: (a || '').slice(0, 8), decimals: 18 };
    const et = tbody('estimates');
    for (const e of me?.plans?.estimates || []) {
      const c = coinOf(e.coin);
      et.append(tr(e.epoch, c.symbol, `${fmtAmt(e.amount, c.decimals)} ${c.symbol}`, e.plans, `${e.units.toLocaleString()} tokens, ${e.jobs} jobs`, e.hours, fmtTime(e.usageEnd)));
    }
    if (!me?.plans?.estimates?.length) et.append(tr(me ? 'Nothing yet: no plan subscriber you served this epoch.' : 'Connect to see estimates.', '', '', '', '', '', ''));
    const ct = tbody('claims');
    const st = { unposted: 'Tree built, root not posted yet', challenge: 'In the 2-day review window', claimable: 'Ready to claim', claimed: 'Paid', expired: 'Claim window closed' };
    for (const c of me?.plans?.claims || []) {
      const k = coinOf(c.coin);
      ct.append(tr(c.epoch, k.symbol, `${fmtAmt(c.amount, k.decimals)} ${k.symbol}`, st[c.status] || c.status,
        c.status === 'claimable' ? el('button', { class: 'primary', text: 'Claim', onclick: () => $('claimOpen').click() }) : ''));
    }
    if (!me?.plans?.claims?.length) ct.append(tr('No posted payouts for your wallet yet.', '', '', '', ''));
    $('wallet').textContent = node?.walletAddress ? `Pays to ${node.walletAddress}` : '';

    const pricing = me?.pricing;
    const ent = tbody('energy');
    const kwh = s.config.kwhPrice;
    const local = Object.fromEntries((s.energy || []).map(x => [x.model, x]));
    const models = [...new Set([...(pricing?.models || []).map(m => m.model), ...Object.keys(local)])];
    for (const model of models) {
      const p = (pricing?.models || []).find(m => m.model === model);
      const l = local[model];
      let costPerM = null, measured = false;
      if (l && l.measured > 0 && l.outputTokens > 0) { costPerM = (l.wallJ / l.outputTokens) * 1e6 / 3.6e6 * kwh; measured = true; }
      else if (p) costPerM = p.referenceOutputJ * 1e6 / 3.6e6 * kwh;
      let paidPerM = null;
      if (p) {
        const ratio = l && l.outputTokens > 0 ? l.promptTokens / l.outputTokens : 3;
        paidPerM = p.hostOutputPerMTok + ratio * p.inputPerMTok * (pricing.providerShare || 0.8);
      }
      const margin = costPerM && paidPerM ? `${Math.round((paidPerM / costPerM - 1) * 100)}%` : '';
      ent.append(tr(model, l ? l.jobs : 0, costPerM == null ? '' : `$${costPerM.toFixed(4)}${measured ? '' : ' (estimate)'}`, paidPerM == null ? '' : `$${paidPerM.toFixed(4)}`, margin));
    }
    if (!models.length) ent.append(tr('Serve a job to see your own numbers.', '', '', '', ''));

    kv($('served'), [
      ['Network count, last 24 h', me ? `${me.served.day.jobs} jobs, ${me.served.day.tokens.toLocaleString()} tokens` : '-'],
      ['Network count, last 30 days', me ? `${me.served.month.jobs} jobs, ${me.served.month.tokens.toLocaleString()} tokens` : '-'],
      ['This computer\'s log', `${(s.jobs || []).filter(j => j.ok).length} jobs in the last ${(s.jobs || []).length} records`],
    ]);
    const jt = tbody('jobs');
    for (const j of [...(s.jobs || [])].reverse().slice(0, 50)) {
      jt.append(tr(fmtTime(j.at), j.model, j.promptTokens, j.outputTokens, j.seconds.toFixed(1), j.wallJ ? `${(j.wallJ / 3600).toFixed(3)} Wh` : '', j.ok ? 'OK' : (j.error || 'failed')));
    }
    if (!(s.jobs || []).length) jt.append(tr('No jobs yet.', '', '', '', '', '', ''));
    const log = $('log'); const atBottom = log.scrollTop + log.clientHeight >= log.scrollHeight - 4;
    log.replaceChildren(...(s.logs || []).map(l => el('div', { class: l.kind, text: `${new Date(l.at).toLocaleTimeString()}  ${l.msg}` })));
    if (atBottom) log.scrollTop = log.scrollHeight;

    if (document.activeElement !== $('apiIn')) $('apiIn').value = s.config.api;
    $('autostart').checked = !!s.autostart;
    $('cfgDir').textContent = `Settings, job log and logs: ${s.config.configDir}`;
  }

  async function refresh() {
    try { S = await api('/api/state'); render(); } catch (e) {
      banner(key ? `Lost contact with the app: ${e.message}` : 'Open this dashboard from the GH0ST_B0Y Host app (it adds a key to the address).');
    }
  }
  refresh();
  setInterval(refresh, 2500);
})();
