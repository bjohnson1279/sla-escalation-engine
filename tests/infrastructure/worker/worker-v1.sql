-- A database written by the first released version of the worker.
CREATE TABLE tickets (
    ticket_id TEXT PRIMARY KEY,
    policy_id TEXT NOT NULL,
    next_check_at INTEGER,
    last_error TEXT,
    resolved INTEGER NOT NULL DEFAULT 0
  ) STRICT;
CREATE INDEX tickets_due ON tickets (next_check_at) WHERE next_check_at IS NOT NULL;
CREATE TABLE ticket_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    ticket_id TEXT NOT NULL REFERENCES tickets (ticket_id),
    event_key TEXT NOT NULL,
    body TEXT NOT NULL,
    UNIQUE (ticket_id, event_key)
  ) STRICT;
CREATE TABLE deliveries (
    id TEXT PRIMARY KEY,
    ticket_id TEXT NOT NULL REFERENCES tickets (ticket_id),
    milestone_id TEXT NOT NULL,
    metric TEXT NOT NULL,
    cycle TEXT NOT NULL,
    dedupe_key TEXT NOT NULL,
    status TEXT NOT NULL,
    payload TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at INTEGER NOT NULL,
    last_error TEXT,
    created_at INTEGER NOT NULL,
    delivered_at INTEGER,
    UNIQUE (ticket_id, dedupe_key)
  ) STRICT;
CREATE INDEX deliveries_due ON deliveries (next_attempt_at) WHERE status = 'pending';
CREATE INDEX deliveries_by_status ON deliveries (status, created_at);
INSERT INTO tickets (ticket_id, policy_id, next_check_at, last_error, resolved) VALUES ('T1', 'standard-us-business', 1773676800000, NULL, 0);
INSERT INTO ticket_events (seq, ticket_id, event_key, body) VALUES (1, 'T1', 'OPENED-1', '{"eventKey":"OPENED-1","type":"OPENED","timestamp":"2026-03-16T14:00:00.000Z"}');
INSERT INTO deliveries (id, ticket_id, milestone_id, metric, cycle, dedupe_key, status, payload, attempts, next_attempt_at, last_error, created_at, delivered_at) VALUES ('msg_e06ee95c-9ca0-4a90-8bd8-2640f72236a0', 'T1', 'fr-warn-60', 'FIRST_RESPONSE', '', '["fr-warn-60","WARNING",60,""]', 'delivered', '{"type":"sla.milestone.triggered","timestamp":"2026-03-16T15:00:00.000Z","data":{"ticketId":"T1","policyId":"standard-us-business","policyVersion":"2026.1","policyDigest":"2461743736a3f7b6fa610bd68b9376a08d16351f88a0b9dabafa167301cf8a81","evaluationId":"3721b9bdc19c1dd31bb9a7cf100d488f88cc2fb2708b9a03f7e8d29591eefc90","evaluatedAtUtc":"2026-03-16T15:00:00.000Z","currentState":"OPEN","currentPriority":null,"slaStatus":"WARNING","milestone":{"milestoneId":"fr-warn-60","name":"First Response Warning (1h)","metric":"FIRST_RESPONSE","severity":"WARNING","escalationTier":1,"thresholdBusinessMinutes":60,"elapsedBusinessMinutesAtEvaluation":60,"triggeredAtUtc":"2026-03-16T15:00:00.000Z","notifyTarget":"support-tier-1-lead"}}}', 1, 1773673260000, NULL, 1773673200000, 1773673200000);
PRAGMA user_version = 1;
