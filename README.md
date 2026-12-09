# QuoteRing

Missed-revenue recovery, lead qualification and customer intake for home-service businesses. QuoteRing turns missed
calls and other inbound enquiries into qualified, schedulable jobs, and shows the business what happened to each lead.

It is the first product on a reusable core platform: identity, tenancy, messaging, AI orchestration, jobs and
integrations are shared; home-services logic lives in its own package.

## Status

Built in phases. See [docs/PHASE_LOG.md](docs/PHASE_LOG.md) for what is finished and
[docs/IMPLEMENTATION_ROADMAP.md](docs/IMPLEMENTATION_ROADMAP.md) for what each phase delivers.

## Documentation

| Document | Contents |
|---|---|
| [docs/PHASE_0_REPORT.md](docs/PHASE_0_REPORT.md) | What was found in the starting folder and why QuoteRing is a new codebase |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Structure, domain model, tenant isolation, API conventions, AI and security |
| [docs/adr/](docs/adr/) | Architecture decision records |
| [docs/IMPLEMENTATION_ROADMAP.md](docs/IMPLEMENTATION_ROADMAP.md) | Phase scope and acceptance criteria |
| [docs/FEATURE_TRACEABILITY.md](docs/FEATURE_TRACEABILITY.md) | Every feature ID, its phase, status and test |

## Reference folders

`nocode-backend-aaga-main-qa/` and `nocode-frontend-aaga-main-qa/` are the Aaga no-code platform. They are reference
material only, are ignored by git, and must not be added to this repository: their own documentation says they contain
committed credentials.

## Getting started

Setup instructions are added in Phase 1.
