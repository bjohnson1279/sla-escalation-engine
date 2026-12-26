# sla-escalation-engine

Pure, deterministic, stateless SLA and business-hours escalation engine built with TypeScript, Domain-Driven Design (DDD), strict TDD, Fastify REST API (`/api/v1` + OpenAPI `/docs`), and a read-only Model Context Protocol (MCP) `stdio` server.

## Architecture

- **`src/domain/`**: Zero I/O, timer, HTTP, database, or filesystem imports.
  - `BusinessClock`: Exact business-minute calculations across IANA timezones (`luxon`), DST spring-forward/fall-back transitions, per-weekday windows, and holiday/blackout dates.
  - `SlaStateMachine`: Ticket lifecycle transition validation in timestamp order (`OPENED`, `ASSIGNED`, `PAUSED`, `RESUMED`, `FIRST_RESPONSE`, `RESOLVED`, `REOPENED`, `PRIORITY_CHANGED`), explicit UTC ISO-8601 enforcement (rejects offset-less strings), and idempotent `eventKey` deduplication.
  - `EscalationEngine`: Data-driven multi-tier warning/breach evaluation, itemized `AuditEntry[]` traces, SHA-256 `evaluationId` & `policyDigest`, and retroactive policy `diff()`.
- **`src/application/`**: Use cases (`EvaluateSlaUseCase`, `EvaluateBatchSlaUseCase`, `DiffSlaPoliciesUseCase`) and Zod schemas.
- **`src/infrastructure/http/`**: Fastify REST API with `@fastify/swagger` + `@fastify/swagger-ui` (`/docs`) and RFC 7807 (`application/problem+json`) error responses (`400` validation, `422` domain invariant/transition errors).
- **`src/infrastructure/mcp/`**: Read-only MCP `stdio` server exposing `list_sla_policies`, `evaluate_sla_status`, and `diff_sla_scenarios`.
- **`src/infrastructure/worker/`**: Optional separate process that stores ticket events and sends a signed webhook when a milestone triggers. It is the only part that keeps state.

## Quick Start

