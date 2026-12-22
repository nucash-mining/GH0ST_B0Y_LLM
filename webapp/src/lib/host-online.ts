import { recordHostOnline } from './genesis-ledger';
import { nodeAllocation } from './market';

const HEARTBEAT_TIMEOUT_MS = 5 * 60 * 1000;

/** Call with the node row as it was BEFORE this contact updated lastHeartbeat. */
export function noteHostContact(before: { id: string; name?: string | null; gpuModel?: string | null; cpuModel?: string | null;
  lastHeartbeat: Date | null; allocation: unknown; vramGb: number | null; ramGb: number | null; storageGb: number | null }): void {
  const wasOffline = !before.lastHeartbeat || before.lastHeartbeat.getTime() < Date.now() - HEARTBEAT_TIMEOUT_MS;
  if (wasOffline) recordHostOnline(before, nodeAllocation(before));
}
