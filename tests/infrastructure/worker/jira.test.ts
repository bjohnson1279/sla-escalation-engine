import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EvaluateSlaUseCase } from '../../../src/application/evaluate-sla.use-case.js';
import { STANDARD_US_BUSINESS_POLICY } from '../../../src/domain/default-policies.js';
import type { SlaPolicyConfig } from '../../../src/domain/types.js';
import { createMetricsRegistry } from '../../../src/infrastructure/http/metrics.js';
import { buildWorkerApi } from '../../../src/infrastructure/worker/api.js';
import { loadConfig, loadJira } from '../../../src/infrastructure/worker/config.js';
import { EscalationWorker } from '../../../src/infrastructure/worker/escalation-worker.js';
import {
  JiraConnector,
  registerJiraWebhook,
  type JiraConfig,
} from '../../../src/infrastructure/worker/jira.js';
import { WorkerStore } from '../../../src/infrastructure/worker/store.js';

const SECRET = 'jira-secret-for-tests';
const MINUTE = 60_000;
/** Monday 10:00 in New York. */
const CREATED = Date.parse('2026-03-16T14:00:00Z');
const REPORTER = 'acc-reporter';
const AGENT = { accountId: 'acc-agent', accountType: 'atlassian' };

const POLICY: SlaPolicyConfig = {
  ...STANDARD_US_BUSINESS_POLICY,
  priorityMilestones: {
    P1: STANDARD_US_BUSINESS_POLICY.milestones,
    P2: STANDARD_US_BUSINESS_POLICY.milestones,
  },
};
const CONFIG: JiraConfig = {
  projects: { SUP: POLICY.id },
  pausedStatuses: { 'Waiting for customer': 'WAITING_ON_CUSTOMER' },
  resolvedStatuses: ['Resolved', 'Closed'],
  priorities: { Highest: 'P1', High: 'P2' },
};

/** Jira's own format, with no colon in the offset. */
const jiraTime = (ms: number) =>
  new Date(ms - 4 * 3_600_000).toISOString().replace('Z', '-0400');

type Item = [field: string, from: string | null, to: string | null];
let changeId: number;

function issueWebhook(
  event: 'created' | 'updated' | 'deleted',
  atMinute: number,
  options: { status?: string; done?: boolean; priority?: string; items?: Item[]; key?: string; project?: string } = {},
) {
  const { status = 'Open', done = false, priority = 'High', items = [], key = 'SUP-1', project = 'SUP' } = options;
  return {
    timestamp: CREATED + atMinute * MINUTE,
    webhookEvent: `jira:issue_${event}`,
    issue: {
      key,
      fields: {
        project: { key: project },
        status: { name: status, statusCategory: { key: done ? 'done' : 'indeterminate' } },
        priority: { name: priority },
        created: jiraTime(CREATED),
        reporter: { accountId: REPORTER },
      },
    },
    ...(event !== 'deleted' && {
      changelog: {
        id: String(changeId++),
        items: items.map(([field, from, to]) => ({ field, fromString: from, toString: to })),
      },
    }),
  };
}
const statusChange = (atMinute: number, from: string, to: string, done = false) =>
  issueWebhook('updated', atMinute, { status: to, done, items: [['status', from, to]] });

const commentWebhook = (atMinute: number, author: object = AGENT, extra: object = {}) => ({
  timestamp: CREATED + atMinute * MINUTE,
  webhookEvent: 'comment_created',
  comment: { id: String(changeId++), author, created: jiraTime(CREATED + atMinute * MINUTE), ...extra },
  // Comment webhooks carry only part of the issue.
  issue: {
    key: 'SUP-1',
    fields: { project: { key: 'SUP' }, status: { name: 'Open' }, priority: { name: 'High' } },
  },
});

let store: WorkerStore;
let worker: EscalationWorker;
let app: FastifyInstance;
let now: number;
let warnings: string[];