```bash
npm install
npm run typecheck
npm run lint
npm test                # or npm run test:coverage, which CI uses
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

### Event feeds

Events can arrive in any order: they are deduplicated by `eventKey` (first delivery wins) and replayed by timestamp. `ASSIGNED` is accepted at any point after `OPENED`, and only the first `FIRST_RESPONSE` counts. The audit trace records what happened as `EVENT_DEDUPLICATED`, `EVENT_REORDERED` and `EVENT_IGNORED`. Sequences that make no sense even in time order, such as `RESUMED` on a ticket that isn't paused, are still rejected with a 422.

`evaluationId` hashes the events as delivered, so the same events in a different order get a different ID.

In `/sla/diff`, tickets that can't be evaluated are listed in `failedTickets` and left out of the counts. `comparedTickets` is the number that were compared.

### Per-metric pause behavior

By default a `PAUSED` ticket stops both the first-response and resolution clocks. A policy can opt a metric out:

```json
{ "pauseBehavior": { "FIRST_RESPONSE": "CONTINUE", "RESOLUTION": "PAUSE" } }
```

Metrics left out default to `PAUSE`, so existing policies keep their behavior and digest. A `FIRST_RESPONSE` event is accepted while a ticket is paused.

### Priorities

A policy can set different milestones per priority in `priorityMilestones`. Tickets without a priority use `milestones`.

```json
{
  "milestones": [{ "id": "res-breach", "name": "Resolution (8h)", "metric": "RESOLUTION", "severity": "BREACH", "thresholdBusinessMinutes": 480, "escalationTier": 2 }],
  "priorityMilestones": {
    "P1": [{ "id": "res-breach", "name": "P1 resolution (2h)", "metric": "RESOLUTION", "severity": "BREACH", "thresholdBusinessMinutes": 120, "escalationTier": 3 }]
  }
}
```

Set the starting `priority` on the `OPENED` event and change it with a `PRIORITY_CHANGED` event.

- New targets count from when the clock started, not from the change, so raising a priority can breach immediately. `triggeredAtUtc` is then the time of the change.
- A metric that has already stopped keeps the priority it stopped under. Raising the priority after a first response does not re-judge that response. `metricClocks[].targetPriority` shows which one applies.
- Lowering a priority applies the longer targets, so a breach of the earlier, shorter ones is no longer reported.
- A priority the policy doesn't define is rejected with a 422. If the policy has no `priorityMilestones`, priorities are recorded but change nothing.

The calendar and pause settings are the same for every priority in a policy.

### Reopened tickets

By default the resolution clock continues from where it stopped. Set `"reopenBehavior": "RESET"` to restart it from zero on each `REOPENED`; the earlier cycle's resolution milestones are then no longer reported. The first-response clock never restarts.

### Holidays and special hours

List one-off closures in `holidays`, and yearly ones in `holidayRules` so a calendar never runs out of dates. `specialHours` replaces the hours of a single date, for example an early close:

```json
{
  "holidays": ["2027-06-14"],
  "holidayRules": [
    { "type": "FIXED_DATE", "name": "Christmas Day", "month": 12, "day": 25, "weekendObservance": "NEXT_WEEKDAY" },
    { "type": "NTH_WEEKDAY", "name": "Thanksgiving Day", "month": 11, "weekday": "THU", "nth": 4 },
    { "type": "EASTER", "name": "Good Friday", "offsetDays": -2 }
  ],
  "specialHours": [{ "date": "2026-12-24", "windows": [{ "start": "09:00", "end": "12:00" }] }]
}
```

`weekendObservance` moves a holiday that falls on a weekend: `NEAREST_WEEKDAY` (US convention) or `NEXT_WEEKDAY` (UK substitute days). Use `"nth": -1` for the last weekday of a month. `specialHours` also overrides a rule-based holiday on that date.

### HTTP API Endpoints

- `GET /health` & `GET /api/v1/health`
- `GET /api/v1/policies`
- `POST /api/v1/sla/evaluate`
- `POST /api/v1/sla/batch`
- `POST /api/v1/sla/diff`
- `GET /metrics` (Prometheus format)
- `GET /docs` (Swagger UI, with request and response schemas generated from the Zod definitions)

#### Authentication

The server won't start without API keys. Give each caller its own, as `name:key` pairs with keys of at least 24 characters:

```bash
KEY="$(openssl rand -hex 32)"
API_KEYS="helpdesk:$KEY" npm start

curl http://127.0.0.1:3000/api/v1/policies -H "authorization: Bearer $KEY"
```

A missing or unknown key gets a 401. To replace a key without downtime, list the old and new ones under the same name (`helpdesk:old,helpdesk:new`), move the caller over, then drop the old one. Changes need a restart. Both `/health` endpoints and `/docs` stay open; they show nothing about tickets.

For local use, `API_AUTH=off npm start` runs without keys. The server speaks plain HTTP, so put TLS in front of it before exposing it. When embedding, pass `apiKeys` to `buildApp`; without it the API is open.

#### Rate limits

| Variable | Default | |
| --- | --- | --- |
| `RATE_LIMIT_PER_MINUTE` | 300 | Requests per caller, per route |
| `BULK_RATE_LIMIT_PER_MINUTE` | 30 | The same for `/sla/batch` and `/sla/diff` |

Callers are counted by key name, and requests without a valid key by IP address. Going over returns a 429 with a `retry-after` header. Counts are in memory, so several instances each allow the full limit. Behind a proxy, all callers without a valid key share the proxy's address.

#### Request limits

Evaluation is synchronous, so the API and MCP server cap the work in one request. Going over returns a 422 with code `REQUEST_LIMIT_EXCEEDED`; in a batch or diff, a single over-long ticket fails on its own.

| Limit | Default |
| --- | --- |
| `maxTickets` per batch or diff | 1,000 |
| `maxTicketSpanDays` from first event to `asOfUtc` | 3,660 |
| `maxTotalTicketDays` over all tickets | 100,000 |
| `maxMilestones` per inline policy, over all priorities | 100 |
| `maxHolidayRules` per inline policy | 100 |
| `maxWindowsPerDay` per inline policy | 24 |

Override them with `buildApp({ limits: { maxTickets: 5000 } })`. Direct library calls are not limited.

### Escalation worker

The engine only answers questions; the worker acts on the answers. Send it ticket events, and it sends one signed webhook for each warning or breach when it comes due.

```bash
export WEBHOOK_URL=https://example.com/hooks/sla
export WEBHOOK_SECRET="whsec_$(openssl rand -base64 32)"
export WORKER_API_TOKEN="$(openssl rand -hex 32)"
npm run build && npm run worker

