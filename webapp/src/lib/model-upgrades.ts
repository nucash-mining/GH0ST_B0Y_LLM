/**
 * How the network moves up to bigger models as stronger hardware joins.
 *
 * Each model on the ladder is at one of these steps; only the last move needs the contract owner:
 *   needs-hosts      verifiable, but no online verified host serves it yet (hosts whose hardware fits
 *                    are told to download it), or nobody's hardware can run it yet
 *   needs-reference  hosts can run it, but no audit reference can hold it, so it can't be verified;
 *                    an operator adds a bigger reference machine (AUDIT_REFERENCE_OLLAMA)
 *   growing          verified hosts serve it: it is in chat, and "auto" moves to it once
 *                    AUTO_UPGRADE_MIN_IDLE verified hosts are free; it builds a track record
 *   eligible         PLAN_LIST_MIN_HOURS of verified host uptime in the last 7 days and a verified
 *                    host online now: ready for a $5 plan (the owner calls setModel)
 *   listed           it has a $5 plan
 */
import { prisma } from './prisma';
import { LADDER } from './model-ladder';
import { getNetworkModels } from './model-availability';
import { referenceModels, AUDIT_ENFORCE } from './model-audit';
import { planModels } from './plan-models';
import { modelEnergy } from './energy-pricing';

const MIN_HOURS = Number(process.env.PLAN_LIST_MIN_HOURS ?? 72);
const WEEK_MS = 7 * 24 * 3600_000;

export type UpgradeStatus = 'listed' | 'eligible' | 'growing' | 'needs-reference' | 'needs-hosts';
export type ModelUpgrade = {
  model: string; label: string; quality: number; vramGb: number; diskGb: number;
  status: UpgradeStatus;
  planId: number | null;          // listed: its plan id; eligible: the id setModel should use
  verifiable: boolean;
  hostsFit: number;               // online hosts whose shared hardware can run it
  hostsReady: number;             // …that have it loaded and passed its audit
  verifiedHours7d: number;        // verified host uptime with it, last 7 days
  outputPerMTok: number;
};

export async function modelUpgrades(): Promise<{ minHours: number; models: ModelUpgrade[] }> {
  const [net, refs, pm, uptime] = await Promise.all([
    getNetworkModels(),
    referenceModels(),
    planModels(),
    prisma.nodeModelUptime.groupBy({ by: ['model'], where: { hourStart: { gte: new Date(Date.now() - WEEK_MS) } }, _sum: { seconds: true } }),
  ]);
  const hours = new Map(uptime.map(u => [u.model, (u._sum.seconds ?? 0) / 3600]));
  const listedId = new Map(pm.active.map(id => [pm.byId[id], id]));
  let nextId = pm.nextId;
  const models = LADDER.map(m => {
    const a = net.models.find(x => x.id === m.id);
    const verifiable = !AUDIT_ENFORCE || refs.has(m.id);
    const hostsFit = a?.nodesFit ?? 0, hostsReady = a?.nodesReady ?? 0;
    const verifiedHours7d = Math.round((hours.get(m.id) ?? 0) * 10) / 10;
    let status: UpgradeStatus;
    if (listedId.has(m.id)) status = 'listed';
    else if (!verifiable) status = hostsFit > 0 ? 'needs-reference' : 'needs-hosts';
    else if (hostsReady > 0 && verifiedHours7d >= MIN_HOURS) status = 'eligible';
    else if (hostsReady > 0 || verifiedHours7d > 0) status = 'growing';
    else status = 'needs-hosts';
    return {
      model: m.id, label: m.label, quality: m.quality, vramGb: m.vramGb, diskGb: m.diskGb, status,
      planId: status === 'listed' ? listedId.get(m.id)! : status === 'eligible' ? nextId++ : null,
      verifiable, hostsFit, hostsReady, verifiedHours7d, outputPerMTok: modelEnergy(m.id).outputPerMTok,
    };
  });
  return { minHours: MIN_HOURS, models };
}