const sign = (body: string) => `sha256=${createHmac('sha256', SECRET).update(body).digest('hex')}`;

async function send(webhook: object, retry?: number) {
  const body = JSON.stringify(webhook);
  const response = await app.inject({
    method: 'POST',
    url: '/jira/webhook',
    headers: {
      'content-type': 'application/json',
      'x-hub-signature': sign(body),
      ...(retry !== undefined && { 'x-atlassian-webhook-retry': String(retry) }),
    },
    payload: body,
  });
  return { status: response.statusCode, ...response.json<{ result?: string; reason?: string }>() };
}

const state = (key = 'SUP-1') => worker.evaluate(key, POLICY.id);
const types = (key = 'SUP-1') => store.listEvents(key).map((e) => e.type);

beforeEach(() => {
  changeId = 100;
  warnings = [];
  now = CREATED + 5 * 60 * MINUTE;
  store = new WorkerStore(':memory:');
  const logger = { info() {}, warn: (_: object, message: string) => warnings.push(message), error() {} };
  worker = new EscalationWorker({
    store,
    engine: new EvaluateSlaUseCase([POLICY]),
    logger,
    maxLateMs: 24 * 60 * MINUTE,
    now: () => now,
    send: async () => ({ ok: true }),
  });
  app = buildWorkerApi({ worker, store, apiToken: 'x'.repeat(24), registry: createMetricsRegistry() });
  const connector = new JiraConnector({ config: CONFIG, policies: [POLICY], worker, store, logger });
  registerJiraWebhook(app, { connector, secret: SECRET });
});

afterEach(async () => {
  await app.close();
  store.close();
});

describe('Jira issues', () => {
  it('follows an issue from creation to reopening, on the business clock', async () => {
    await send(issueWebhook('created', 0));
    await send(commentWebhook(10));
    await send(statusChange(30, 'Open', 'In Progress'));
    await send(statusChange(60, 'In Progress', 'Waiting for customer'));
    await send(statusChange(120, 'Waiting for customer', 'In Progress'));
    await send(statusChange(150, 'In Progress', 'Resolved', true));
    expect(state()).toMatchObject({
      currentState: 'RESOLVED',
      currentPriority: 'P2',
      openedAtUtc: '2026-03-16T14:00:00.000Z',
      firstResponseElapsedBusinessMinutes: 10,
      resolutionElapsedBusinessMinutes: 90,
      totalPausedBusinessMinutes: 60,
    });
    await send(statusChange(180, 'Resolved', 'Waiting for customer'));
    expect(types().slice(-2)).toEqual(['REOPENED', 'PAUSED']);
    expect(state().currentState).toBe('PAUSED');
  });

  it('applies each webhook once', async () => {
    const created = issueWebhook('created', 0);
    const paused = statusChange(10, 'Open', 'Waiting for customer');
    const comment = commentWebhook(20);
    for (const webhook of [created, paused, comment, created, paused, comment]) {
      expect((await send(webhook)).status).toBe(200);
    }
    expect(types()).toEqual(['OPENED', 'PAUSED', 'FIRST_RESPONSE']);
  });

  it('counts a status as finished when only Jira says so', async () => {
    await send(issueWebhook('created', 0));
    await send(statusChange(10, 'Open', 'Rejected', true));
    expect(state().currentState).toBe('RESOLVED');
  });

  it('maps priorities, and ignores those the policy does not define', async () => {
    await send(issueWebhook('created', 0, { priority: 'Highest' }));
    expect(state().currentPriority).toBe('P1');
    await send(issueWebhook('updated', 5, { items: [['priority', 'Highest', 'High']] }));
    expect(state().currentPriority).toBe('P2');
    expect(warnings).toEqual([]);
    await send(issueWebhook('updated', 6, { items: [['priority', 'High', 'Trivial']] }));
    expect(state().currentPriority).toBe('P2');
    expect(warnings).toHaveLength(1);
  });

  it('stops the clocks of a deleted or moved issue', async () => {
    await send(issueWebhook('created', 0));
    await send(issueWebhook('updated', 5, { key: 'OPS-9', project: 'OPS', items: [['Key', 'SUP-1', 'OPS-9']] }));
    expect(state().currentState).toBe('RESOLVED');
    expect(store.getTicket('OPS-9')).toBeUndefined();

    await send(issueWebhook('created', 0, { key: 'SUP-2' }));
    const deleted = issueWebhook('deleted', 5, { key: 'SUP-2' });
    expect((await send(deleted)).result).toBe('applied');
    expect((await send(deleted)).result).toBe('ignored');
    expect(state('SUP-2').currentState).toBe('RESOLVED');
  });

  it('picks up an issue that existed before, using what the change says about it', async () => {
    await send(statusChange(60, 'Waiting for customer', 'In Progress'));
    expect(types()).toEqual(['OPENED', 'PAUSED', 'RESUMED']);
    expect(state().totalPausedBusinessMinutes).toBe(60);
  });

  it('ignores other projects, events and changes', async () => {
    for (const webhook of [
      issueWebhook('created', 0, { project: 'OPS' }),
      { ...commentWebhook(5), webhookEvent: 'comment_updated' },
      { webhookEvent: 'sprint_started', sprint: {} },
    ]) {
      expect(await send(webhook)).toMatchObject({ status: 200, result: 'ignored' });
    }
    await send(issueWebhook('created', 0));
    expect((await send(issueWebhook('updated', 5, { items: [['summary', 'a', 'b']] }))).result).toBe('ignored');
    expect(types()).toEqual(['OPENED']);
  });
});