curl -X POST http://127.0.0.1:3100/api/v1/tickets/TKT-1001/events \
  -H "authorization: Bearer $WORKER_API_TOKEN" -H 'content-type: application/json' \
  -d '{"policyId":"standard-us-business","events":[{"eventKey":"evt-1","type":"OPENED","timestamp":"2026-03-16T14:00:00Z"}]}'
```

| Endpoint | Purpose |
| --- | --- |
| `POST /api/v1/tickets/:ticketId/events` | Add events. `policyId` is required the first time; sending another later switches the policy. Safe to repeat. |
| `GET /api/v1/tickets/:ticketId` | Current evaluation, next check time and deliveries |
| `POST /api/v1/tickets/:ticketId/acknowledge` | Stop reminders. The body is optional: `{"by":"dana"}` |
| `GET /api/v1/deliveries?status=failed` | Deliveries, newest first. Also filters by `ticketId`; `limit` defaults to 100 |
| `POST /api/v1/deliveries/:id/retry` | Send a `failed` or `skipped` delivery again |
| `GET /metrics` | See [Metrics](#metrics) |
| `GET /health` | No token needed |

If a batch of events makes no sense for the ticket, for example `RESUMED` arriving before its `PAUSED`, the whole batch is rejected with a 422 and nothing is stored. Send it again once the missing event has been delivered.

**Webhooks** follow the [Standard Webhooks](https://www.standardwebhooks.com) spec (`webhook-id`, `webhook-timestamp` and `webhook-signature` headers), so receivers can verify them with an existing library. `data.milestone` holds the milestone, including its `notifyTarget`:

```json
{
  "type": "sla.milestone.triggered",
  "timestamp": "2026-03-16T15:00:00.000Z",
  "data": {
    "ticketId": "TKT-1001",
    "policyId": "standard-us-business",
    "slaStatus": "WARNING",
    "milestone": { "milestoneId": "fr-warn-60", "severity": "WARNING", "escalationTier": 1, "notifyTarget": "support-tier-1-lead" }
  }
}
```

(Some fields are left out here.) What receivers can rely on:

- Any 2xx response counts as delivered. Anything else, redirects included, is retried 9 times over about 16 hours and then marked `failed`.
- A webhook can arrive more than once, for example after a crash, always with the same `webhook-id`. Use it to ignore repeats. Order is not guaranteed.
- Each milestone is sent once per ticket, not counting reminders. With `"reopenBehavior": "RESET"`, resolution milestones can be sent again after a reopen.
- An unsent webhook is canceled if a late event means its milestone no longer applies. One that was already sent is not retracted.
- Milestones that triggered more than 24 hours before the worker first noticed them are recorded as `skipped`, so importing old tickets doesn't send a flood.

**Targets** can each have their own receiver. Set `WORKER_TARGETS_FILE` to a JSON file keyed by `notifyTarget`:

```json
{
  "support-tier-1-lead": { "url": "https://example.com/hooks/tier-1", "secret": "whsec_..." },
  "support-director-escalation": { "url": "https://example.com/hooks/director", "secret": "whsec_..." }
}
```

- Any other target, and a milestone without one, goes to `WEBHOOK_URL`, or `SLACK_WEBHOOK_URL`. A webhook goes to one place, never both.
- Each target, except Slack ones, needs its own `secret`, so that one receiver can't forge webhooks to another. The file holds secrets: keep it out of git.
- A receiver that is slow or down doesn't delay the others.
- The file is read at startup. Webhooks still waiting or being retried then go to the new URL.
- The worker logs a warning at startup for a name that no policy uses, which is usually a typo.

**Slack** needs no receiver of your own. [Create an incoming webhook](https://docs.slack.dev/messaging/sending-messages-using-incoming-webhooks/) for the channel, then either set `SLACK_WEBHOOK_URL` instead of `WEBHOOK_URL` and `WEBHOOK_SECRET`, or give a target the type `slack`:

```json
{ "support-tier-1-lead": { "type": "slack", "url": "https://hooks.slack.com/services/..." } }
```

- A message shows the ticket, the milestone, the business time used, the tier, the priority and the target. Times appear in each reader's own time zone.
- Slack URLs have no signing secret. Anyone with the URL can post to the channel, so keep it out of git.
- The worker sends one message a second per target, which is Slack's limit for a channel, and waits longer when Slack asks it to.
- Slack can't ignore repeats, so in rare cases, such as a timeout or a crash, a message appears twice.
- Acknowledging from Slack isn't supported; use the worker's API.

**Reminders** repeat an escalation that nobody has acknowledged. They have the type `sla.milestone.reminder` and add `data.reminder`, with the `escalationId` (the original `webhook-id`) and the `number` of the reminder.

- One is sent every 60 business minutes, on the policy's calendar, so a 9-to-5 ticket stays quiet overnight. They stop after 5.
- Only a ticket's most serious open escalation is repeated: a breach takes over from its warning, and has its own 5.
- Acknowledging covers every escalation of the ticket so far. A later milestone is sent, and repeated, as usual.
- They also stop when the metric does, for example on a first response, and wait while its clock is paused. Assigning a ticket doesn't stop them.
- They follow a delivered webhook. One that `failed` or was `skipped` isn't repeated unless you retry it.

| Variable | Default | |
| --- | --- | --- |
| `WEBHOOK_URL`, `WEBHOOK_SECRET` | required, unless `SLACK_WEBHOOK_URL` is set | Where to send by default, and the signing secret (`whsec_` plus 24-64 base64-encoded bytes) |
| `SLACK_WEBHOOK_URL` | none | Send to this Slack channel by default instead |
| `JIRA_CONFIG_FILE`, `JIRA_WEBHOOK_SECRET` | none | Take events from [Jira](#jira). The secret needs at least 16 characters |
| `WORKER_TARGETS_FILE` | none | JSON file of notify targets with their own URL |
| `WORKER_API_TOKEN` | required | Bearer token for the worker's API, at least 24 characters |
| `WORKER_POLICIES_FILE` | built-in policies | JSON array of policies |
| `WORKER_DB_PATH` | `./data/worker.db` | SQLite file; keep it on a local disk that persists |
| `WORKER_HOST`, `WORKER_PORT` | `127.0.0.1`, `3100` | |
| `WORKER_POLL_MS` | `1000` | How often to look for due work |
| `WORKER_REMINDER_MINUTES` | `60` | Business minutes between reminders; `0` turns them off |
| `WORKER_REMINDER_LIMIT` | `5` | Reminders per escalation |
| `WORKER_RETENTION_DAYS` | `90` | Days to keep a ticket after it is resolved; `0` keeps everything |
| `WORKER_MAX_LATE_HOURS` | `24` | Age after which a newly noticed milestone is `skipped` |

Run one worker per database. Storage is SQLite through Node's built-in `node:sqlite`, which needs Node 22.13 or later and prints an experimental warning on Node 22.

**Cleanup** runs hourly and permanently deletes tickets, with their events and deliveries, once they have been resolved, with no new events, for `WORKER_RETENTION_DAYS`. The time counts from when the worker received the last event, so importing old tickets doesn't delete them at once. Open tickets are never deleted, and neither is one with a webhook still being sent. To reopen a deleted ticket, send its full history again with a `policyId`. SQLite reuses the freed space, so the file stops growing but doesn't shrink; run `VACUUM` on it with the worker stopped to shrink it.

### Jira

The worker can take its events straight from Jira Cloud, including Jira Service Management. Each webhook Jira sends becomes the matching ticket events, and the issue key becomes the ticket ID.

1. Describe your projects and statuses in a JSON file, and set `JIRA_CONFIG_FILE` to its path:

   ```json
   {
     "projects": { "SUP": "standard-us-business" },
     "pausedStatuses": { "Waiting for customer": "WAITING_ON_CUSTOMER", "Pending": "PENDING_VENDOR" },
     "resolvedStatuses": ["Resolved", "Closed", "Done", "Canceled"],
     "priorities": { "Highest": "P1", "High": "P2" }
   }
   ```

   `projects` maps project keys to policies, `pausedStatuses` maps statuses to pause reasons, and `priorities` maps Jira's names to the policy's. Issues in other projects are ignored.
2. Set `JIRA_WEBHOOK_SECRET` to a random value, for example from `openssl rand -hex 32`.
3. In Jira, a site admin creates a webhook under **System > WebHooks** with the URL `https://<your host>/jira/webhook`, the same secret, and these events: issue **created**, **updated** and **deleted**, and comment **created**.

