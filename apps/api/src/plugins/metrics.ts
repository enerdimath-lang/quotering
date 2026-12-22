import type { QueueStatus } from '@quotering/core';
import type { FastifyInstance } from 'fastify';

/** Upper bounds of the request duration buckets, in seconds. */
const BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

interface Series {
  method: string;
  route: string;
  status: string;
  count: number;
  sum: number;
  buckets: number[];
}

const label = (value: string) =>
  value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, ' ');

/**
 * Counts and timings of HTTP requests, by route pattern (never the path itself, which can hold
 * ids), method and status class. Kept in memory per process; a scraper adds processes up.
 */
export class MetricsRegistry {
  private readonly series = new Map<string, Series>();
  private readonly started = Date.now();

  observe(method: string, route: string, statusCode: number, seconds: number): void {
    const status = `${Math.floor(statusCode / 100)}xx`;
    const key = `${method} ${route} ${status}`;
    const entry = this.series.get(key) ?? {
      method,
      route,
      status,
      count: 0,
      sum: 0,
      buckets: BUCKETS.map(() => 0),
    };
    entry.count += 1;
    entry.sum += seconds;
    BUCKETS.forEach((bound, index) => {
      if (seconds <= bound) entry.buckets[index] = (entry.buckets[index] ?? 0) + 1;
    });
    this.series.set(key, entry);
  }

  render(queues: readonly QueueStatus[], workerSeenAt: Date | null): string {
    const lines: string[] = [
      '# HELP quotering_http_requests_total HTTP requests handled.',
      '# TYPE quotering_http_requests_total counter',
    ];
    const ordered = [...this.series.values()].sort((a, b) =>
      `${a.route}${a.method}${a.status}`.localeCompare(`${b.route}${b.method}${b.status}`),
    );
    for (const s of ordered) {
      lines.push(
        `quotering_http_requests_total{method="${s.method}",route="${label(s.route)}",status="${s.status}"} ${s.count}`,
      );
    }
    lines.push(
      '# HELP quotering_http_request_duration_seconds Time to answer an HTTP request.',
      '# TYPE quotering_http_request_duration_seconds histogram',
    );
    for (const s of ordered) {
      const labels = `method="${s.method}",route="${label(s.route)}",status="${s.status}"`;
      BUCKETS.forEach((bound, index) => {
        lines.push(
          `quotering_http_request_duration_seconds_bucket{${labels},le="${bound}"} ${s.buckets[index] ?? 0}`,
        );
      });
      lines.push(`quotering_http_request_duration_seconds_bucket{${labels},le="+Inf"} ${s.count}`);
      lines.push(`quotering_http_request_duration_seconds_sum{${labels}} ${s.sum.toFixed(6)}`);
      lines.push(`quotering_http_request_duration_seconds_count{${labels}} ${s.count}`);
    }
    lines.push('# HELP quotering_jobs Jobs by queue and state.', '# TYPE quotering_jobs gauge');
    for (const queue of queues) {
      for (const state of ['waiting', 'active', 'retrying', 'failed', 'dead'] as const) {
        lines.push(`quotering_jobs{queue="${label(queue.name)}",state="${state}"} ${queue[state]}`);
      }
    }
    lines.push(
      '# HELP quotering_worker_last_seen_timestamp_seconds When a worker last answered. 0 for never.',
      '# TYPE quotering_worker_last_seen_timestamp_seconds gauge',
      `quotering_worker_last_seen_timestamp_seconds ${Math.floor((workerSeenAt?.getTime() ?? 0) / 1000)}`,
    );
    lines.push(
      '# HELP quotering_process_uptime_seconds Seconds since this process started.',
      '# TYPE quotering_process_uptime_seconds gauge',
      `quotering_process_uptime_seconds ${Math.round((Date.now() - this.started) / 1000)}`,
    );
    return `${lines.join('\n')}\n`;
  }
}

/** Times every request. Unmatched routes are counted under one name, so paths cannot flood it. */
export function registerMetrics(app: FastifyInstance, registry: MetricsRegistry): void {
  app.addHook('onResponse', async (request, reply) => {
    const route = request.routeOptions.url ?? 'unmatched';
    registry.observe(request.method, route, reply.statusCode, reply.elapsedTime / 1000);
  });
}
