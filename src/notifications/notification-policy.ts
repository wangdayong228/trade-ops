export function retryDelayMs(
  failureCount: number,
  random: () => number
): number {
  if (!Number.isSafeInteger(failureCount) || failureCount < 1)
    throw new Error(
      `notification failure count: expected positive safe integer; actual ${failureCount}`
    );
  const base = [10000, 30000, 60000, 120000, 300000, 900000, 1800000][
    Math.min(failureCount - 1, 6)
  ]!;
  const jitter = random();
  if (!Number.isFinite(jitter) || jitter < 0 || jitter > 1)
    throw new Error(`notification jitter: expected [0,1]; actual ${jitter}`);
  return Math.ceil(base * (1 + jitter * 0.2));
}
