export const END_REASONS: ReadonlyMap<string | null, string> = new Map([
  ["gpu_daily_limit", "today's GPU time is used up"],
  ["gpu_usage_unavailable", "GPU usage could not be read for a while"],
  ["max_age", "it reached the longest time a machine may run (3 hours with an NVIDIA GPU, 8 hours without)"],
  ["nvidia_off", "NVIDIA machines were turned off"],
  ["suspended", "Mergestorm Cloud is suspended on this account. Write to contact@mergestorm.ai"],
  ["unmetered_revoked", "this account has no access to NVIDIA machines any more"],
]);
