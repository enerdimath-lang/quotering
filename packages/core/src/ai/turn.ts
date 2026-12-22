import {
  and,
  asc,
  desc,
  eq,
  gte,
  inArray,
  newId,
  schema,
  withTenant,
  type Tx,
} from '@quotering/db';
import {
  aiTurnOutputSchema,
  breaksReplyRules,
  detectSafetyPhrase,
  fixedMessage,
  normaliseForMatching,
  type AiSettings,
  type AiTurnOutput,
  type JobBrief,
  type ReviewReason,
  type Service,
  type ServiceQuestion,
  OPT_OUT_FOOTER,
} from '@quotering/shared';
import { notifyStaff, raiseEmergency } from '../alerts/staff';
import { sendInConversation, type ConversationRow } from '../conversations/outbound';
import { clock } from '../identity/context';
import { followUpJob } from '../jobRegistry';
import { lockKey } from '../leads/intake';
import type { MessagingDeps } from '../messaging/numbers';
import { loadServices } from '../setup/catalogue';
import { checkServiceAreaIn } from '../setup/coverage';
import { readEntitlements } from '../identity/plans';
import { parseAiSettings, parseEmergencySettings, readProfileRow } from '../setup/profile';
import { TURN_SYSTEM_PROMPT, renderTurnInput } from './prompt';
import { AiProviderError, type AiProvider, type TurnContext } from './provider';
import { runTools, type ToolOutcome } from './tools';

const {
  conversations,
  messages,
  qualificationStates,
  aiRuns,
  aiToolCalls,
  leads,
  timelineEvents,
  tenants,
} = schema;

export interface AiDeps extends MessagingDeps {
  ai: AiProvider;
}

type Language = AiSettings['languages'][number];
type StateRow = typeof qualificationStates.$inferSelect;
type AiRunStatus = (typeof aiRuns.$inferInsert)['status'];

const SCHEMA_NAME = 'ai_turn_v1';
const TRANSCRIPT_LIMIT = 30;
const MAX_REPLY_LENGTH = 640;
/** Someone who keeps writing about the same danger is given the fixed advice once in this time. */
const SAFETY_REPEAT_MS = 60 * 60 * 1000;
/** Below this, the model's reading of the last message counts as a misunderstanding. */
const LOW_CONFIDENCE = 0.5;

// ---- What to ask next ----

export type NextStep =
  | { kind: 'service' }
  | { kind: 'question'; question: ServiceQuestion }
  | { kind: 'postal_code' }
  | { kind: 'done' };

/**
 * Decides what is still needed, from data alone: the service, then that service's required
 * questions in the business's order, then where the job is. Photo questions are skipped here;
 * they are asked for when photo intake exists.
 */
export function nextStep(
  state: { serviceId: string | null; answers: Record<string, string>; postalCode: string | null },
  service: Service | undefined,
): NextStep {
  if (!state.serviceId || !service) return { kind: 'service' };
  const open = service.questions.find(
    (question) =>
      question.required && question.answerType !== 'photo' && !state.answers[question.key],
  );
  if (open) return { kind: 'question', question: open };
  if (!state.postalCode) return { kind: 'postal_code' };
  return { kind: 'done' };
}

const stepKey = (step: NextStep): string | null =>
  step.kind === 'service'
    ? '$service'
    : step.kind === 'postal_code'
      ? '$postal_code'
      : step.kind === 'question'
        ? step.question.key
        : null;

const YES = new Set(['yes', 'y', 'yeah', 'yep', 'yup', 'correct', 'si', 'oui', 'true']);
const NO = new Set(['no', 'n', 'nope', 'nah', 'non', 'false']);

/** An answer in the form its question allows, or null when it does not fit. */
export function cleanAnswer(question: ServiceQuestion, value: string): string | null {
  const text = value.trim().slice(0, 300);
  if (text === '') return null;
  const plain = normaliseForMatching(text);
  switch (question.answerType) {
    case 'text':
      return text;
    case 'number': {
      const match = /-?\d+(?:[.,]\d+)?/.exec(text);
      return match ? match[0].replace(',', '.') : null;
    }
    case 'yes_no': {
      const first = plain.split(' ')[0] ?? '';
      return YES.has(first) ? 'yes' : NO.has(first) ? 'no' : null;
    }
    case 'single_choice': {
      const exact = question.options.find((option) => normaliseForMatching(option) === plain);
      if (exact) return exact;
      const contained = question.options.filter((option) =>
        ` ${plain} `.includes(` ${normaliseForMatching(option)} `),
      );
      return contained.length === 1 ? (contained[0] ?? null) : null;
    }
    case 'multi_choice': {
      const chosen = question.options.filter((option) =>
        ` ${plain} `.includes(` ${normaliseForMatching(option)} `),
      );
      return chosen.length > 0 ? chosen.join(', ') : null;
    }
    default:
      return null;
  }
}

