import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Webhook } from 'standardwebhooks';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EvaluateSlaUseCase } from '../../../src/application/evaluate-sla.use-case.js';
import {
  DEFAULT_POLICIES,
  STANDARD_US_BUSINESS_POLICY,
} from '../../../src/domain/default-policies.js';
import type { SlaPolicyConfig, TicketEvent } from '../../../src/domain/types.js';
import { buildWorkerApi } from '../../../src/infrastructure/worker/api.js';
import {
  defaultTarget,
  findUnusedTargets,
  loadConfig,
  loadPolicies,
  loadTargets,
} from '../../../src/infrastructure/worker/config.js';
import {
  DELIVERY_LEASE_MS,
  EscalationWorker,
  RETRY_DELAYS_MS,
  type ReminderOptions,
} from '../../../src/infrastructure/worker/escalation-worker.js';
import { startLoop } from '../../../src/infrastructure/worker/loop.js';
import { createMetricsRegistry } from '../../../src/infrastructure/http/metrics.js';
import { registerWorkerMetrics } from '../../../src/infrastructure/worker/metrics.js';
import { buildSlackMessage, createSlackSender } from '../../../src/infrastructure/worker/slack.js';
import { WorkerStore } from '../../../src/infrastructure/worker/store.js';
import {
  createWebhookSender,
  type SendResult,
  type WebhookSender,
} from '../../../src/infrastructure/worker/webhook.js';

const HOUR = 3_600_000;
const SECRET = `whsec_${Buffer.alloc(32, 7).toString('base64')}`;
const TOKEN = 'test-token-that-is-long-enough';
const POLICY = 'standard-us-business';
/** Monday 10:00 in New York, one hour into the business day. */
const OPENED_AT = Date.parse('2026-03-16T14:00:00Z');

const RESET_POLICY: SlaPolicyConfig = {
  ...STANDARD_US_BUSINESS_POLICY,
  id: 'reset',
  reopenBehavior: 'RESET',
};
const PRIORITY_POLICY: SlaPolicyConfig = {
  ...STANDARD_US_BUSINESS_POLICY,
  id: 'priority',
  priorityMilestones: {
    P1: STANDARD_US_BUSINESS_POLICY.milestones.map((m) => ({
      ...m,
      thresholdBusinessMinutes: m.thresholdBusinessMinutes / 2,
    })),
  },
};

let dir: string;
let dbPath: string;
let now: number;
let sent: { id: string; body: any }[];
let respond: () => SendResult;
let store: WorkerStore;
let worker: EscalationWorker;
let registry: ReturnType<typeof createMetricsRegistry>;

const event = (type: string, atMs: number, extra: object = {}): TicketEvent =>
  ({ eventKey: `${type}-${atMs}`, type, timestamp: new Date(atMs).toISOString(), ...extra }) as TicketEvent;

function start(
  policies: readonly SlaPolicyConfig[] = [...DEFAULT_POLICIES, RESET_POLICY, PRIORITY_POLICY],
  reminders?: ReminderOptions,
  retentionMs?: number,
  targets?: ReadonlyMap<string, WebhookSender>,
) {
  store = new WorkerStore(dbPath);
  registry = createMetricsRegistry();
  worker = new EscalationWorker({
    store,
    onAttempt: registerWorkerMetrics(registry, store, [null, ...(targets?.keys() ?? [])], () => now),
    engine: new EvaluateSlaUseCase(policies),
    logger: { info() {}, warn() {}, error() {} },
    maxLateMs: 24 * HOUR,
    ...(reminders && { reminders }),
    ...(retentionMs !== undefined && { retentionMs }),
    ...(targets && { targets }),
    now: () => now,
    send: async (id, body) => {
      sent.push({ id, body: JSON.parse(body) });
      return respond();
    },
  });
}

async function runAt(ms: number): Promise<void> {
  now = ms;
  while (worker.checkDueTickets());
  while (await worker.deliverDue());
}

