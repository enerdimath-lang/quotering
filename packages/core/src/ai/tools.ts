import { and, eq, schema, withTenant } from '@quotering/db';
import { AI_TOOLS, openStatusAt, type AiTool } from '@quotering/shared';
import type { MessagingDeps } from '../messaging/numbers';
import { checkServiceAreaIn, loadSchedule } from '../setup/coverage';

const { services } = schema;

export interface ToolRequest {
  tool: string;
  argument: string | null;
}

export type ToolOutcome =
  | { tool: string; argument: string | null; status: 'ok'; result: unknown }
  | {
      tool: string;
      argument: string | null;
      status: 'refused';
      reason: 'unknown_tool' | 'invalid_input' | 'not_found';
    };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SERVICE_KEY = /^[a-z0-9][a-z0-9_-]{0,79}$/;
const POSTAL = /^[A-Za-z0-9][A-Za-z0-9 -]{1,11}$/;

const isTool = (name: string): name is AiTool => (AI_TOOLS as readonly string[]).includes(name);

/**
 * Runs the lookups the model asked for. Every tool is read-only and answers from the business the
 * conversation belongs to: the tenant comes from the conversation, never from the request, so a
 * request naming another business's record finds nothing. A tool that is not on the list, or an
 * argument that does not fit, is refused. There is no tool that writes, sends, or reaches out.
 */
export async function runTools(
  deps: Pick<MessagingDeps, 'db'>,
  tenantId: string,
  requests: readonly ToolRequest[],
  now: Date,
): Promise<ToolOutcome[]> {
  const outcomes: ToolOutcome[] = [];
  for (const request of requests) {
    const base = { tool: request.tool.slice(0, 60), argument: request.argument };
    const refuse = (reason: 'unknown_tool' | 'invalid_input' | 'not_found') =>
      outcomes.push({ ...base, status: 'refused', reason });
    if (!isTool(request.tool)) {
      refuse('unknown_tool');
      continue;
    }
    const argument = request.argument?.trim() ?? '';

    if (request.tool === 'check_service_area') {
      if (!POSTAL.test(argument)) {
        refuse('invalid_input');
        continue;
      }
      const match = await withTenant(deps.db, tenantId, (tx) =>
        checkServiceAreaIn(tx, tenantId, { postalCode: argument }),
      );
      outcomes.push({ ...base, status: 'ok', result: match });
      continue;
    }

    if (request.tool === 'get_opening_hours') {
      const schedule = await withTenant(deps.db, tenantId, (tx) => loadSchedule(tx, tenantId));
      outcomes.push({
        ...base,
        status: 'ok',
        result: schedule
          ? { openNow: openStatusAt(schedule, now).open, timeZone: schedule.timeZone }
          : { openNow: null },
      });
      continue;
    }

    // get_service_details
    const byId = UUID.test(argument);
    if (!byId && !SERVICE_KEY.test(argument)) {
      refuse('invalid_input');
      continue;
    }
    const [service] = await withTenant(deps.db, tenantId, (tx) =>
      tx
        .select({
          key: services.key,
          name: services.name,
          description: services.description,
          durationMinutes: services.durationMinutes,
        })
        .from(services)
        .where(
          and(
            eq(services.tenantId, tenantId),
            eq(services.active, true),
            byId ? eq(services.id, argument) : eq(services.key, argument),
          ),
        )
        .limit(1),
    );
    if (!service) {
      refuse('not_found');
      continue;
    }
    outcomes.push({ ...base, status: 'ok', result: service });
  }
  return outcomes;
}
