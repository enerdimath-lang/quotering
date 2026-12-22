import {
  callDuration,
  emptyTwiml,
  finishCall,
  forwardCallTwiml,
  handleDeliveryEvent,
  handleInboundMessage,
  handleIncomingCall,
  hangUpTwiml,
  isCallOver,
  parseDeliveryEvent,
  parseDialOutcome,
  parseInboundMessage,
  parseVoiceEvent,
  publicApiUrl,
  sayAndHangUpTwiml,
  screenCallTwiml,
  TWILIO,
  TWILIO_WEBHOOK_PATHS,
  verifyTwilioSignature,
} from '@quotering/core';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';

type Params = Record<string, string>;

const UNAVAILABLE = 'Sorry, nobody can take your call right now. Please try again later. Goodbye.';
const MISSED = 'Sorry, nobody could take your call. Goodbye.';

/**
 * Events from Twilio. These routes sit outside `/api`: there is no session and no tenant in the
 * address. A request is trusted only when its signature matches, and the business it belongs to
 * is found from the called number and nothing else.
 *
 * Every handler is safe to receive the same event more than once.
 */
export const twilioWebhookRoutes: FastifyPluginAsync = async (app) => {
  const { config } = app.deps;
  const deps = app.messaging;
  const authToken = config.TWILIO_AUTH_TOKEN;
  const base = publicApiUrl(config);

  // Twilio posts forms. The parser lives in this plugin only; the JSON API does not accept forms.
  app.addContentTypeParser(
    'application/x-www-form-urlencoded',
    { parseAs: 'string', bodyLimit: 64 * 1024 },
    (_request, body, done) => {
      const params: Params = {};
      for (const [name, value] of new URLSearchParams(body as string)) params[name] = value;
      done(null, params);
    },
  );

  /** The verified form fields, or null after answering 403. Nothing is stored for a bad request. */
  const verified = async (request: FastifyRequest, reply: FastifyReply): Promise<Params | null> => {
    const params = (request.body ?? {}) as Params;
    const header = request.headers['x-twilio-signature'];
    const valid =
      authToken !== undefined &&
      typeof request.body === 'object' &&
      verifyTwilioSignature(
        authToken,
        `${base}${request.url}`,
        params,
        typeof header === 'string' ? header : undefined,
      );
    if (!valid) {
      request.log.warn({ event: 'webhook.rejected', provider: TWILIO });
      await reply.status(403).send({ error: { code: 'forbidden', message: 'Invalid signature' } });
      return null;
    }
    return params;
  };

  const xml = (reply: FastifyReply, body: string) =>
    reply.status(200).header('content-type', 'text/xml; charset=utf-8').send(body);

  // Provider traffic comes from few addresses in bursts, so it gets its own, wider limit.
  const options = { config: { rateLimit: { max: 3000, timeWindow: '1 minute' } } };

  app.post(TWILIO_WEBHOOK_PATHS.voice, options, async (request, reply) => {
    const params = await verified(request, reply);
    if (!params) return reply;
    const event = parseVoiceEvent(params);
    if (!event) return xml(reply, hangUpTwiml());
    const answer = await handleIncomingCall(deps, TWILIO, event);
    if (answer.action === 'forward') {
      return xml(
        reply,
        forwardCallTwiml({
          forwardTo: answer.forwardTo,
          callerId: answer.callerId,
          ringSeconds: answer.ringSeconds,
          actionUrl: `${base}${TWILIO_WEBHOOK_PATHS.dial}`,
          screenUrl: answer.screen ? `${base}${TWILIO_WEBHOOK_PATHS.screen}` : undefined,
        }),
      );
    }
    if (answer.action === 'unknown_number') {
      request.log.warn({ event: 'webhook.unknown_number', provider: TWILIO, kind: 'voice' });
      return xml(reply, hangUpTwiml());
    }
    return xml(reply, sayAndHangUpTwiml(UNAVAILABLE));
  });

  // The business phone was picked up. Asked twice: first without a key press, then with one.
  app.post(TWILIO_WEBHOOK_PATHS.screen, options, async (request, reply) => {
    const params = await verified(request, reply);
    if (!params) return reply;
    if (params.Digits === undefined) {
      return xml(reply, screenCallTwiml(`${base}${TWILIO_WEBHOOK_PATHS.screen}`));
    }
    return xml(reply, params.Digits === '1' ? emptyTwiml() : hangUpTwiml());
  });

  // Ringing the business phone has ended.
  app.post(TWILIO_WEBHOOK_PATHS.dial, options, async (request, reply) => {
    const params = await verified(request, reply);
    if (!params) return reply;
    const event = parseVoiceEvent(params);
    const outcome = parseDialOutcome(params);
    if (!event || !outcome) return xml(reply, hangUpTwiml());
    await finishCall(deps, TWILIO, event, {
      kind: 'dial',
      outcome,
      durationSeconds: outcome === 'answered' ? callDuration(params) : null,
    });
    return xml(reply, outcome === 'answered' ? emptyTwiml() : sayAndHangUpTwiml(MISSED));
  });

  // The whole call has ended. Catches a caller who hung up while the phone was still ringing.
  app.post(TWILIO_WEBHOOK_PATHS.callStatus, options, async (request, reply) => {
    const params = await verified(request, reply);
    if (!params) return reply;
    const event = parseVoiceEvent(params);
    if (event && isCallOver(params)) {
      await finishCall(deps, TWILIO, event, {
        kind: 'status',
        outcome: params.CallStatus === 'failed' ? 'failed' : 'missed',
        durationSeconds: null,
      });
    }
    return xml(reply, emptyTwiml());
  });

  app.post(TWILIO_WEBHOOK_PATHS.sms, options, async (request, reply) => {
    const params = await verified(request, reply);
    if (!params) return reply;
    const event = parseInboundMessage(params);
    if (event) {
      const result = await handleInboundMessage(deps, TWILIO, event);
      if (!result.handled) {
        request.log.warn({ event: 'webhook.not_handled', provider: TWILIO, reason: result.reason });
      }
    }
    // Replies are sent through the queue, never in this response.
    return xml(reply, emptyTwiml());
  });

  app.post(TWILIO_WEBHOOK_PATHS.smsStatus, options, async (request, reply) => {
    const params = await verified(request, reply);
    if (!params) return reply;
    const event = parseDeliveryEvent(params);
    if (event) await handleDeliveryEvent(deps, TWILIO, event);
    return xml(reply, emptyTwiml());
  });
};