const sentMilestones = () => sent.map((s) => s.body.data.milestone.milestoneId);
const statuses = (ticketId = 'T1') =>
  Object.fromEntries(
    store.listDeliveries({ ticketId, limit: 100 }).map((d) => [d.milestoneId, d.status]),
  );

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sla-worker-'));
  dbPath = join(dir, 'nested', 'worker.db');
  now = OPENED_AT;
  sent = [];
  respond = () => ({ ok: true });
  start();
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('milestone scheduling', () => {
  it('sends each milestone once, at the moment it comes due', async () => {
    worker.ingest('T1', POLICY, [event('OPENED', OPENED_AT)]);
    expect(store.getTicket('T1')?.nextCheckAt).toBe(OPENED_AT + HOUR);

    await runAt(OPENED_AT + HOUR - 1);
    expect(sent).toEqual([]);

    await runAt(OPENED_AT + HOUR);
    expect(sentMilestones()).toEqual(['fr-warn-60']);
    expect(sent[0]!.body).toMatchObject({
      type: 'sla.milestone.triggered',
      timestamp: '2026-03-16T15:00:00.000Z',
      data: {
        ticketId: 'T1',
        policyId: POLICY,
        slaStatus: 'WARNING',
        milestone: { severity: 'WARNING', notifyTarget: 'support-tier-1-lead' },
      },
    });

    await runAt(OPENED_AT + HOUR + 1);
    expect(sent).toHaveLength(1);
    await runAt(OPENED_AT + 2 * HOUR);
    expect(sentMilestones()).toEqual(['fr-warn-60', 'fr-breach-120']);
  });

  it('stops checking a paused ticket and moves the deadline on resume', async () => {
    worker.ingest('T1', POLICY, [event('OPENED', OPENED_AT)]);
    now = OPENED_AT + HOUR / 2;
    worker.ingest('T1', undefined, [event('PAUSED', now, { reason: 'WAITING_ON_CUSTOMER' })]);
    expect(store.getTicket('T1')?.nextCheckAt).toBeNull();

    await runAt(OPENED_AT + 3 * HOUR);
    expect(sent).toEqual([]);
    worker.ingest('T1', undefined, [event('RESUMED', now)]);
    expect(store.getTicket('T1')?.nextCheckAt).toBe(OPENED_AT + 3.5 * HOUR);
  });

  it('cancels an unsent webhook that a late event makes wrong, and revives it if it applies again', async () => {
    respond = () => ({ ok: false, error: 'HTTP 500' });
    worker.ingest('T1', POLICY, [event('OPENED', OPENED_AT)]);
    await runAt(OPENED_AT + HOUR);
    expect(statuses()).toEqual({ 'fr-warn-60': 'pending' });

    worker.ingest('T1', undefined, [
      event('PAUSED', OPENED_AT + HOUR / 2, { reason: 'WAITING_ON_CUSTOMER' }),
    ]);
    expect(statuses()).toEqual({ 'fr-warn-60': 'canceled' });

    respond = () => ({ ok: true });
    worker.ingest('T1', undefined, [event('RESUMED', now)]);
    await runAt(OPENED_AT + 1.5 * HOUR);
    expect(statuses()).toEqual({ 'fr-warn-60': 'delivered' });
    expect(new Set(sent.map((s) => s.id)).size).toBe(1);
  });

  it('sends resolution milestones again only when a reopen resets the clock', async () => {
    const DAY = 24 * HOUR;
    const events = [
      event('OPENED', OPENED_AT),
      event('FIRST_RESPONSE', OPENED_AT + 1),
      event('RESOLVED', OPENED_AT + 6.5 * HOUR),
      event('REOPENED', OPENED_AT + DAY),
    ];
    for (const [ticketId, policyId] of [['T1', POLICY], ['T2', 'reset']] as const) {
      for (const e of events) {
        now = Date.parse(e.timestamp);
        worker.ingest(ticketId, policyId, [e]);
        await worker.deliverDue();
      }
      await runAt(OPENED_AT + DAY + 6.5 * HOUR);
      sent = sent.filter((s) => s.body.data.milestone.milestoneId === 'res-warn-360');
      expect(sent).toHaveLength(ticketId === 'T1' ? 1 : 2);
      sent = [];
    }
  });

  it('applies a new priority at once', async () => {
    worker.ingest('T1', 'priority', [event('OPENED', OPENED_AT)]);
    await runAt(OPENED_AT + 0.75 * HOUR);
    expect(sent).toEqual([]);
    worker.ingest('T1', undefined, [event('PRIORITY_CHANGED', now, { priority: 'P1' })]);
    await worker.deliverDue();
    expect(sentMilestones()).toEqual(['fr-warn-60']);
  });

  it('waits for an event whose timestamp is slightly ahead of the local clock', () => {
    worker.ingest('T1', POLICY, [event('OPENED', OPENED_AT + 1_000)]);
    expect(store.getTicket('T1')?.nextCheckAt).toBe(OPENED_AT + 1_000);
    worker.checkDueTickets();
    now += 1_000;
    worker.checkDueTickets();
    expect(store.getTicket('T1')).toMatchObject({
      nextCheckAt: OPENED_AT + 1_000 + HOUR,
      lastError: null,
    });
  });

  it('records old milestones as skipped, and sends them on request', async () => {
    now = OPENED_AT + 30 * 24 * HOUR;
    worker.ingest('T1', POLICY, [event('OPENED', OPENED_AT)]);
    await worker.deliverDue();
    expect(sent).toEqual([]);
    expect(Object.values(statuses())).toEqual(Array(4).fill('skipped'));

    const { id } = store.listDeliveries({ limit: 1 })[0]!;
    expect(store.retryDelivery(id, now)).toBe(true);
    await worker.deliverDue();
    expect(sent.map((s) => s.id)).toEqual([id]);
  });

  it('stores nothing when the events make no sense', () => {
    worker.ingest('T1', POLICY, [event('OPENED', OPENED_AT)]);
    expect(() => worker.ingest('T1', undefined, [event('RESUMED', now)])).toThrow();
    expect(() => worker.ingest('T1', undefined, [event('RESOLVED', now + HOUR)])).toThrow(/future/);
    expect(() => worker.ingest('T2', undefined, [event('OPENED', now)])).toThrow();
    expect(store.listEvents('T1')).toHaveLength(1);
    expect(store.getTicket('T2')).toBeUndefined();
  });
});

describe('restarts', () => {
  it('sends what came due while it was down, without repeating what was sent', async () => {
    worker.ingest('T1', POLICY, [event('OPENED', OPENED_AT)]);
    await runAt(OPENED_AT + HOUR);
    store.close();
    start();
    store.scheduleAllOpenTickets(now);
    await runAt(OPENED_AT + 2.5 * HOUR);
    expect(sentMilestones()).toEqual(['fr-warn-60', 'fr-breach-120']);
  });

  it('sends again, with the same id, after dying in the middle of a delivery', async () => {
    worker.ingest('T1', POLICY, [event('OPENED', OPENED_AT)]);
    now = OPENED_AT + HOUR;
    worker.checkDueTickets();
    const [claimed] = store.claimDeliveries(now, DELIVERY_LEASE_MS, 10);
    store.close();
    start();

    await runAt(now + DELIVERY_LEASE_MS - 1);
    expect(sent).toEqual([]);
    await runAt(now + 1);
    expect(sent.map((s) => s.id)).toEqual([claimed!.id]);
  });

  it('keeps working when one ticket uses a removed policy, and recovers when it returns', async () => {
    worker.ingest('T1', 'reset', [event('OPENED', OPENED_AT)]);
    worker.ingest('T2', POLICY, [event('OPENED', OPENED_AT)]);
    store.close();
    start(DEFAULT_POLICIES);
    await runAt(OPENED_AT + HOUR);
    expect(sent.map((s) => s.body.data.ticketId)).toEqual(['T2']);
    expect(store.getTicket('T1')?.lastError).toContain('reset');

    store.close();
    start();
    store.scheduleAllOpenTickets(now);
    await runAt(now);
    expect(sent.map((s) => s.body.data.ticketId)).toEqual(['T2', 'T1']);
  });
});

