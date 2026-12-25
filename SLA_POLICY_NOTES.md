# SLA Policy Notes

> **Important:** All default business-hours calendars, holiday lists, pause reason lists, and multi-tier escalation milestones shipped in `src/domain/default-policies.ts` are **illustrative engineering models** provided for testing, demos, and reference integration.

## Key Engineering Principles

1. **Data-Driven Configuration Only:**
   The domain evaluators (`BusinessClock`, `SlaStateMachine`, and `EscalationEngine`) contain **zero hardcoded customer-tier, priority, or contract branches**. Every business window, IANA timezone, holiday/blackout exclusion, pause reason, and escalation milestone is injected via `SlaPolicyConfig`.

2. **Illustrative Built-in Policies:**
   - `standard-us-business`: Mon–Fri `09:00–17:00` `America/New_York`, sample US holidays from recurring rules, 1h/2h first-response warning/breach and 6h/8h resolution warning/breach.
   - `enterprise-24x7-critical`: 24x7 `UTC` continuous operations, 15m/30m first-response and 3h/4h resolution thresholds.
   - `eu-london-business`: Mon–Fri `08:30–17:30` `Europe/London`, England and Wales bank holidays from recurring rules, 1.5h/3h first-response and 7h/9h resolution thresholds.

3. **Production Usage:**
   Before deploying against real customer contracts or regulatory SLAs, supply authoritative `SlaPolicyConfig` definitions (and verified regional holiday/blackout calendars) from your policy store or inline API/library payloads. Every evaluation embeds a deterministic SHA-256 `policyDigest` so historical decisions remain auditable and reproducible.
