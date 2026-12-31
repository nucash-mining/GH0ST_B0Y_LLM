/** The 7 EV-LLM chains, in the order an archived message is split over them. */
export const ARCHIVE_CHAINS = ['cpu', 'gpu', 'memory', 'storage', 'network', 'input', 'output'] as const;
export type ArchiveChain = (typeof ARCHIVE_CHAINS)[number];
export const MAX_PART_B64 = 32_000;
