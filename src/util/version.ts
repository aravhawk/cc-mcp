const STABLE = /^v?(\d+)\.(\d+)\.(\d+)$/;

/** A plain x.y.z; prereleases (1.2.3-rc.1) are not on the stable channel. */
export const isStable = (version: string): boolean => STABLE.test(version);

export function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map((n) => parseInt(n, 10) || 0);
  const pb = b.split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i += 1) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}
