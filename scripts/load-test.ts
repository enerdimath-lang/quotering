/**
 * A small load test: keeps a number of requests in flight against one address for a while and
 * reports throughput and latency percentiles.
 *
 *   npx tsx scripts/load-test.ts <url> [--concurrency 20] [--seconds 20] [--cookie "name=value"]
 *
 * Run it against a test or staging deployment, never against production data.
 */
export {};

const args = process.argv.slice(2);
const url = args.find((arg) => /^https?:\/\//.test(arg));
const option = (name: string, fallback: string) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && args[index + 1] ? (args[index + 1] as string) : fallback;
};
if (!url) {
  console.error('Give the address to test, for example http://127.0.0.1:4000/healthz');
  process.exit(1);
}
const concurrency = Number(option('concurrency', '20'));
const seconds = Number(option('seconds', '20'));
const cookie = option('cookie', '');

const latencies: number[] = [];
const statuses = new Map<number, number>();
let failures = 0;
const deadline = Date.now() + seconds * 1000;

async function worker(): Promise<void> {
  while (Date.now() < deadline) {
    const started = performance.now();
    try {
      const response = await fetch(url as string, { headers: cookie ? { cookie } : {} });
      await response.arrayBuffer();
      latencies.push(performance.now() - started);
      statuses.set(response.status, (statuses.get(response.status) ?? 0) + 1);
    } catch {
      failures += 1;
    }
  }
}

const percentile = (sorted: number[], share: number) =>
  sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((share / 100) * sorted.length) - 1))] ??
  0;

const began = Date.now();
await Promise.all(Array.from({ length: concurrency }, worker));
const elapsed = (Date.now() - began) / 1000;
const sorted = latencies.sort((a, b) => a - b);
console.log(
  JSON.stringify(
    {
      url: url.replace(/\/t\/[0-9a-f-]{36}/, '/t/:tenantId'),
      concurrency,
      seconds: Math.round(elapsed),
      requests: sorted.length,
      perSecond: Math.round(sorted.length / elapsed),
      ms: {
        p50: Math.round(percentile(sorted, 50)),
        p95: Math.round(percentile(sorted, 95)),
        p99: Math.round(percentile(sorted, 99)),
        max: Math.round(sorted.at(-1) ?? 0),
      },
      statuses: Object.fromEntries(statuses),
      networkFailures: failures,
    },
    null,
    2,
  ),
);
