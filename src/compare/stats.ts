// Per-host request accounting. Durations come from Resource Timing (exposed
// cross-origin); bytes come from Content-Length, a CORS-safelisted header,
// because these hosts send no Timing-Allow-Origin so transferSize reads 0.

export interface HostStats {
  requests: number;
  bytes: number;
  durations: number[];
}

const hosts = new Map<string, HostStats>();

function stats(host: string): HostStats {
  let s = hosts.get(host);
  if (!s) hosts.set(host, (s = { requests: 0, bytes: 0, durations: [] }));
  return s;
}

export function hostStats(host: string): HostStats {
  return stats(host);
}

export function resetHost(host: string): void {
  hosts.set(host, { requests: 0, bytes: 0, durations: [] });
}

const realFetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const res = await realFetch(input, init);
  try {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const len = Number(res.headers.get('content-length') ?? 0);
    stats(url.host).bytes += len;
  } catch {
    /* non-URL input */
  }
  return res;
};

new PerformanceObserver((list) => {
  for (const e of list.getEntries() as PerformanceResourceTiming[]) {
    const s = stats(new URL(e.name).host);
    s.requests += 1;
    s.durations.push(e.duration);
  }
}).observe({ type: 'resource', buffered: false });

export function quantile(xs: number[], q: number): number {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))];
}

export function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 ** 2).toFixed(1)} MB`;
}
