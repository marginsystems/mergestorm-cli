const REASONS = {
  available: "A browser slot is available.",
  no_hosts: "No shared NVIDIA preview hosts are connected.",
  unknown: "Current browser availability is unknown.",
  full: "All connected browser slots are occupied.",
  machine_wait: "Waiting for an NVIDIA machine.",
  machine_starting: "An NVIDIA machine is starting.",
  provider_capacity: "AWS reported insufficient NVIDIA machine capacity.",
  provider_quota: "AWS reported an NVIDIA quota limit.",
  fleet_busy: "The NVIDIA machines are busy.",
  account_limit: "An account limit is blocking NVIDIA access.",
  queue_full: "The account's machine queue is full.",
  turn: "Waiting for earlier browser requests.",
};

export type BrowserQueueStatus = {
  position: number | null;
  waiting: number;
  connected_hosts: number;
  starting_hosts: number;
  capacity: number;
  available: number | null;
  max_capacity: number;
  reason: keyof typeof REASONS;
};

export type BrowserProgress = (message: string, queue?: BrowserQueueStatus) => void;

export type BrowserTurn = { queue: BrowserQueueStatus; revision: string };

export function readBrowserQueue(value: unknown): BrowserQueueStatus {
  const invalid = () => new Error("Invalid NVIDIA browser queue response");
  if (!value || typeof value !== "object") throw invalid();
  const { position, waiting, connected_hosts, starting_hosts, capacity, available, max_capacity, reason } = value as BrowserQueueStatus;
  const count = (n: number) => Number.isSafeInteger(n) && n >= 0;
  if (![waiting, connected_hosts, starting_hosts, capacity, max_capacity].every(count) || capacity > max_capacity ||
      (position !== null && (!count(position) || position < 1 || position > waiting)) ||
      (available !== null && (!count(available) || available > capacity)) || typeof reason !== "string") throw invalid();
  return {
    position, waiting, connected_hosts, starting_hosts, capacity, available, max_capacity,
    reason: Object.hasOwn(REASONS, reason) ? reason : "unknown",
  };
}

export function describeBrowserQueue(queue: BrowserQueueStatus): string {
  const { position, waiting, capacity, available, connected_hosts, starting_hosts } = queue;
  const order = position === null ? `${waiting} waiting` : `Position ${position} of ${waiting}`;
  const slots = available === null ? `${capacity} slots, availability unknown` : `${available} of ${capacity} slots free`;
  const hosts = connected_hosts === 1 ? "host" : "hosts";
  return `${order}. ${REASONS[queue.reason]} ${slots}. ${connected_hosts} NVIDIA ${hosts} connected, ${starting_hosts} starting.`;
}