Jira needs a public HTTPS address with a valid certificate, so put a reverse proxy in front of the worker. Expose only `/jira/webhook`, not the rest of the worker's API.

| In Jira | In the SLA |
| --- | --- |
| Issue created | The clocks start, at the issue's creation time |
| Moved to a status in `pausedStatuses`, or out of it | Paused, or resumed |
| Moved to a status in `resolvedStatuses`, or that Jira itself counts as done | Resolved |
| Moved out of such a status | Reopened |
| Priority changed | Priority changed |
| First public comment by an agent | First response |
| Issue deleted, or moved to another key | Resolved under the old key |

What to know before relying on it:

- **First response** is a comment by someone other than the reporter. Internal notes, portal customers and apps don't count. Jira has been [reported](https://community.developer.atlassian.com/t/jira-webhooks-arrive-with-incorrect-jsdpublic/37074) to sometimes mark internal notes as public in webhooks, which would stop the first-response clock early.
- **Issues that already existed** are picked up at their next change, not all at once. Their earlier history is unknown: they count from creation, without past pauses. One that is paused or resolved at that point counts as such since its creation.
- **Out of order or lost webhooks:** one that arrives before an earlier one gets a 409, so that Jira sends it again 5 to 15 minutes later. If an earlier one never arrives, the ticket is brought to the status Jira reports from the second retry on.
- A priority that the policy doesn't define is ignored, with a warning in the log.