export function buildBrief(state: StateRow, service: Service | undefined): JobBrief {
  const questions = service?.questions ?? [];
  return {
    serviceName: service?.name ?? null,
    intent: state.intent,
    urgency: state.urgency,
    customerType: state.customerType,
    postalCode: state.postalCode,
    inServiceArea: state.inServiceArea,
    budget: state.budget,
    answers: questions
      .filter((question) => state.answers[question.key])
      .map((question) => ({
        question: question.prompt,
        answer: state.answers[question.key] ?? '',
      })),
    missing: [
      ...(service ? [] : ['Which service is needed']),
      ...questions
        .filter(
          (question) =>
            question.required && question.answerType !== 'photo' && !state.answers[question.key],
        )
        .map((question) => question.prompt),
      ...(state.postalCode ? [] : ['Postal code of the job']),
    ],
  };
}

// ---- Loading a turn ----

interface Loaded {
  conversation: ConversationRow;
  state: StateRow;
  services: Service[];
  settings: AiSettings;
  businessName: string;
  safetyKeywords: string[];
  safetyMessage: string | null;
  inbound: { id: string; body: string; createdAt: Date };
  transcript: TurnContext['transcript'];
  assistantHasSpoken: boolean;
  /** False when the customer has written again since. */
  newest: boolean;
}

export async function ensureState(tx: Tx, tenantId: string, conversationId: string, now: Date) {
  await tx
    .insert(qualificationStates)
    .values({ conversationId, tenantId, updatedAt: now })
    .onConflictDoNothing();
  const [row] = await tx
    .select()
    .from(qualificationStates)
    .where(
      and(
        eq(qualificationStates.tenantId, tenantId),
        eq(qualificationStates.conversationId, conversationId),
      ),
    )
    .limit(1);
  if (!row) throw new Error('Qualification state could not be created');
  return row;
}

async function load(
  tx: Tx,
  tenantId: string,
  conversationId: string,
  messageId: string,
  now: Date,
): Promise<Loaded | null> {
  const [conversation] = await tx
    .select()
    .from(conversations)
    .where(and(eq(conversations.tenantId, tenantId), eq(conversations.id, conversationId)))
    .limit(1);
  if (!conversation) return null;
  const recent = await tx
    .select({
      id: messages.id,
      direction: messages.direction,
      author: messages.author,
      body: messages.body,
      status: messages.status,
      createdAt: messages.createdAt,
    })
    .from(messages)
    .where(
      and(
        eq(messages.tenantId, tenantId),
        eq(messages.conversationId, conversationId),
        inArray(messages.status, ['received', 'queued', 'sending', 'sent', 'delivered']),
      ),
    )
    .orderBy(desc(messages.createdAt), desc(messages.id))
    .limit(TRANSCRIPT_LIMIT);
  const [inbound] = await tx
    .select({ id: messages.id, body: messages.body, createdAt: messages.createdAt })
    .from(messages)
    .where(
      and(
        eq(messages.tenantId, tenantId),
        eq(messages.conversationId, conversationId),
        eq(messages.id, messageId),
        eq(messages.direction, 'inbound'),
      ),
    )
    .limit(1);
  if (!inbound) return null;
  const newestInbound = recent.find((message) => message.direction === 'inbound');

  const profile = await readProfileRow(tx, tenantId);
  const emergency = parseEmergencySettings(profile?.emergencySettings);
  const [tenant] = await tx
    .select({ name: tenants.name, status: tenants.status })
    .from(tenants)
    .where(eq(tenants.id, tenantId));
  if (tenant?.status !== 'active') return null;
  return {
    conversation,
    state: await ensureState(tx, tenantId, conversationId, now),
    services: (await loadServices(tx, tenantId)).filter((service) => service.active),
    settings: await entitledAiSettings(tx, tenantId, profile?.aiSettings),
    businessName: tenant.name,
    safetyKeywords: emergency.keywords,
    safetyMessage: emergency.customerMessage,
    inbound: { id: inbound.id, body: inbound.body, createdAt: inbound.createdAt },
    transcript: recent
      .slice()
      .reverse()
      .map((message) => ({
        from: message.direction === 'inbound' ? ('customer' as const) : ('business' as const),
        body: message.body,
      })),
    assistantHasSpoken: recent.some((message) => message.author === 'assistant'),
    newest: newestInbound?.id === messageId,
  };
}