describe('retries', () => {
  it('backs off, gives up, and can be retried by hand', async () => {
    respond = () => ({ ok: false, error: 'HTTP 503' });
    worker.ingest('T1', POLICY, [event('OPENED', OPENED_AT)]);
    // Resolve the ticket so that only one milestone triggers.
    now = OPENED_AT + 1.5 * HOUR;
    worker.ingest('T1', undefined, [event('RESOLVED', now)]);
    await worker.deliverDue();
    for (const [i, delay] of RETRY_DELAYS_MS.entries()) {
      expect(sent).toHaveLength(i + 1);
      await runAt(now + delay - 1);
      expect(sent).toHaveLength(i + 1);
      await runAt(now + 1);
    }
    expect(sent).toHaveLength(RETRY_DELAYS_MS.length + 1);
    const failed = store.listDeliveries({ status: 'failed', limit: 10 });
    expect(failed).toMatchObject([{ attempts: 10, lastError: 'HTTP 503' }]);
    await runAt(now + 48 * HOUR);
    expect(sent).toHaveLength(10);

    respond = () => ({ ok: true });
    store.retryDelivery(failed[0]!.id, now);
    await worker.deliverDue();
    expect(statuses()).toEqual({ 'fr-warn-60': 'delivered' });
  });
});

describe('Slack messages', () => {
  const body = (milestone: object = {}, data: object = {}) => ({
    data: {
      ticketId: 'TKT-1',
      policyId: POLICY,
      currentPriority: null,
      milestone: {
        milestoneId: 'fr-breach-120',
        name: 'First Response Breach (2h)',
        metric: 'FIRST_RESPONSE' as const,
        severity: 'BREACH' as const,
        escalationTier: 2,
        thresholdBusinessMinutes: 120,
        elapsedBusinessMinutesAtEvaluation: 125.5,
        triggeredAtUtc: '2026-03-16T16:00:00.000Z',
        ...milestone,
      },
      ...data,
    },
  });

  it('says what happened to which ticket', () => {
    const message = buildSlackMessage(body({ notifyTarget: 'duty' }, { currentPriority: 'P1' })) as any;
    expect(message.text).toBe('🔴 SLA breach · TKT-1 · First Response Breach (2h)');
    expect(message.blocks[0].text.text).toBe('🔴 SLA breach · TKT-1');
    expect(message.blocks[2].fields.map((f: any) => f.text)).toEqual([
      '*Metric*\nFirst response',
      '*Business time used*\n2h 5m',
      '*Triggered*\n<!date^1773676800^{date_short_pretty} {time}|2026-03-16T16:00:00.000Z>',
      '*Tier*\n2',
      '*Priority*\nP1',
      '*For*\nduty',
    ]);
    const reminder = buildSlackMessage(body({ severity: 'WARNING' }, { reminder: { number: 2 } })) as any;
    expect(reminder.text).toMatch(/^🟡 Reminder 2: SLA warning · TKT-1 · /);
  });

  it('never lets ticket data mention a channel, and stays within the header limit', () => {
    const evil = `<!channel> & ${'x'.repeat(600)}`;
    const message = buildSlackMessage(
      body({ name: evil, notifyTarget: evil }, { ticketId: evil, currentPriority: evil }),
    ) as any;
    const parsed = [message.text, ...message.blocks[2].fields.map((f: any) => f.text)].join('\n');
    expect(parsed).not.toContain('<!channel>');
    expect(parsed).toContain('&lt;!channel&gt; &amp; x');
    expect(message.blocks[0].text).toMatchObject({ type: 'plain_text' });
    expect(message.blocks[0].text.text).toHaveLength(150);
  });

  it('waits as long as the receiver asks before retrying, but at most an hour', async () => {
    for (const [ticketId, retryAfterMs, wait] of [
      ['T1', 90_000, 90_000],
      ['T2', 1_000, RETRY_DELAYS_MS[0]],
      ['T3', 24 * HOUR, HOUR],
    ] as const) {
      now = OPENED_AT;
      respond = () => ({ ok: false, error: 'HTTP 429', retryAfterMs });
      worker.ingest(ticketId, POLICY, [event('OPENED', OPENED_AT)]);
      now = OPENED_AT + HOUR;
      worker.checkDueTickets();
      await worker.deliverDue();
      expect(store.listDeliveries({ ticketId, limit: 1 })[0]!.nextAttemptAt).toBe(now + wait!);
    }
  });

  it('can send one at a time', async () => {
    for (const ticketId of ['T1', 'T2']) {
      worker.ingest(ticketId, POLICY, [event('OPENED', OPENED_AT)]);
    }
    now = OPENED_AT + HOUR;
    worker.checkDueTickets();
    expect(await worker.deliverDue(null, 1)).toBe(true);
    expect(sent).toHaveLength(1);
  });
});

