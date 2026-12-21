# sla-escalation-engine

Pure, deterministic, stateless SLA and business-hours escalation engine built with TypeScript, Domain-Driven Design (DDD), strict TDD, Fastify REST API (`/api/v1` + OpenAPI `/docs`), and a read-only Model Context Protocol (MCP) `stdio` server.

## Architecture

- **`src/domain/`**: Zero I/O, timer, HTTP, database, or filesystem imports.
  - `BusinessClock`: Exact business-minute calculations across IANA timezones (`luxon`), DST spring-forward/fall-back transitions, per-weekday windows, and holiday/blackout dates.
  - `SlaStateMachine`: Strict ticket lifecycle transition validation (`OPENED`, `ASSIGNED`, `PAUSED`, `RESUMED`, `FIRST_RESPONSE`, `RESOLVED`, `REOPENED`), explicit UTC ISO-8601 enforcement (rejects offset-less strings), and idempotent `eventKey` deduplication.
  - `EscalationEngine`: Data-driven multi-tier warning/breach evaluation, itemized `AuditEntry[]` traces, SHA-256 `evaluationId` & `policyDigest`, and retroactive policy `diff()`.
- **`src/application/`**: Use cases (`EvaluateSlaUseCase`, `EvaluateBatchSlaUseCase`, `DiffSlaPoliciesUseCase`) and Zod schemas.
- **`src/infrastructure/http/`**: Fastify REST API with `@fastify/swagger` + `@fastify/swagger-ui` (`/docs`) and RFC 7807 (`application/problem+json`) error responses (`400` validation, `422` domain invariant/transition errors).
- **`src/infrastructure/mcp/`**: Read-only MCP `stdio` server exposing `list_sla_policies`, `evaluate_sla_status`, and `diff_sla_scenarios`.

## Quick Start

```bash
npm install
npm run typecheck
npm test
npm run build
```

### Library Usage

```ts
import { evaluateSla, diffSlaScenarios } from 'sla-escalation-engine';

const result = evaluateSla(
  {
    ticketId: 'TKT-1001',
    asOfUtc: '2025-03-17T15:30:00Z',
    events: [
      { eventKey: 'evt-1', type: 'OPENED', timestamp: '2025-03-15T18:00:00Z' },
    ],
  },
  'standard-us-business',
);
```

### Milestone projection

Every evaluation includes `metricClocks` (whether each metric's clock is running, stopped, or paused), `pendingMilestones` (untriggered milestones with `remainingBusinessMinutes` and a projected `dueAtUtc`), and `nextMilestone` (the earliest one with a running clock). A caller can schedule a single re-evaluation at `nextMilestone.dueAtUtc` instead of polling. `dueAtUtc` is `null` while a metric's clock is paused.

### Per-metric pause behavior

By default a `PAUSED` ticket stops both the first-response and resolution clocks. A policy can opt a metric out:

```json
{ "pauseBehavior": { "FIRST_RESPONSE": "CONTINUE", "RESOLUTION": "PAUSE" } }
```

Metrics left out default to `PAUSE`, so existing policies keep their behavior and digest. A `FIRST_RESPONSE` event is accepted while a ticket is paused.

### HTTP API Endpoints

- `GET /health` & `GET /api/v1/health`
- `GET /api/v1/policies`
- `POST /api/v1/sla/evaluate`
- `POST /api/v1/sla/batch`
- `POST /api/v1/sla/diff`
- `GET /docs` (Swagger UI, with request and response schemas generated from the Zod definitions)

### Docker

```bash
docker compose up --build
# Optional read-only MCP stdio container:
docker compose --profile mcp run --rm -i mcp
```

See [SLA_POLICY_NOTES.md](./SLA_POLICY_NOTES.md) regarding built-in illustrative calendars and escalation policies.