/** The assistant's settings, switched off when the business's plan does not include it. */
async function entitledAiSettings(tx: Tx, tenantId: string, stored: unknown): Promise<AiSettings> {
  const settings = parseAiSettings(stored);
  const { features } = await readEntitlements(tx, tenantId);
  return features.has('assistant') ? settings : { ...settings, enabled: false };
}

// ---- Recording and escalating ----

async function recordRun(
  tx: Tx,
  tenantId: string,
  values: {
    id?: string;
    conversationId: string;
    messageId: string;
    status: AiRunStatus;
    provider: string;
    model?: string | null;
    attempts?: number;
    output?: Record<string, unknown> | null;
    reason?: string | null;
    inputTokens?: number;
    outputTokens?: number;
    durationMs?: number | null;
    tools?: ToolOutcome[];
  },
  now: Date,
): Promise<boolean> {
  const id = values.id ?? newId();
  const inserted = await tx
    .insert(aiRuns)
    .values({
      id,
      tenantId,
      conversationId: values.conversationId,
      messageId: values.messageId,
      status: values.status,
      provider: values.provider,
      model: values.model ?? null,
      schemaName: SCHEMA_NAME,
      attempts: values.attempts ?? 0,
      output: values.output ?? null,
      reason: values.reason?.slice(0, 200) ?? null,
      inputTokens: values.inputTokens ?? 0,
      outputTokens: values.outputTokens ?? 0,
      durationMs: values.durationMs ?? null,
      createdAt: now,
    })
    .onConflictDoNothing()
    .returning({ id: aiRuns.id });
  if (inserted.length === 0) return false;
  for (const tool of values.tools ?? []) {
    await tx.insert(aiToolCalls).values({
      id: newId(),
      tenantId,
      runId: id,
      tool: tool.tool,
      status: tool.status,
      refusedReason: tool.status === 'refused' ? tool.reason : null,
      createdAt: now,
    });
  }
  return true;
}

/**
 * Marks a conversation for a person and tells the team. With `handOver`, the assistant also stops
 * answering. Danger starts the emergency call-out.
 */
export async function flagForReview(
  deps: Pick<MessagingDeps, 'jobs'>,
  tx: Tx,
  tenantId: string,
  conversation: ConversationRow,
  reason: ReviewReason,
  options: { handOver: boolean },
  now: Date,
): Promise<void> {
  await tx
    .update(conversations)
    .set({
      needsReview: true,
      reviewReason: reason,
      ...(options.handOver ? { aiMode: 'human' as const } : {}),
    })
    .where(and(eq(conversations.tenantId, tenantId), eq(conversations.id, conversation.id)));
  if (reason === 'safety' || reason === 'emergency') {
    await raiseEmergency(deps, tx, tenantId, conversation.id, now);
  } else if (!conversation.needsReview) {
    await notifyStaff(deps, tx, tenantId, 'needs_human', { conversationId: conversation.id });
  }
  if (!options.handOver) return;
  await tx
    .update(qualificationStates)
    .set({ status: 'handed_over', updatedAt: now })
    .where(
      and(
        eq(qualificationStates.tenantId, tenantId),
        eq(qualificationStates.conversationId, conversation.id),
      ),
    );
  await tx.insert(timelineEvents).values({
    id: newId(),
    tenantId,
    contactId: conversation.contactId,
    leadId: conversation.leadId,
    type: 'handed_to_person',
    actorUserId: null,
    data: { reason },
    createdAt: now,
  });
}

const languageOf = (state: StateRow, settings: AiSettings): Language =>
  settings.languages.includes(state.language as Language)
    ? (state.language as Language)
    : (settings.languages[0] ?? 'en');

// ---- The turn ----

export type TurnOutcome =
  | 'skipped'
  | 'safety_stop'
  | 'invalid_output'
  | 'provider_error'
  | 'discarded'
  | 'replied'
  | 'qualified'
  | 'handed_over';