describe('webhook targets', () => {
  const LEAD = 'support-tier-1-lead'; // notified by fr-warn-60, not by fr-breach-120
  let toLead: { id: string; body: any }[];
  let leadAnswer: () => Promise<SendResult>;

  const restart = (withLead: boolean) => {
    store.close();
    const send: WebhookSender = async (id, body) => {
      toLead.push({ id, body: JSON.parse(body) });
      return leadAnswer();
    };
    start(DEFAULT_POLICIES, { everyMinutes: 30, limit: 1 }, undefined, new Map(withLead ? [[LEAD, send]] : []));
  };

  beforeEach(() => {
    toLead = [];
    leadAnswer = async () => ({ ok: true });
    restart(true);
  });

  it('sends a target its own webhooks and reminders, and everything else to the default', async () => {
    worker.ingest('T1', POLICY, [event('OPENED', OPENED_AT)]);
    for (const at of [1, 1.5, 2]) {
      await runAt(OPENED_AT + at * HOUR);
      for (const target of worker.destinations()) {
        await worker.deliverDue(target);
      }
    }
    expect(toLead.map((s) => s.body.type)).toEqual(['sla.milestone.triggered', 'sla.milestone.reminder']);
    expect(new Set(toLead.map((s) => s.body.data.milestone.notifyTarget))).toEqual(new Set([LEAD]));
    expect(sentMilestones()).toEqual(['fr-breach-120']);

    const metrics = await registry.metrics();
    expect(metrics).toContain(`attempts_total{target="${LEAD}",outcome="delivered"} 2`);
    expect(metrics).toContain('attempts_total{target="(default)",outcome="delivered"} 1');
  });

  it('sends milestones without a notify target to the default', async () => {
    const milestones = STANDARD_US_BUSINESS_POLICY.milestones.map(({ notifyTarget: _, ...m }) => m);
    store.close();
    start([{ ...STANDARD_US_BUSINESS_POLICY, milestones }], undefined, undefined, new Map([[LEAD, async () => leadAnswer()]]));
    worker.ingest('T1', POLICY, [event('OPENED', OPENED_AT)]);
    await runAt(OPENED_AT + HOUR);
    expect(sentMilestones()).toEqual(['fr-warn-60']);
  });

  it('keeps delivering to the others while one target hangs, with more waiting than fit a batch', async () => {
    let release = () => {};
    const released = new Promise<void>((resolve) => (release = resolve));
    leadAnswer = async () => {
      await released;
      return { ok: true };
    };
    const tickets = Array.from({ length: 25 }, (_, i) => `T${i}`);
    for (const ticketId of tickets) {
      worker.ingest(ticketId, POLICY, [event('OPENED', OPENED_AT)]);
    }
    now = OPENED_AT + 2 * HOUR;
    worker.checkDueTickets();
    const hanging = worker.deliverDue(LEAD);
    while (await worker.deliverDue());
    expect(sent).toHaveLength(tickets.length);
    release();
    expect(await hanging).toBe(true);
    while (await worker.deliverDue(LEAD));
    expect(toLead).toHaveLength(tickets.length);
  });

  it('follows the current configuration when a webhook is retried after a restart', async () => {
    leadAnswer = async () => ({ ok: false, error: 'HTTP 500' });
    worker.ingest('T1', POLICY, [event('OPENED', OPENED_AT)]);
    now = OPENED_AT + HOUR;
    worker.checkDueTickets();
    await worker.deliverDue(LEAD);
    expect(toLead).toHaveLength(1);

    restart(false);
    await runAt(now + RETRY_DELAYS_MS[0]!);
    expect(sent.map((s) => s.id)).toEqual([toLead[0]!.id]);
    await expect(worker.deliverDue(LEAD)).rejects.toThrow(LEAD);
  });

  it('loads targets from a file, and never prints what is in a bad one', () => {
    const file = join(dir, 'targets.json');
    const load = (text: string) => {
      writeFileSync(file, text);
      return loadTargets(file);
    };
    const good = { url: 'https://example.com/lead', secret: SECRET };
    expect(loadTargets(undefined).size).toBe(0);
    expect([...load(JSON.stringify({ [LEAD]: good }))]).toEqual([[LEAD, good]]);

    const slack = { type: 'slack', url: 'https://hooks.slack.com/services/T0/B0/x' };
    expect(load(JSON.stringify({ [LEAD]: slack })).get(LEAD)).toEqual(slack);

    const problem = (text: string): string => {
      try {
        load(text);
      } catch (err) {
        return (err as Error).message;
      }
      throw new Error('expected a problem');
    };
    expect(problem(JSON.stringify({ [LEAD]: { url: 'ftp://x' } }))).toMatch(/lead\.url: [^]*lead\.secret: /);
    expect(problem(JSON.stringify({ [LEAD]: { ...good, sercet: 'x' } }))).toContain('sercet');
    expect(problem(JSON.stringify({ [LEAD]: { ...good, type: 'pager' } }))).toContain(`${LEAD}.type`);
    for (const url of ['https://example.com/services/T0', 'https://hooks.slack.com.evil.test/x', 'http://hooks.slack.com/x']) {
      expect(problem(JSON.stringify({ [LEAD]: { type: 'slack', url } }))).toContain(`${LEAD}.url: must be a Slack`);
    }
    for (const text of [`{"a": {"secret": ${SECRET}}}`, JSON.stringify({ a: { ...good, secret: `${SECRET}!` } })]) {
      expect(problem(text)).toContain(file);
      expect(problem(text)).not.toContain(SECRET);
    }
  });

  it('finds targets that no milestone notifies', () => {
    const p1 = STANDARD_US_BUSINESS_POLICY.milestones.map((m) => ({ ...m, notifyTarget: 'p1-lead' }));
    const policies = [{ ...STANDARD_US_BUSINESS_POLICY, priorityMilestones: { P1: p1 } }];
    expect(findUnusedTargets([LEAD, 'p1-lead', 'suport-lead'], policies)).toEqual(['suport-lead']);
  });
});

