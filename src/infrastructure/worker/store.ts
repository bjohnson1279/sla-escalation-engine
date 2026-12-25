import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { SlaMetric, TicketEvent } from '../../domain/types.js';

export const DELIVERY_STATUSES = ['pending', 'delivered', 'failed', 'skipped', 'canceled'] as const;

/**
 * - pending: waiting to be sent, or to be retried.
 * - delivered: the receiver answered 2xx.
 * - failed: every attempt failed.
 * - skipped: already too old when first noticed, so never sent.
 * - canceled: stopped applying before it was sent (e.g. a late event paused the clock).
 */
export type DeliveryStatus = (typeof DELIVERY_STATUSES)[number];

export interface TicketRecord {
  ticketId: string;
  policyId: string;
  nextCheckAt: number | null;
  lastError: string | null;
}

export interface Delivery {
  id: string;
  ticketId: string;
  milestoneId: string;
  status: DeliveryStatus;
  /** The exact JSON body, kept so that every attempt sends the same bytes. */
  payload: string;
  attempts: number;
  nextAttemptAt: number;
  lastError: string | null;
  createdAt: number;
  deliveredAt: number | null;
  /** For a reminder, the id of the escalation it repeats. */
  reminderOf: string | null;
  acknowledgedAt: number | null;
  acknowledgedBy: string | null;
}

export interface NewDelivery {
  ticketId: string;
  milestoneId: string;
  metric: SlaMetric;
  /** Identifies the resolution clock run it belongs to; it changes when a reopen resets the clock. */
  cycle: string;
  /** One delivery is created per ticket and key. */
  dedupeKey: string;
  status: 'pending' | 'skipped';
  payload: string;
  reminderOf?: string;
}

/** Each entry upgrades the database by one version. Never edit one that has been released. */
const MIGRATIONS = [
  `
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
  `,
  // Existing escalations count as acknowledged, so that upgrading doesn't send reminders
  // for all of them at once.
  `
  ALTER TABLE deliveries ADD COLUMN reminder_of TEXT REFERENCES deliveries (id);
  ALTER TABLE deliveries ADD COLUMN acknowledged_at INTEGER;
  ALTER TABLE deliveries ADD COLUMN acknowledged_by TEXT;
  UPDATE deliveries SET acknowledged_at = created_at;
  `,
  // When existing tickets were resolved isn't known, so their retention period starts now.
  `
  ALTER TABLE tickets ADD COLUMN resolved_at INTEGER;
  UPDATE tickets SET resolved_at = CAST(unixepoch('subsec') * 1000 AS INTEGER) WHERE resolved = 1;
  CREATE INDEX tickets_resolved ON tickets (resolved_at) WHERE resolved_at IS NOT NULL;
  CREATE INDEX deliveries_reminder_of ON deliveries (reminder_of);
  `,
];

const TICKET_COLUMNS =
  'ticket_id AS ticketId, policy_id AS policyId, next_check_at AS nextCheckAt, last_error AS lastError';
const DELIVERY_COLUMNS = `
  id, ticket_id AS ticketId, milestone_id AS milestoneId, status, payload, attempts,
  next_attempt_at AS nextAttemptAt, last_error AS lastError, created_at AS createdAt,
  delivered_at AS deliveredAt, reminder_of AS reminderOf, acknowledged_at AS acknowledgedAt,
  acknowledged_by AS acknowledgedBy`;

