type LandingTime = { medianSeconds: number; p90Seconds: number };

function wholeMinutes(seconds: number): string {
  const minutes = Math.max(1, Math.ceil(seconds / 60));
  if (minutes < 60) return `${minutes} min`;
  const rest = minutes % 60;
  return `${Math.floor(minutes / 60)} h${rest > 0 ? ` ${rest} min` : ""}`;
}

export function mergeQueueLandingTimeNote({ medianSeconds, p90Seconds }: LandingTime): string {
  const half = wholeMinutes(medianSeconds);
  const most = wholeMinutes(p90Seconds);
  return half === most ? `9 of 10 land within ${most}` : `Half land within ${half}, 9 of 10 within ${most}`;
}
