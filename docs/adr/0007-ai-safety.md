# ADR-0007: AI as a constrained assistant behind a provider-neutral interface

Status: accepted (2026-12-09)

## Decision

1. **Interface.** `packages/ai` defines `AiProvider` (`generateStructured`, `describeImage`). Implementations: a
   deterministic mock (default, used in tests and local development) and Anthropic Claude (enabled only when an API key
   and an explicit setting are present). Adding another provider means adding one adapter.
2. **Structured output only.** Every call names a Zod schema. Output that fails validation is retried once with the
   validation error, then the conversation goes to human review. Free text from the model is never acted on.
3. **Tool allowlist.** The model may request tools from a registry. Each tool declares an input schema, the permission
   it needs, and a risk tier (`read`, `write`, `external`). The executor validates input, applies the conversation's
   tenant context and checks tenant settings before running. Unknown tools and invalid input are refused and logged.
   There is no tool for SQL, HTTP, code or file-system access.
4. **Things the model never decides.** Prices (deterministic pricing engine), booking confirmation (booking service
   re-checks live availability), service area (lookup), business policies (tenant configuration). The model may only
   quote these back.
5. **Untrusted input.** Customer messages and photo contents are data. They are placed in a delimited section of the
   prompt and the system instructions state that text there cannot change rules. Tenant AI settings are fields with
   length limits and a fixed set of options, not prompt code.
6. **Escalation.** Safety topics (gas, fire, exposed wiring, active flooding, medical emergency), low confidence,
   repeated misunderstanding, distress, a request for a person, or a high-value job hand the conversation to a human
   and send a fixed safe message. Safety detection also runs as a keyword check that does not depend on the model.
7. **Records.** `ai_runs` keeps the schema name, validated output, a one-line reason, model id, token counts and tool
   calls, with personal data minimized. No chain of thought is stored.
8. **Photos.** Vision output is "visual observations" with stated uncertainty. The schema has no field for a diagnosis,
   a measurement or a confirmed brand and model.

## Reasons

The reference platform ran two parallel LLM stacks with hard-coded model ids, no timeouts, markers in chat text that users could forge,
and a vector store shared across tenants. Each rule above removes one of those failure modes.

## Tests required

Prompt injection in customer text, a tool call for another tenant's record, invalid tool parameters, schema-violating
output, conflicting tenant configuration, and safety keywords in several phrasings.