describe('reminders', () => {
  const MINUTE = 60_000;
  /** Every step of the way, as the real loops would. */
  async function runUntil(ms: number): Promise<void> {
    while (now < ms) {
      await runAt(Math.min(ms, now + 10 * MINUTE));
      worker.checkDueTickets();
    }
  }
  const log = () =>
    sent.map(({ body }) => `${body.data.milestone.milestoneId}#${body.data.reminder?.number ?? 0}`);

  beforeEach(() => {
    store.close();
    start(undefined, { everyMinutes: 30, limit: 2 });
    worker.ingest('T1', POLICY, [event('OPENED', OPENED_AT)]);
  });

  it('repeats an unacknowledged escalation until the limit, and a breach takes over', async () => {
    await runUntil(OPENED_AT + HOUR + 20 * MINUTE);
    expect(log()).toEqual(['fr-warn-60#0']);
    await runUntil(OPENED_AT + 5 * HOUR);
    expect(log()).toEqual([
      'fr-warn-60#0',
      'fr-warn-60#1',
      'fr-breach-120#0',
      'fr-breach-120#1',
      'fr-breach-120#2',
    ]);
    expect(sent[1]!.body).toMatchObject({
      type: 'sla.milestone.reminder',
      timestamp: '2026-03-16T15:30:00.000Z',
      data: { slaStatus: 'WARNING', reminder: { escalationId: sent[0]!.id, number: 1 } },
    });
    expect(new Set(sent.map((s) => s.id)).size).toBe(5);
  });

  it('stops when acknowledged, and starts again for a later escalation', async () => {
    await runUntil(OPENED_AT + HOUR);
    expect(worker.acknowledge('T1', 'dana')).toBe(1);
    expect(worker.acknowledge('T1', 'kim')).toBe(0);
    await runUntil(OPENED_AT + 2.5 * HOUR);
    expect(log()).toEqual(['fr-warn-60#0', 'fr-breach-120#0', 'fr-breach-120#1']);
    expect(store.listDeliveries({ limit: 10 }).at(-1)).toMatchObject({ acknowledgedBy: 'dana' });
  });

  it('cancels a reminder that is still being retried when it is acknowledged', async () => {
    await runUntil(OPENED_AT + HOUR);
    respond = () => ({ ok: false, error: 'HTTP 500' });
    await runAt(OPENED_AT + 1.5 * HOUR);
    expect(store.countDeliveries().get('pending')).toBe(1);
    worker.acknowledge('T1', null);
    expect(store.countDeliveries().get('pending')).toBeUndefined();
    expect(store.countDeliveries().get('canceled')).toBe(1);
  });

  it('stops on a first response, waits during a pause, and counts again after it', async () => {
    await runUntil(OPENED_AT + HOUR + 10 * MINUTE);
    worker.ingest('T1', undefined, [event('PAUSED', now, { reason: 'WAITING_ON_CUSTOMER' })]);
    await runUntil(OPENED_AT + 3 * HOUR);
    expect(log()).toEqual(['fr-warn-60#0']);
    worker.ingest('T1', undefined, [event('RESUMED', now)]);
    await runUntil(OPENED_AT + 3 * HOUR + 20 * MINUTE);
    expect(log()).toEqual(['fr-warn-60#0']);
    await runUntil(OPENED_AT + 3 * HOUR + 30 * MINUTE);
    expect(log()).toEqual(['fr-warn-60#0', 'fr-warn-60#1']);
    worker.ingest('T1', undefined, [event('FIRST_RESPONSE', now)]);
    await runUntil(OPENED_AT + 5 * HOUR);
    expect(log()).toHaveLength(2);
  });

  it('counts business time, so nothing is sent overnight', async () => {
    // Opened at 15:50 in New York, so it warns at 16:50, ten minutes before closing.
    const opened = Date.parse('2026-03-17T19:50:00Z');
    worker.ingest('T1', undefined, [event('FIRST_RESPONSE', now)]);
    now = opened;
    worker.ingest('T2', POLICY, [event('OPENED', opened)]);
    await runUntil(opened + HOUR);
    sent = [];
    await runUntil(Date.parse('2026-03-18T13:10:00Z'));
    expect(sent.filter((s) => s.body.data.ticketId === 'T2')).toEqual([]);
    await runUntil(Date.parse('2026-03-18T13:20:00Z'));
    expect(sent.filter((s) => s.body.data.ticketId === 'T2')).toHaveLength(1);
  });

  it('sends one reminder, not a backlog, after a long outage', async () => {
    await runUntil(OPENED_AT + HOUR);
    worker.ingest('T1', undefined, [event('FIRST_RESPONSE', OPENED_AT + 10 * MINUTE)]);
    await runUntil(OPENED_AT + 6 * HOUR);
    sent = [];
    store.close();
    start(undefined, { everyMinutes: 30, limit: 5 });
    store.scheduleAllOpenTickets(now);
    await runAt(OPENED_AT + 7.9 * HOUR);
    expect(log()).toEqual(['res-warn-360#1']);
  });

  it('sends none when they are turned off', async () => {
    store.close();
    start();
    await runUntil(OPENED_AT + 5 * HOUR);
    expect(log()).toEqual(['fr-warn-60#0', 'fr-breach-120#0']);
  });
});