describe('Jira first response', () => {
  it('counts only a public comment by someone who can answer', async () => {
    await send(issueWebhook('created', 0));
    for (const comment of [
      commentWebhook(1, { ...AGENT, accountId: REPORTER }),
      commentWebhook(2, { accountId: 'c', accountType: 'customer' }),
      commentWebhook(3, { accountId: 'a', accountType: 'app' }),
      commentWebhook(4, AGENT, { jsdPublic: false }),
      commentWebhook(5, AGENT, { visibility: { type: 'role', value: 'Agents' } }),
    ]) {
      expect((await send(comment)).result).toBe('ignored');
    }
    expect((await send(commentWebhook(6, AGENT, { jsdPublic: true }))).result).toBe('applied');
    expect((await send(commentWebhook(7))).result).toBe('ignored');
    expect(state().firstResponseAtUtc).toBe('2026-03-16T14:06:00.000Z');
  });

  it('uses the earlier comment when two arrive in the wrong order', async () => {
    await send(issueWebhook('created', 0));
    await send(commentWebhook(20));
    await send(commentWebhook(10));
    expect(state().firstResponseElapsedBusinessMinutes).toBe(10);
  });

  it('waits for the issue of an early comment, but not forever', async () => {
    const comment = commentWebhook(10);
    expect((await send(comment)).status).toBe(409);
    expect((await send(comment, 2)).status).toBe(200);
    await send(issueWebhook('created', 0));
    expect((await send(comment, 1)).result).toBe('applied');
  });
});

