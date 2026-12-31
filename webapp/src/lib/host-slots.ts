/** How many chats each host answers at once, as it said in its last heartbeat. Memory only: 1 until it says so again. */
import { cleanInt, shared } from './guard';

export const MAX_SLOTS = 8;
const slots = () => shared('slots', () => new Map<string, number>());

export function saveSlots(nodeId: string, raw: unknown): void {
  slots().set(nodeId, Math.min(MAX_SLOTS, Math.max(1, cleanInt(raw, 64) ?? 1)));
}
export const slotsOf = (nodeId: string): number => slots().get(nodeId) ?? 1;