### Metrics

The API and the worker both serve `GET /metrics` in the Prometheus text format. It needs the same bearer token as their other endpoints:

```yaml
scrape_configs:
  - job_name: sla-api
    authorization: { credentials_file: /etc/prometheus/sla-api-key }
    static_configs: [{ targets: ['sla-api:3000'] }]
```

Both report `http_request_duration_seconds` (labels `method`, `route` and `status_code`) and Node's process metrics, such as `nodejs_eventloop_lag_p99_seconds`. No ticket IDs or caller names appear in any of them. The worker adds:

| Metric | Alert when |
| --- | --- |
| `sla_worker_deliveries{status}` | `status="failed"` rises: those webhooks won't be sent unless retried by hand |
| `sla_worker_oldest_pending_delivery_age_seconds` | it keeps growing: the receiver is down |
| `sla_worker_check_lag_seconds` | it stays above a few seconds: escalations are late |
| `sla_worker_ticket_errors` | it is above 0: those tickets are not being checked, often because their policy was removed |
| `sla_worker_webhook_attempts_total{target,outcome}` | the share of `retry` is high for a `target`; `(default)` is `WEBHOOK_URL` or `SLACK_WEBHOOK_URL` |

### Docker

```bash
API_KEYS="helpdesk:$(openssl rand -hex 32)" docker compose up --build
# Optional read-only MCP stdio container:
docker compose --profile mcp run --rm -i mcp
# Optional escalation worker (set the three variables above first):
docker compose --profile worker up --build worker
```

`npm run test:docker` builds the image and checks the API, the worker and the MCP server in it, in containers of its own. CI runs it on every pull request.

See [SLA_POLICY_NOTES.md](./SLA_POLICY_NOTES.md) regarding built-in illustrative calendars and escalation policies.