/**
 * Lets the assistant answer one customer message. Runs as a job; safe to run again.
 *
 * 1. In a transaction: look for danger words, then check that the assistant may answer at all. A
 *    danger word hands the conversation to a person, alerts the team and sends the fixed safety
 *    message. That happens for every message, also when the assistant is off or the customer has
 *    already written again. No model is called.
 * 2. Outside any transaction: ask the model to describe the conversation. Output that does not
 *    fit the schema is retried once, then the conversation is marked for review and nothing else
 *    happens.
 * 3. In a transaction: check again that the assistant may still answer (a person may have taken
 *    over while the model was working), then apply the description by fixed rules.
 */
export async function runAiTurn(
  deps: AiDeps,
  job: { tenantId: string; conversationId: string; messageId: string },
  context: { attempt: number; lastAttempt?: boolean } = { attempt: 0 },
): Promise<TurnOutcome> {
  const { tenantId, conversationId, messageId } = job;
  const lock = (tx: Tx) => lockKey(tx, `conversation:${conversationId}`);

  // ---- 1. May the assistant answer? Is anyone in danger? ----
  const prepared = await withTenant(deps.db, tenantId, async (tx) => {
    await lock(tx);
    const now = clock(deps);
    const loaded = await load(tx, tenantId, conversationId, messageId, now);
    if (!loaded) return { outcome: 'skipped' as const };
    const { conversation, settings, state } = loaded;
    const [done] = await tx
      .select({ id: aiRuns.id })
      .from(aiRuns)
      .where(and(eq(aiRuns.tenantId, tenantId), eq(aiRuns.messageId, messageId)))
      .limit(1);
    if (done) return { outcome: 'skipped' as const };

    const phrase = detectSafetyPhrase(loaded.inbound.body, loaded.safetyKeywords);
    if (phrase) {
      const language = languageOf(state, settings);
      await recordRun(
        tx,
        tenantId,
        {
          conversationId,
          messageId,
          status: 'safety_stop',
          provider: 'none',
          reason: 'Safety phrase',
        },
        now,
      );
      const [warned] = await tx
        .select({ id: messages.id })
        .from(messages)
        .where(
          and(
            eq(messages.tenantId, tenantId),
            eq(messages.conversationId, conversationId),
            eq(messages.purpose, 'safety'),
            inArray(messages.status, ['queued', 'sending', 'sent', 'delivered', 'unconfirmed']),
            gte(messages.createdAt, new Date(now.getTime() - SAFETY_REPEAT_MS)),
          ),
        )
        .limit(1);
      if (warned) {
        // The advice went out and the team was alerted. The conversation stays marked for them.
        await tx
          .update(conversations)
          .set({ needsReview: true, reviewReason: 'safety' })
          .where(and(eq(conversations.tenantId, tenantId), eq(conversations.id, conversationId)));
        return { outcome: 'safety_stop' as const };
      }
      await flagForReview(deps, tx, tenantId, conversation, 'safety', { handOver: true }, now);
      await sendInConversation(
        deps,
        tx,
        tenantId,
        conversation,
        {
          // The built-in wording always goes out. The business's own line may follow it.
          body: [
            fixedMessage(language, 'safety', { business: loaded.businessName }),
            loaded.safetyMessage,
          ]
            .filter(Boolean)
            .join(' '),
          purpose: 'safety',
          author: 'system',
          idempotencyKey: `ai-safety:${messageId}`,
          triggeredAt: loaded.inbound.createdAt,
        },
        now,
      );
      return { outcome: 'safety_stop' as const };
    }
    // Only the newest customer message is answered. An older one's turn is left to the newer.
    if (
      !loaded.newest ||
      !settings.enabled ||
      conversation.aiMode !== 'active' ||
      conversation.status !== 'open'
    ) {
      return { outcome: 'skipped' as const };
    }
    return { outcome: null, loaded };
  });
  if (prepared.outcome !== null) return prepared.outcome;
  const { loaded } = prepared;

  // ---- 2. Ask the model ----
  const service = loaded.services.find((candidate) => candidate.id === loaded.state.serviceId);
  const turnContext: TurnContext = {
    business: {
      name: loaded.businessName,
      assistantName: loaded.settings.assistantName,
      tone: loaded.settings.tone,
      languages: loaded.settings.languages,
      facts: loaded.settings.businessFacts,
    },
    services: loaded.services.map((candidate) => ({
      key: candidate.key,
      name: candidate.name,
      description: candidate.description,
      questions: candidate.questions.map((question) => ({
        key: question.key,
        prompt: question.prompt,
        answerType: question.answerType,
        options: question.options,
        required: question.required,
      })),
    })),
    transcript: loaded.transcript,
    known: {
      serviceKey: service?.key ?? null,
      postalCode: loaded.state.postalCode,
      answers: loaded.state.answers,
    },
    pendingQuestion: loaded.assistantHasSpoken ? stepKey(nextStep(loaded.state, service)) : null,
  };

  const startedAt = Date.now();
  let attempts = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let model: string | null = null;
  let tools: ToolOutcome[] = [];
  let output: AiTurnOutput | null = null;
  let failure: 'invalid_output' | 'provider_error' | null = null;

  const ask = async (current: TurnContext): Promise<AiTurnOutput | null> => {
    attempts += 1;
    const result = await deps.ai.generate({
      schemaName: SCHEMA_NAME,
      schema: aiTurnOutputSchema,
      system: TURN_SYSTEM_PROMPT,
      user: renderTurnInput(current),
      context: current,
    });
    inputTokens += result.inputTokens;
    outputTokens += result.outputTokens;
    model = result.model;
    const parsed = aiTurnOutputSchema.safeParse(result.output);
    if (parsed.success) return parsed.data;
    // One more try, told what was wrong. Only the shape of the problem is passed back.
    if (current.validationError) return null;
    return ask({
      ...current,
      validationError: parsed.error.issues
        .slice(0, 5)
        .map((issue) => `${issue.path.join('.') || 'output'}: ${issue.code}`)
        .join('; '),
    });
  };

  try {
    output = await ask(turnContext);
    if (output && output.toolRequests.length > 0) {
      tools = await runTools(deps, tenantId, output.toolRequests, clock(deps));
      const withResults = await ask({
        ...turnContext,
        toolResults: tools.map((tool) => ({
          tool: tool.tool,
          argument: tool.argument,
          result: tool.status === 'ok' ? tool.result : { refused: tool.reason },
        })),
      });
      // A second round of tool requests is not run.
      output = withResults;
    }
    if (!output) failure = 'invalid_output';
  } catch (error) {
    if (error instanceof AiProviderError && error.retryable && !context.lastAttempt) {
      // Rethrown so the queue tries the whole turn again. Nothing has been recorded or sent.
      throw error;
    }
    failure = 'provider_error';
  }
  const durationMs = Date.now() - startedAt;

  // ---- 3. Apply by fixed rules ----
  return withTenant(deps.db, tenantId, async (tx) => {
    await lock(tx);
    const now = clock(deps);
    const [conversation] = await tx
      .select()
      .from(conversations)
      .where(and(eq(conversations.tenantId, tenantId), eq(conversations.id, conversationId)))
      .limit(1);
    if (!conversation) return 'skipped';
    const run = {
      conversationId,
      messageId,
      provider: deps.ai.name,
      model,
      attempts,
      inputTokens,
      outputTokens,
      durationMs,
      tools,
    };

    if (failure || !output) {
      const status = failure ?? 'invalid_output';
      const fresh = await recordRun(tx, tenantId, { ...run, status }, now);
      // Nothing is sent and nothing is changed except the request for a person to look.
      if (fresh) {
        await flagForReview(deps, tx, tenantId, conversation, status, { handOver: false }, now);
      }
      return status;
    }

    const minimal = {
      intent: output.intent,
      serviceKey: output.serviceKey,
      urgency: output.urgency,
      customerType: output.customerType,
      sentiment: output.sentiment,
      language: output.language,
      wantsHuman: output.wantsHuman,
      confidence: output.confidence,
      answeredKeys: output.answers.map((answer) => answer.questionKey),
      gavePostalCode: output.postalCode !== null,
    };

    // A person took over, paused the assistant or closed the conversation while the model worked.
    if (conversation.aiMode !== 'active' || conversation.status !== 'open') {
      await recordRun(tx, tenantId, { ...run, status: 'discarded', output: minimal }, now);
      return 'discarded';
    }
    const fresh = await recordRun(
      tx,
      tenantId,
      { ...run, status: 'applied', output: minimal, reason: output.reason },
      now,
    );
    if (!fresh) return 'skipped';

    const state = await ensureState(tx, tenantId, conversationId, now);
    const settings = loaded.settings;
    const language: Language = settings.languages.includes(output.language)
      ? output.language
      : (settings.languages[0] ?? 'en');

    // The service must be one of this business's own. Anything else is ignored.
    const chosen =
      loaded.services.find((candidate) => candidate.id === state.serviceId) ??
      loaded.services.find((candidate) => candidate.key === output.serviceKey);
    const answers = { ...state.answers };
    for (const answer of output.answers) {
      const question = chosen?.questions.find((candidate) => candidate.key === answer.questionKey);
      const cleaned = question ? cleanAnswer(question, answer.value) : null;
      if (question && cleaned) answers[question.key] = cleaned;
    }

    let postalCode = state.postalCode;
    let inServiceArea = state.inServiceArea;
    const offered = output.postalCode?.trim().toUpperCase() ?? '';
    if (!postalCode && /^[A-Z0-9][A-Z0-9 -]{1,11}$/.test(offered)) {
      postalCode = offered;
      // Coverage is looked up, not taken from the model.
      const area = await checkServiceAreaIn(tx, tenantId, { postalCode });
      inServiceArea = area.covered ? true : area.reason === 'outside' ? false : null;
    }

    const misunderstood = output.confidence < LOW_CONFIDENCE;
    const misunderstandings = misunderstood ? state.misunderstandings + 1 : 0;
    const updated = {
      serviceId: chosen?.id ?? null,
      intent: output.intent,
      urgency: output.urgency,
      customerType: output.customerType,
      sentiment: output.sentiment,
      language,
      postalCode,
      inServiceArea,
      budget: output.budget?.trim().slice(0, 80) || state.budget,
      answers,
      confidence: output.confidence,
      misunderstandings,
      summary: output.summary.trim().slice(0, 500) || state.summary,
      updatedAt: now,
    };

    const handover: ReviewReason | null = output.wantsHuman
      ? 'asked_for_person'
      : output.urgency === 'emergency'
        ? 'emergency'
        : output.intent === 'complaint'
          ? 'complaint'
          : output.sentiment === 'distressed'
            ? 'distress'
            : misunderstandings >= settings.handoffAfterMisunderstandings
              ? 'misunderstanding'
              : null;
    const step = nextStep(updated, chosen);
    const qualified = handover === null && step.kind === 'done';

    await tx
      .update(qualificationStates)
      .set({ ...updated, status: qualified ? 'qualified' : state.status })
      .where(
        and(
          eq(qualificationStates.tenantId, tenantId),
          eq(qualificationStates.conversationId, conversationId),
        ),
      );

    if (conversation.leadId) {
      const [lead] = await tx
        .select({ status: leads.status, serviceId: leads.serviceId, postalCode: leads.postalCode })
        .from(leads)
        .where(and(eq(leads.tenantId, tenantId), eq(leads.id, conversation.leadId)))
        .limit(1);
      if (lead) {
        const becomesQualified =
          qualified && (lead.status === 'new' || lead.status === 'contacted');
        await tx
          .update(leads)
          .set({
            serviceId: lead.serviceId ?? chosen?.id ?? null,
            postalCode: lead.postalCode ?? postalCode,
            ...(lead.postalCode ? {} : { inServiceArea }),
            ...(becomesQualified ? { status: 'qualified' as const } : {}),
            updatedAt: now,
          })
          .where(and(eq(leads.tenantId, tenantId), eq(leads.id, conversation.leadId)));
        if (becomesQualified) {
          await tx.insert(timelineEvents).values({
            id: newId(),
            tenantId,
            contactId: conversation.contactId,
            leadId: conversation.leadId,
            type: 'lead_qualified',
            actorUserId: null,
            data: { service: chosen?.name ?? null },
            createdAt: now,
          });
        }
      }
    }

    // ---- The reply ----
    const names = { business: loaded.businessName, assistant: settings.assistantName };
    const acknowledgement =
      output.acknowledgement.trim() === '' || breaksReplyRules(output.acknowledgement)
        ? fixedMessage(language, 'neutralAck', names)
        : output.acknowledgement.trim();
    const question =
      step.kind === 'service'
        ? fixedMessage(language, 'askService', names)
        : step.kind === 'postal_code'
          ? fixedMessage(language, 'askPostalCode', names)
          : step.kind === 'question'
            ? step.question.options.length > 0
              ? `${step.question.prompt} (${step.question.options.join(', ')})`
              : step.question.prompt
            : null;
    const parts = [
      // The customer is always told they are talking to an automated assistant.
      loaded.assistantHasSpoken ? null : fixedMessage(language, 'disclosure', names),
      // The business's own greeting follows the disclosure, never replaces it.
      loaded.assistantHasSpoken ? null : settings.greeting,
      handover ? null : acknowledgement,
      handover
        ? fixedMessage(language, 'handoff', names)
        : qualified
          ? [
              inServiceArea === false ? fixedMessage(language, 'outOfArea', names) : null,
              fixedMessage(language, 'qualified', names),
            ]
              .filter(Boolean)
              .join(' ')
          : question,
    ].filter((part): part is string => Boolean(part));
    let body = parts.join(' ');
    // Too long for a text: the model's sentence goes first, never the fixed wording.
    if (body.length > MAX_REPLY_LENGTH) {
      body = parts
        .filter((part) => part !== acknowledgement)
        .join(' ')
        .slice(0, MAX_REPLY_LENGTH);
    }

    if (handover)
      await flagForReview(deps, tx, tenantId, conversation, handover, { handOver: true }, now);
    const sent = await sendInConversation(
      deps,
      tx,
      tenantId,
      conversation,
      {
        body,
        purpose: 'conversation',
        author: 'assistant',
        idempotencyKey: `ai:${messageId}`,
        triggeredAt: loaded.inbound.createdAt,
      },
      now,
    );

    if (!handover && !qualified && settings.followUpAfterHours && sent.status !== 'blocked') {
      await deps.jobs.enqueue(
        followUpJob,
        { tenantId, conversationId, afterMessageId: messageId },
        { tx, startAfter: new Date(now.getTime() + settings.followUpAfterHours * 3_600_000) },
      );
    }
    return handover ? 'handed_over' : qualified ? 'qualified' : 'replied';
  });
}