describe('cleanup', () => {
  const DAY = 24 * HOUR;
  const RETENTION = 90 * DAY;
  let resolvedAt: number;

  beforeEach(async () => {
    store.close();
    start(undefined, { everyMinutes: 30, limit: 1 }, RETENTION);
    for (const ticketId of ['T1', 'OPEN']) {
      worker.ingest(ticketId, POLICY, [event('OPENED', OPENED_AT)]);
    }
    await runAt(OPENED_AT + HOUR);
    await runAt(OPENED_AT + 1.5 * HOUR);
    resolvedAt = now;
    worker.ingest('T1', undefined, [event('RESOLVED', now)]);
  });

  it('deletes a resolved ticket with its reminders once its time is up, and no open one', () => {
    expect(store.listDeliveries({ ticketId: 'T1', limit: 10 })).toHaveLength(2);
    now = resolvedAt + RETENTION;
    worker.deleteOldTickets();
    expect(store.getTicket('T1')).toBeDefined();

    now += 1;
    worker.deleteOldTickets();
    expect(store.getTicket('T1')).toBeUndefined();
    expect(store.listEvents('T1')).toEqual([]);
    expect(store.listDeliveries({ ticketId: 'T1', limit: 10 })).toEqual([]);
    expect(store.listEvents('OPEN')).toHaveLength(1);
    expect(store.listDeliveries({ ticketId: 'OPEN', limit: 10 })).toHaveLength(2);
  });

  it('starts counting again after a reopen, and not after a repeated event', () => {
    now = resolvedAt + 10 * DAY;
    worker.ingest('T1', undefined, [event('RESOLVED', resolvedAt)]);
    now = resolvedAt + 80 * DAY;
    worker.ingest('OPEN', undefined, [event('RESOLVED', now)]);
    worker.ingest('OPEN', undefined, [event('REOPENED', now + 1)]);
    now = resolvedAt + 91 * DAY;
    worker.deleteOldTickets();
    expect(store.getTicket('T1')).toBeUndefined();
    now = resolvedAt + 300 * DAY;
    worker.deleteOldTickets();
    expect(store.getTicket('OPEN')).toBeDefined();

    worker.ingest('OPEN', undefined, [event('RESOLVED', now)]);
    now += 89 * DAY;
    worker.deleteOldTickets();
    expect(store.getTicket('OPEN')).toBeDefined();
  });

  it('keeps a ticket while a webhook is waiting to be sent', async () => {
    respond = () => ({ ok: false, error: 'HTTP 500' });
    now = resolvedAt + RETENTION + 1;
    const [delivery] = store.listDeliveries({ ticketId: 'T1', limit: 1 });
    const db = new DatabaseSync(dbPath);
    db.prepare("UPDATE deliveries SET status = 'failed' WHERE id = ?").run(delivery!.id);
    db.close();
    store.retryDelivery(delivery!.id, now);
    worker.deleteOldTickets();
    expect(store.getTicket('T1')).toBeDefined();
    respond = () => ({ ok: true });
    await worker.deliverDue();
    worker.deleteOldTickets();
    expect(store.getTicket('T1')).toBeUndefined();
  });

  it('keeps everything when retention is off', () => {
    store.close();
    start();
    now = resolvedAt + 10 * RETENTION;
    expect(worker.deleteOldTickets()).toBe(false);
    expect(store.getTicket('T1')).toBeDefined();
  });
});

it('upgrades a version 1 database without reminding about old escalations', async () => {
  store.close();
  rmSync(dbPath, { force: true });
  mkdirSync(join(dir, 'nested'), { recursive: true });
  const old = new DatabaseSync(dbPath);
  old.exec(readFileSync(new URL('./worker-v1.sql', import.meta.url), 'utf8'));
  old.close();

  start(undefined, { everyMinutes: 30, limit: 5 });
  now = OPENED_AT + 1.75 * HOUR;
  store.scheduleAllOpenTickets(now);
  await runAt(now);
  expect(sent).toEqual([]);
  expect(statuses()).toEqual({ 'fr-warn-60': 'delivered' });
  await runAt(OPENED_AT + 2 * HOUR);
  expect(sentMilestones()).toEqual(['fr-breach-120']);

  store.close();
  start();
  expect(statuses()).toMatchObject({ 'fr-warn-60': 'delivered' });
});