/** All of the worker's persistent state, in one SQLite file. Times are epoch milliseconds. */
export class WorkerStore {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    if (path !== ':memory:') {
      mkdirSync(dirname(path), { recursive: true });
    }
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    this.transaction(() => {
      const { user_version: version } = this.db.prepare('PRAGMA user_version').get() as {
        user_version: number;
      };
      if (version > MIGRATIONS.length) {
        throw new Error(
          `Worker database version ${version} is newer than this worker supports (${MIGRATIONS.length}).`,
        );
      }
      for (const migration of MIGRATIONS.slice(version)) {
        this.db.exec(migration);
      }
      this.db.exec(`PRAGMA user_version = ${MIGRATIONS.length}`);
    });
  }

  public close(): void {
    this.db.close();
  }

  public transaction<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  public getTicket(ticketId: string): TicketRecord | undefined {
    return this.db
      .prepare(`SELECT ${TICKET_COLUMNS} FROM tickets WHERE ticket_id = ?`)
      .get(ticketId) as TicketRecord | undefined;
  }

  public saveTicket(ticketId: string, policyId: string): void {
    this.db
      .prepare(
        `INSERT INTO tickets (ticket_id, policy_id) VALUES (?, ?)
         ON CONFLICT (ticket_id) DO UPDATE SET policy_id = excluded.policy_id`,
      )
      .run(ticketId, policyId);
  }

  /** Store events in delivery order. The first delivery of an eventKey wins. */
  public appendEvents(ticketId: string, events: readonly TicketEvent[]): number {
    const insert = this.db.prepare(
      'INSERT INTO ticket_events (ticket_id, event_key, body) VALUES (?, ?, ?) ON CONFLICT DO NOTHING',
    );
    const added = events.reduce(
      (count, event) =>
        count + Number(insert.run(ticketId, event.eventKey, JSON.stringify(event)).changes),
      0,
    );
    if (added > 0) {
      // Anything new restarts the retention period, even a reopen and resolve that arrive together.
      this.db.prepare('UPDATE tickets SET resolved_at = NULL WHERE ticket_id = ?').run(ticketId);
    }
    return added;
  }

  public listEvents(ticketId: string): TicketEvent[] {
    return this.db
      .prepare('SELECT body FROM ticket_events WHERE ticket_id = ? ORDER BY seq')
      .all(ticketId)
      .map((row) => JSON.parse(row.body as string) as TicketEvent);
  }

  public ticketsDue(now: number, limit: number): TicketRecord[] {
    return this.db
      .prepare(
        `SELECT ${TICKET_COLUMNS} FROM tickets WHERE next_check_at <= ? ORDER BY next_check_at LIMIT ?`,
      )
      .all(now, limit) as unknown as TicketRecord[];
  }

  public scheduleTicket(
    ticketId: string,
    nextCheckAt: number | null,
    resolved: boolean,
    now: number,
  ): void {
    this.db
      .prepare(
        `UPDATE tickets SET next_check_at = ?1, resolved = ?2, last_error = NULL,
           resolved_at = CASE WHEN ?2 = 1 THEN COALESCE(resolved_at, ?3) END
         WHERE ticket_id = ?4`,
      )
      .run(nextCheckAt, Number(resolved), now, ticketId);
  }

  /**
   * Permanently delete tickets, with their events and deliveries, that have been
   * resolved, without new events, since before the cutoff. A ticket with a check or a webhook still due is kept.
   */
  public deleteResolvedTickets(cutoff: number, limit: number): number {
    return this.transaction(() => {
      const rows = this.db
        .prepare(
          `SELECT ticket_id AS ticketId FROM tickets
           WHERE resolved_at < ? AND next_check_at IS NULL AND NOT EXISTS (
             SELECT 1 FROM deliveries
             WHERE deliveries.ticket_id = tickets.ticket_id AND deliveries.status = 'pending')
           ORDER BY resolved_at LIMIT ?`,
        )
        .all(cutoff, limit);
      const deletes = ['deliveries', 'ticket_events', 'tickets'].map((table) =>
        this.db.prepare(`DELETE FROM ${table} WHERE ticket_id = ?`),
      );
      for (const row of rows) {
        for (const statement of deletes) {
          statement.run(row.ticketId as string);
        }
      }
      return rows.length;
    });
  }

  public recordTicketError(ticketId: string, message: string): void {
    this.db
      .prepare('UPDATE tickets SET next_check_at = NULL, last_error = ? WHERE ticket_id = ?')
      .run(message, ticketId);
  }

  /** Check an open ticket now, or keep its schedule if it is due even earlier. */
  public checkTicketSoon(ticketId: string, now: number): void {
    this.db
      .prepare(
        `UPDATE tickets SET next_check_at = MIN(COALESCE(next_check_at, ?1), ?1)
         WHERE ticket_id = ?2 AND resolved = 0 AND last_error IS NULL`,
      )
      .run(now, ticketId);
  }

  /** Re-check every open ticket, for example because the policies may have changed. */
  public scheduleAllOpenTickets(now: number): void {
    this.db.prepare('UPDATE tickets SET next_check_at = ? WHERE resolved = 0').run(now);
  }

  /** Create a delivery unless the ticket already has one for this key. A canceled one is revived. */
  public recordDelivery(delivery: NewDelivery, now: number): void {
    this.db
      .prepare(
        `INSERT INTO deliveries
           (id, ticket_id, milestone_id, metric, cycle, dedupe_key, status, payload,
            reminder_of, next_attempt_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (ticket_id, dedupe_key) DO UPDATE SET
           status = excluded.status, payload = excluded.payload, attempts = 0,
           next_attempt_at = excluded.next_attempt_at, last_error = NULL,
           acknowledged_at = NULL, acknowledged_by = NULL
         WHERE deliveries.status = 'canceled'`,
      )
      .run(
        `msg_${randomUUID()}`,
        delivery.ticketId,
        delivery.milestoneId,
        delivery.metric,
        delivery.cycle,
        delivery.dedupeKey,
        delivery.status,
        delivery.payload,
        delivery.reminderOf ?? null,
        now,
        now,
      );
  }

  /**
   * Cancel unsent escalations whose milestone no longer applies. Those from an earlier
   * resolution clock run are kept: they were real, and are still worth sending.
   */
  public cancelObsolete(
    ticketId: string,
    resolutionCycle: string,
    currentKeys: ReadonlySet<string>,
  ): void {
    const rows = this.db
      .prepare(
        `SELECT id, dedupe_key AS dedupeKey FROM deliveries
         WHERE ticket_id = ? AND status = 'pending' AND reminder_of IS NULL
           AND (metric <> 'RESOLUTION' OR cycle = ?)`,
      )
      .all(ticketId, resolutionCycle);
    const cancel = this.db.prepare("UPDATE deliveries SET status = 'canceled' WHERE id = ?");
    for (const row of rows) {
      if (!currentKeys.has(row.dedupeKey as string)) {
        cancel.run(row.id as string);
      }
    }
  }

  /** An escalation followed by its reminders, oldest first. Canceled ones are left out. */
  public escalationThread(ticketId: string, dedupeKey: string): Delivery[] {
    return this.db
      .prepare(
        `SELECT ${DELIVERY_COLUMNS} FROM deliveries
         WHERE ticket_id = ?1 AND status <> 'canceled' AND (dedupe_key = ?2 OR reminder_of =
           (SELECT id FROM deliveries WHERE ticket_id = ?1 AND dedupe_key = ?2))
         ORDER BY rowid`,
      )
      .all(ticketId, dedupeKey) as unknown as Delivery[];
  }

  /** Cancel a ticket's unsent reminders, except those for one escalation. */
  public cancelReminders(ticketId: string, exceptEscalationId: string | null): void {
    this.db
      .prepare(
        `UPDATE deliveries SET status = 'canceled'
         WHERE ticket_id = ? AND status = 'pending' AND reminder_of IS NOT NULL AND reminder_of IS NOT ?`,
      )
      .run(ticketId, exceptEscalationId);
  }

  /** Acknowledge every escalation of a ticket so far. Returns how many were still open. */
  public acknowledge(ticketId: string, by: string | null, now: number): number {
    const result = this.db
      .prepare(
        `UPDATE deliveries SET acknowledged_at = ?, acknowledged_by = ?
         WHERE ticket_id = ? AND reminder_of IS NULL AND status <> 'canceled' AND acknowledged_at IS NULL`,
      )
      .run(now, by, ticketId);
    return Number(result.changes);
  }

  /**
   * Take due deliveries and hide them until the lease ends. If the process dies while
   * sending, they become due again, so a webhook can arrive twice but is never lost.
   *
   * Only those for `target` are taken. Null takes the rest: those whose notify target isn't
   * in `ownTargets`, or that have none.
   */
  public claimDeliveries(
    now: number,
    leaseMs: number,
    limit: number,
    target: string | null = null,
    ownTargets: readonly string[] = [],
  ): Delivery[] {
    return this.db
      .prepare(
        `UPDATE deliveries SET attempts = attempts + 1, next_attempt_at = ?1
         WHERE id IN (
           SELECT id FROM deliveries WHERE status = 'pending' AND next_attempt_at <= ?2
             AND (SELECT value FROM json_each(?4)
                  WHERE value = json_extract(payload, '$.data.milestone.notifyTarget')) IS ?5
           ORDER BY next_attempt_at LIMIT ?3)
         RETURNING ${DELIVERY_COLUMNS}`,
      )
      .all(now + leaseMs, now, limit, JSON.stringify(ownTargets), target) as unknown as Delivery[];
  }

  public markDelivered(id: string, now: number): void {
    this.db
      .prepare(
        "UPDATE deliveries SET status = 'delivered', delivered_at = ?, last_error = NULL WHERE id = ?",
      )
      .run(now, id);
  }

  /** Record a failed attempt. With no retry time left the delivery is marked failed. */
  public markAttemptFailed(id: string, error: string, retryAt: number | null): void {
    this.db
      .prepare(
        `UPDATE deliveries SET last_error = ?, status = ?, next_attempt_at = COALESCE(?, next_attempt_at)
         WHERE id = ? AND status = 'pending'`,
      )
      .run(error, retryAt === null ? 'failed' : 'pending', retryAt, id);
  }

  /** Send a failed or skipped delivery again. Returns false when it is in another state. */
  public retryDelivery(id: string, now: number): boolean {
    const result = this.db
      .prepare(
        `UPDATE deliveries SET status = 'pending', attempts = 0, next_attempt_at = ?
         WHERE id = ? AND status IN ('failed', 'skipped')`,
      )
      .run(now, id);
    return result.changes > 0;
  }

  public countDeliveries(): Map<DeliveryStatus, number> {
    const rows = this.db.prepare('SELECT status, COUNT(*) AS n FROM deliveries GROUP BY status').all();
    return new Map(rows.map((row) => [row.status as DeliveryStatus, row.n as number]));
  }

  /** When the oldest delivery still waiting was created. */
  public oldestPendingDelivery(): number | null {
    const row = this.db
      .prepare("SELECT MIN(created_at) AS at FROM deliveries WHERE status = 'pending'")
      .get();
    return row?.at as number | null;
  }

  /** The earliest scheduled ticket check, which may be in the past or the future. */
  public earliestCheck(): number | null {
    const row = this.db
      .prepare('SELECT MIN(next_check_at) AS at FROM tickets WHERE next_check_at IS NOT NULL')
      .get();
    return row?.at as number | null;
  }

  public countTicketErrors(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM tickets WHERE last_error IS NOT NULL').get();
    return row?.n as number;
  }

  public getDelivery(id: string): Delivery | undefined {
    return this.db.prepare(`SELECT ${DELIVERY_COLUMNS} FROM deliveries WHERE id = ?`).get(id) as
      | Delivery
      | undefined;
  }

  /** Newest first. */
  public listDeliveries(filter: {
    ticketId?: string;
    status?: DeliveryStatus;
    limit: number;
  }): Delivery[] {
    return this.db
      .prepare(
        `SELECT ${DELIVERY_COLUMNS} FROM deliveries
         WHERE (?1 IS NULL OR ticket_id = ?1) AND (?2 IS NULL OR status = ?2)
         ORDER BY created_at DESC, rowid DESC LIMIT ?3`,
      )
      .all(filter.ticketId ?? null, filter.status ?? null, filter.limit) as unknown as Delivery[];
  }
}