// ---- Follow-up ----

/**
 * Sends one reminder when the customer has not answered the assistant's question. Sent at most
 * once per conversation, only while the assistant is still the one answering, and only if the
 * customer has written nothing since. It passes the same send rules as any automated message.
 */
export async function runFollowUp(
  deps: AiDeps,
  job: { tenantId: string; conversationId: string; afterMessageId: string },
): Promise<'sent' | 'blocked' | 'skipped'> {
  const { tenantId, conversationId, afterMessageId } = job;
  return withTenant(deps.db, tenantId, async (tx) => {
    await lockKey(tx, `conversation:${conversationId}`);
    const now = clock(deps);
    const [conversation] = await tx
      .select()
      .from(conversations)
      .where(and(eq(conversations.tenantId, tenantId), eq(conversations.id, conversationId)))
      .limit(1);
    if (!conversation || conversation.aiMode !== 'active' || conversation.status !== 'open') {
      return 'skipped';
    }
    const profile = await readProfileRow(tx, tenantId);
    const settings = await entitledAiSettings(tx, tenantId, profile?.aiSettings);
    if (!settings.enabled || !settings.followUpAfterHours) return 'skipped';
    const state = await ensureState(tx, tenantId, conversationId, now);
    if (state.status !== 'collecting') return 'skipped';

    const history = await tx
      .select({ id: messages.id, direction: messages.direction, purpose: messages.purpose })
      .from(messages)
      .where(and(eq(messages.tenantId, tenantId), eq(messages.conversationId, conversationId)))
      .orderBy(asc(messages.createdAt), asc(messages.id));
    const newestInbound = history.filter((message) => message.direction === 'inbound').at(-1);
    if (newestInbound?.id !== afterMessageId) return 'skipped';
    if (history.some((message) => message.purpose === 'follow_up')) return 'skipped';

    const [tenant] = await tx
      .select({ name: tenants.name })
      .from(tenants)
      .where(eq(tenants.id, tenantId));
    const sent = await sendInConversation(
      deps,
      tx,
      tenantId,
      conversation,
      {
        // An automated message to someone who wrote first: it says how to stop them.
        body: `${fixedMessage(languageOf(state, settings), 'followUp', {
          business: tenant?.name ?? 'us',
        })} ${OPT_OUT_FOOTER}`,
        purpose: 'follow_up',
        author: 'system',
        idempotencyKey: `follow-up:${conversationId}`,
        triggeredAt: now,
      },
      now,
    );
    return sent.status === 'blocked' ? 'blocked' : 'sent';
  });
}