describe('webhook sender', () => {
  let server: Server;
  let received: { headers: IncomingHttpHeaders; body: string }[];
  let status: number | 'hang';
  let answer: { headers?: Record<string, string>; body?: string };
  let url: string;
  let send: WebhookSender;

  beforeEach(async () => {
    received = [];
    status = 204;
    answer = {};
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        received.push({ headers: req.headers, body });
        if (status !== 'hang') {
          res
            .writeHead(status, status === 302 ? { location: '/elsewhere' } : answer.headers)
            .end(answer.body);
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`;
    send = createWebhookSender({ url, secret: SECRET, timeoutMs: 300 });
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  it('is accepted by the reference Standard Webhooks library, and rejected once tampered with', async () => {
    const body = JSON.stringify({ hello: 'wörld' });
    expect(await send('msg_1', body)).toEqual({ ok: true });
    const { headers, body: receivedBody } = received[0]!;
    const verifier = new Webhook(SECRET);
    expect(verifier.verify(receivedBody, headers as Record<string, string>)).toEqual({
      hello: 'wörld',
    });
    expect(() => verifier.verify(`${receivedBody} `, headers as Record<string, string>)).toThrow();
  });

  it('treats errors, redirects, timeouts and refused connections as failures', async () => {
    status = 500;
    expect(await send('msg_1', '{}')).toEqual({ ok: false, error: 'HTTP 500' });
    status = 302;
    expect(await send('msg_1', '{}')).toEqual({ ok: false, error: 'HTTP 302' });
    expect(received).toHaveLength(2);
    status = 'hang';
    expect(await send('msg_1', '{}')).toMatchObject({ ok: false, error: /timeout/i });
    const refused = createWebhookSender({ url: 'http://127.0.0.1:1', secret: SECRET, timeoutMs: 300 });
    expect((await refused('msg_1', '{}')).ok).toBe(false);
  });

  it('posts to Slack, and reports why Slack refused and how long to wait', async () => {
    const slack = createSlackSender({ url, timeoutMs: 300 });
    worker.ingest('T1', POLICY, [event('OPENED', OPENED_AT)]);
    now = OPENED_AT + HOUR;
    worker.checkDueTickets();
    const { payload } = store.listDeliveries({ limit: 1 })[0]!;

    status = 200;
    answer = { body: 'ok' };
    expect(await slack('msg_1', payload)).toEqual({ ok: true });
    expect(JSON.parse(received[0]!.body)).toEqual(buildSlackMessage(JSON.parse(payload)));
    expect(received[0]!.headers['content-type']).toBe('application/json');

    status = 404;
    answer = { body: 'no_service' };
    expect(await slack('msg_1', payload)).toEqual({ ok: false, error: 'HTTP 404: no_service' });
    status = 429;
    answer = { headers: { 'retry-after': '30' }, body: '<html>slow down</html>' };
    expect(await slack('msg_1', payload)).toEqual({
      ok: false,
      error: 'HTTP 429',
      retryAfterMs: 30_000,
    });
    status = 'hang';
    expect(await slack('msg_1', payload)).toMatchObject({ ok: false, error: /timeout/i });
  });
});

describe('worker API', () => {
  const authorization = `Bearer ${TOKEN}`;
  const api = () => buildWorkerApi({ worker, store, apiToken: TOKEN, registry, now: () => now });

  it('requires the token everywhere but /health', async () => {
    const app = api();
    expect((await app.inject('/health')).statusCode).toBe(200);
    for (const headers of [{}, { authorization: 'Bearer wrong' }, { authorization: TOKEN }]) {
      const res = await app.inject({ url: '/api/v1/deliveries', headers });
      expect(res.statusCode).toBe(401);
      expect(res.headers['content-type']).toContain('application/problem+json');
    }
    const post = await app.inject({
      method: 'POST',
      url: '/api/v1/tickets/T1/events',
      payload: { policyId: POLICY, events: [event('OPENED', OPENED_AT)] },
    });
    expect(post.statusCode).toBe(401);
    expect(store.getTicket('T1')).toBeUndefined();
  });

  it('accepts events, repeats included, and shows the ticket and its deliveries', async () => {
    const app = api();
    const post = () =>
      app.inject({
        method: 'POST',
        url: '/api/v1/tickets/T1/events',
        headers: { authorization },
        payload: { policyId: POLICY, events: [event('OPENED', OPENED_AT)] },
      });
    expect((await post()).json()).toEqual({
      ticketId: 'T1',
      addedEvents: 1,
      slaStatus: 'ON_TRACK',
      currentState: 'OPEN',
      nextCheckAtUtc: '2026-03-16T15:00:00.000Z',
    });
    expect((await post()).json().addedEvents).toBe(0);

    await runAt(OPENED_AT + HOUR);
    const ticket = (await app.inject({ url: '/api/v1/tickets/T1', headers: { authorization } })).json();
    expect(ticket.evaluation.slaStatus).toBe('WARNING');
    expect(ticket.deliveries).toMatchObject([{ status: 'delivered', attempts: 1 }]);

    const retry = await app.inject({
      method: 'POST',
      url: `/api/v1/deliveries/${ticket.deliveries[0].id}/retry`,
      headers: { authorization },
    });
    expect(retry.statusCode).toBe(409);
    const pending = await app.inject({
      url: '/api/v1/deliveries?status=pending',
      headers: { authorization },
    });
    expect(pending.json()).toEqual({ deliveries: [] });
  });

  it('acknowledges a ticket, with or without a name', async () => {
    const app = api();
    worker.ingest('T1', POLICY, [event('OPENED', OPENED_AT)]);
    await runAt(OPENED_AT + HOUR);
    const acknowledge = (ticketId: string, payload?: object) =>
      app.inject({
        method: 'POST',
        url: `/api/v1/tickets/${ticketId}/acknowledge`,
        headers: { authorization },
        ...(payload && { payload }),
      });
    expect((await acknowledge('T1', { by: 'dana' })).json()).toEqual({
      ticketId: 'T1',
      acknowledgedEscalations: 1,
    });
    expect((await acknowledge('T1')).json().acknowledgedEscalations).toBe(0);
    expect((await acknowledge('nope')).statusCode).toBe(404);
    expect((await acknowledge('T1', { by: '' })).statusCode).toBe(400);
    const { deliveries } = (
      await app.inject({ url: '/api/v1/deliveries', headers: { authorization } })
    ).json();
    expect(deliveries).toMatchObject([
      { acknowledgedBy: 'dana', acknowledgedAtUtc: '2026-03-16T15:00:00.000Z', reminderOf: null },
    ]);
  });

  it('reports what needs attention at /metrics, to callers with the token', async () => {
    const app = api();
    expect((await app.inject('/metrics')).statusCode).toBe(401);
    const scrape = async () => {
      const res = await app.inject({ url: '/metrics', headers: { authorization } });
      expect(res.headers['content-type']).toContain('text/plain');
      return res.body;
    };
    const idle = await scrape();
    expect(idle).toContain('sla_worker_deliveries{status="failed"} 0');
    expect(idle).toContain('sla_worker_oldest_pending_delivery_age_seconds 0');
    expect(idle).toContain('sla_worker_check_lag_seconds 0');

    worker.ingest('T1', POLICY, [event('OPENED', OPENED_AT)]);
    worker.ingest('T2', POLICY, [event('OPENED', OPENED_AT)]);
    store.recordTicketError('T2', 'boom');
    now = OPENED_AT + HOUR + 7_000;
    expect(await scrape()).toContain('sla_worker_check_lag_seconds 7');

    respond = () => ({ ok: false, error: 'HTTP 500' });
    await runAt(now);
    now += 3_000;
    const failing = await scrape();
    expect(failing).toContain('sla_worker_check_lag_seconds 0');
    expect(failing).toContain('sla_worker_ticket_errors 1');
    expect(failing).toContain('sla_worker_deliveries{status="pending"} 1');
    expect(failing).toContain('sla_worker_oldest_pending_delivery_age_seconds 3');
    expect(failing).toContain('sla_worker_webhook_attempts_total{target="(default)",outcome="retry"} 1');

    respond = () => ({ ok: true });
    await runAt(now + 5_000);
    await app.inject({ url: '/api/v1/tickets/T1', headers: { authorization } });
    const recovered = await scrape();
    expect(recovered).toContain('sla_worker_deliveries{status="delivered"} 1');
    expect(recovered).toContain('sla_worker_webhook_attempts_total{target="(default)",outcome="delivered"} 1');
    expect(recovered).toContain('route="/api/v1/tickets/:ticketId",status_code="200"');
    expect(recovered).not.toContain('T1');
  });

  it('answers bad requests with problem details', async () => {
    const app = api();
    const status = async (method: 'GET' | 'POST', url: string, payload?: object) =>
      (await app.inject({ method, url, headers: { authorization }, ...(payload && { payload }) }))
        .statusCode;
    const events = [event('OPENED', OPENED_AT)];
    expect(await status('GET', '/api/v1/tickets/nope')).toBe(404);
    expect(await status('POST', '/api/v1/deliveries/nope/retry')).toBe(404);
    expect(await status('GET', '/api/v1/deliveries?status=nope')).toBe(400);
    expect(await status('POST', '/api/v1/tickets/T1/events', { policyId: POLICY, events: [] })).toBe(400);
    expect(await status('POST', '/api/v1/tickets/T1/events', { policyId: 'nope', events })).toBe(404);
    expect(
      await status('POST', '/api/v1/tickets/T1/events', {
        policyId: POLICY,
        events: [...events, event('RESUMED', OPENED_AT)],
      }),
    ).toBe(422);
  });
});

describe('configuration', () => {
  const env = { WEBHOOK_URL: 'https://example.com/hook', WEBHOOK_SECRET: SECRET, WORKER_API_TOKEN: TOKEN };

  it('applies defaults and treats empty variables as missing', () => {
    expect(loadConfig({ ...env, WORKER_PORT: '' })).toMatchObject({
      WORKER_PORT: 3100,
      WORKER_HOST: '127.0.0.1',
    });
  });

  it('needs exactly one default destination', () => {
    const slackUrl = 'https://hooks.slack.com/services/T0/B0/x';
    const { WEBHOOK_URL: _, WEBHOOK_SECRET: __, ...bare } = env;
    const resolve = (extra: object) => defaultTarget(loadConfig({ ...bare, ...extra }));
    expect(resolve(env)).toEqual({ url: env.WEBHOOK_URL, secret: SECRET });
    expect(resolve({ SLACK_WEBHOOK_URL: slackUrl })).toEqual({ type: 'slack', url: slackUrl });
    for (const extra of [{}, { WEBHOOK_URL: env.WEBHOOK_URL }, { ...env, SLACK_WEBHOOK_URL: slackUrl }]) {
      expect(() => resolve(extra)).toThrow(/either WEBHOOK_URL/);
    }
  });

  it('names every bad variable without printing its value', () => {
    const bad = { WEBHOOK_URL: 'ftp://x', WEBHOOK_SECRET: 'whsec_c2hvcnQ=', WORKER_API_TOKEN: 'short' };
    const error = (() => {
      try {
        loadConfig(bad);
      } catch (err) {
        return (err as Error).message;
      }
      return '';
    })();
    for (const [name, value] of Object.entries(bad)) {
      expect(error).toContain(name);
      expect(error).not.toContain(value);
    }
  });

  it('loads policies from a file and rejects duplicates', () => {
    const path = join(dir, 'policies.json');
    writeFileSync(path, JSON.stringify([RESET_POLICY]));
    expect(loadPolicies(path).map((p) => p.id)).toEqual(['reset']);
    writeFileSync(path, JSON.stringify([RESET_POLICY, RESET_POLICY]));
    expect(() => loadPolicies(path)).toThrow(/more than once/);
  });
});

describe('loop', () => {
  it('survives errors and waits for the running task when stopped', async () => {
    let runs = 0;
    let finished = 0;
    const errors: unknown[] = [];
    const stop = startLoop(
      async () => {
        runs += 1;
        if (runs === 1) {
          throw new Error('boom');
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
        finished += 1;
        return true;
      },
      1,
      (err) => errors.push(err),
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    await stop();
    expect(errors).toHaveLength(1);
    expect(finished).toBe(runs - 1);
    const after = runs;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(runs).toBe(after);
  });
});

it('gives tickets resolved before an upgrade a full retention period', () => {
  store.close();
  rmSync(dbPath, { force: true });
  const old = new DatabaseSync(dbPath);
  old.exec(readFileSync(new URL('./worker-v1.sql', import.meta.url), 'utf8'));
  old.exec('UPDATE tickets SET resolved = 1, next_check_at = NULL');
  old.close();

  const upgradedAt = Date.now();
  store = new WorkerStore(dbPath);
  expect(store.deleteResolvedTickets(upgradedAt - 1, 10)).toBe(0);
  expect(store.deleteResolvedTickets(Date.now() + 1, 10)).toBe(1);
});