describe('Jira delivery problems', () => {
  it('asks for a retry when a change arrives before the one it follows', async () => {
    await send(issueWebhook('created', 0));
    const paused = statusChange(10, 'Open', 'Waiting for customer');
    const resumed = statusChange(20, 'Waiting for customer', 'Open');
    expect(await send(resumed)).toMatchObject({ status: 409, reason: expect.stringContaining('PAUSED') });
    expect((await send(paused)).status).toBe(200);
    expect((await send(resumed, 1)).status).toBe(200);
    expect(state()).toMatchObject({ currentState: 'OPEN', totalPausedBusinessMinutes: 10 });
  });

  it('catches up with Jira when an earlier webhook was lost', async () => {
    await send(issueWebhook('created', 0));
    await send(statusChange(10, 'Open', 'Resolved', true));
    // The reopening never arrived.
    const paused = statusChange(30, 'Open', 'Waiting for customer');
    expect((await send(paused, 1)).status).toBe(409);
    expect((await send(paused, 2)).result).toBe('applied');
    expect(state().currentState).toBe('PAUSED');
  });

  it('gives up on a change that contradicts later ones', async () => {
    await send(issueWebhook('created', 0));
    await send(statusChange(30, 'Open', 'Waiting for customer'));
    const late = statusChange(10, 'Open', 'Waiting for customer');
    expect((await send(late)).status).toBe(409);
    expect(await send(late, 2)).toMatchObject({ status: 200, result: 'ignored' });
    expect(types()).toEqual(['OPENED', 'PAUSED']);
  });
});

describe('Jira endpoint', () => {
  const post = (payload: string, signature?: string) =>
    app.inject({
      method: 'POST',
      url: '/jira/webhook',
      headers: { 'content-type': 'application/json', ...(signature && { 'x-hub-signature': signature }) },
      payload,
    });

  it("signs like Atlassian's published example", () => {
    const signature = createHmac('sha256', "It's a Secret to Everybody").update('Hello World!').digest('hex');
    expect(signature).toBe('a4771c39fbe90f317c7824e83ddef3caae9cb3d976c214ace1f2937e133263c9');
  });

  it('rejects unsigned, wrongly signed and malformed bodies', async () => {
    const body = JSON.stringify(issueWebhook('created', 0));
    expect((await post(body)).statusCode).toBe(401);
    expect((await post(body, 'sha256=00')).statusCode).toBe(401);
    expect((await post(`${body} `, sign(body))).statusCode).toBe(401);
    expect((await post('{', sign('{'))).statusCode).toBe(400);
    expect((await post('{}', sign('{}'))).statusCode).toBe(400);
    expect(store.getTicket('SUP-1')).toBeUndefined();
    expect((await post(body, sign(body))).statusCode).toBe(200);
  });

  it('does not open the rest of the API', async () => {
    expect((await app.inject('/api/v1/tickets/SUP-1')).statusCode).toBe(401);
  });
});

describe('Jira configuration', () => {
  let dir: string;
  beforeEach(() => (dir = mkdtempSync(join(tmpdir(), 'sla-jira-'))));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const load = (config: object | null, secret = SECRET) => {
    const path = join(dir, 'jira.json');
    if (config) {
      writeFileSync(path, JSON.stringify(config));
    }
    const env = loadConfig({
      WORKER_API_TOKEN: 'x'.repeat(24),
      JIRA_CONFIG_FILE: config ? path : '',
      JIRA_WEBHOOK_SECRET: secret,
    });
    return loadJira(env, [POLICY]);
  };

  it('is off by default, and needs both settings', () => {
    expect(load(null, '')).toBeNull();
    expect(load(CONFIG)).toEqual({ config: CONFIG, secret: SECRET });
    expect(() => load(null)).toThrow(/both/);
    expect(() => load(CONFIG, '')).toThrow(/both/);
  });

  it('names what does not fit the policies', () => {
    expect(() => load({ ...CONFIG, projects: { SUP: 'nope' } })).toThrow(/projects\.SUP: policy "nope"/);
    expect(() => load({ ...CONFIG, projects: {} })).toThrow(/at least one project/);
    expect(() => load({ ...CONFIG, pausedStatuses: { Pending: 'LUNCH' } })).toThrow(/Pending: .*only allows/);
    expect(() => load({ ...CONFIG, pausedStatuses: { closed: 'PENDING_VENDOR' } })).toThrow(/also in resolved/);
    expect(() => load({ ...CONFIG, resolvedStatuses: undefined })).toThrow(/resolvedStatuses/);
  });
});
