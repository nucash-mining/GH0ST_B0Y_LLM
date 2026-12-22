import { recordHostOnline } from './genesis-ledger';
import { nodeAllocation } from './market';
import { prisma } from './prisma';
import { getNetworkPower } from './network-power';

const HEARTBEAT_TIMEOUT_MS = 5 * 60 * 1000;
const UNPOWERED_RECHECK_MS = 60 * 1000;

type ContactNode = {
  id: string; name?: string | null; gpuModel?: string | null; cpuModel?: string | null;
  lastHeartbeat: Date | null; allocation: unknown; vramGb: number | null; ramGb: number | null; storageGb: number | null;
};

// Last known power state of the host network (null = not checked since start).
let lastPowered: boolean | null = null;
let lastCheck = 0;
let checking: Promise<void> | null = null;

/**
 * Call with the node row as it was BEFORE this contact updated lastHeartbeat.
 * Hosts get host_online blocks only while the network can actually run the LLM:
 *   - a host coming online while the network is powered → its blocks
 *   - the network turning powered → blocks for every host online at that moment
 *     (the ones that joined while it was unpowered got none)
 */
export function noteHostContact(before: ContactNode): void {
  const wasOffline = !before.lastHeartbeat || before.lastHeartbeat.getTime() < Date.now() - HEARTBEAT_TIMEOUT_MS;
  const recheck = lastPowered !== true && Date.now() - lastCheck > UNPOWERED_RECHECK_MS;
  if (!wasOffline && !recheck) return;
  if (checking) return;   // one check at a time; the next contact picks up anything missed
  checking = check(before, wasOffline)
    .catch(err => console.error('[genesis] power check:', err))
    .finally(() => { checking = null; });
}

async function check(host: ContactNode, wasOffline: boolean): Promise<void> {
  lastCheck = Date.now();
  const power = await getNetworkPower(host.id);
  const turnedOn = power.powered && lastPowered === false;
  if (!power.powered) {
    if (lastPowered !== false) console.log('[genesis] host network cannot run the LLM yet — not recording host blocks');
    lastPowered = false;
    return;
  }
  lastPowered = true;

  if (turnedOn) {
    console.log(`[genesis] host network powered (${power.models.join(', ')}) — recording online hosts`);
    const cutoff = new Date(Date.now() - HEARTBEAT_TIMEOUT_MS);
    const online = await prisma.node.findMany({
      where: { approved: true, OR: [{ lastHeartbeat: { gte: cutoff } }, { id: host.id }] },
      select: { id: true, name: true, gpuModel: true, cpuModel: true, allocation: true, vramGb: true, ramGb: true, storageGb: true },
    });
    for (const n of online) recordHostOnline(n, nodeAllocation(n));
  } else if (wasOffline) {
    recordHostOnline(host, nodeAllocation(host));
  }
}
