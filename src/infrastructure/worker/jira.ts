import { createHmac, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { DateTime } from 'luxon';
import { z } from 'zod';
import { InvalidStateTransitionError } from '../../domain/errors.js';
import type {
  SlaPolicyConfig,
  TicketEvent,
  TicketLifecycleState,
} from '../../domain/types.js';
import type { EscalationWorker, WorkerLogger } from './escalation-worker.js';
import type { WorkerStore } from './store.js';

/** Jira sends whole issues, which can be large. */
const BODY_LIMIT = 10 * 1024 * 1024;
/** From this retry on, a webhook that doesn't fit is no longer explained by a late earlier one. */
const LAST_WAITING_RETRY = 2;

export const JiraConfigSchema = z.strictObject({
  /** The policy for the issues of each project, by project key. Other projects are ignored. */
  projects: z
    .record(z.string().min(1), z.string().min(1))
    .refine((projects) => Object.keys(projects).length > 0, 'must name at least one project'),
  /** Status names that pause the clock, with the pause reason. */
  pausedStatuses: z.record(z.string().min(1), z.string().min(1)).default({}),
  /** Status names in which an issue is finished. */
  resolvedStatuses: z.array(z.string().min(1)).min(1),
  /** The policy's name for a Jira priority, where they differ. */
  priorities: z.record(z.string().min(1), z.string().min(1)).default({}),
});
export type JiraConfig = z.infer<typeof JiraConfigSchema>;

/** Check that a Jira configuration fits the policies it refers to. Returns the problems. */
export function checkJiraConfig(
  config: JiraConfig,
  policies: readonly SlaPolicyConfig[],
): string[] {
  const problems: string[] = [];
  for (const [project, policyId] of Object.entries(config.projects)) {
    const policy = policies.find((p) => p.id === policyId);
    if (!policy) {
      problems.push(`projects.${project}: policy "${policyId}" does not exist`);
      continue;
    }
    for (const [status, reason] of Object.entries(config.pausedStatuses)) {
      if (policy.pauseReasons.length > 0 && !policy.pauseReasons.includes(reason)) {
        problems.push(
          `pausedStatuses.${status}: policy "${policyId}" only allows ${policy.pauseReasons.join(', ')}`,
        );
      }
    }
  }
  const resolved = new Set(config.resolvedStatuses.map(normalize));
  for (const status of Object.keys(config.pausedStatuses)) {
    if (resolved.has(normalize(status))) {
      problems.push(`pausedStatuses.${status}: is also in resolvedStatuses`);
    }
  }
  return problems;
}

const NamedSchema = z.object({ name: z.string() });
const ChangeSchema = z
  .object({ field: z.string() })
  .loose()
  .transform((item) => ({
    field: item.field.toLowerCase(),
    from: ownString(item, 'fromString'),
    // Every object inherits a toString method, so only the item's own value counts.
    to: ownString(item, 'toString'),
  }));

const JiraWebhookSchema = z.object({
  timestamp: z.number().int().positive(),
  webhookEvent: z.string(),
  issue: z.object({
    key: z.string().min(1),
    fields: z.object({
      project: z.object({ key: z.string() }),
      status: NamedSchema.extend({
        statusCategory: z.object({ key: z.string() }).optional(),
      }),
      priority: NamedSchema.nullish(),
      // Comment webhooks leave these two out.
      created: z.string().optional(),
      reporter: z.object({ accountId: z.string().optional() }).nullish(),
    }),
  }),
  changelog: z.object({ id: z.coerce.string(), items: z.array(ChangeSchema) }).optional(),
  comment: z
    .object({
      id: z.coerce.string(),
      created: z.string(),
      author: z.object({ accountId: z.string().optional(), accountType: z.string().optional() }),
      /** Jira Service Management: false for an internal note. */
      jsdPublic: z.boolean().optional(),
      /** Set when only a role or group can see the comment. */
      visibility: z.unknown().optional(),
    })
    .optional(),
});
type JiraWebhook = z.infer<typeof JiraWebhookSchema>;

const ISSUE_EVENTS = ['jira:issue_created', 'jira:issue_updated', 'jira:issue_deleted'];

export type JiraOutcome =
  | { result: 'applied'; ticketId: string; addedEvents: number }
  | { result: 'ignored'; reason: string }
  /** An earlier webhook seems to be missing, so ask Jira to send this one again later. */
  | { result: 'retry'; reason: string };

type Phase = 'OPEN' | 'PAUSED' | 'RESOLVED';

/**
 * Turns Jira webhooks into ticket events. Jira doesn't promise to deliver webhooks in order, so
 * one that doesn't follow from what is stored is sent back for a retry. If it still doesn't
 * fit after that, an earlier one was lost and the ticket is brought to the status Jira reports.
 */
export class JiraConnector {
  private readonly paused: ReadonlyMap<string, string>;
  private readonly resolved: ReadonlySet<string>;
  private readonly priorities: ReadonlyMap<string, string>;
  private readonly projects: ReadonlyMap<string, SlaPolicyConfig>;

  constructor(
    private readonly options: {
      config: JiraConfig;
      policies: readonly SlaPolicyConfig[];
      worker: EscalationWorker;
      store: WorkerStore;
      logger: WorkerLogger;
    },
  ) {
    const { config, policies } = options;
    const normalized = (record: Record<string, string>) =>
      new Map(Object.entries(record).map(([name, value]) => [normalize(name), value]));
    this.paused = normalized(config.pausedStatuses);
    this.resolved = new Set(config.resolvedStatuses.map(normalize));
    this.priorities = normalized(config.priorities);
    this.projects = new Map(
      Object.entries(config.projects).map(([key, id]) => [key, policies.find((p) => p.id === id)!]),
    );
  }

  public receive(body: unknown, retry: number): JiraOutcome {
    const { webhookEvent } = z.object({ webhookEvent: z.string() }).parse(body);
    if (!ISSUE_EVENTS.includes(webhookEvent) && webhookEvent !== 'comment_created') {
      return { result: 'ignored', reason: `${webhookEvent} webhooks aren't used` };
    }
    const webhook = JiraWebhookSchema.parse(body);
    const waiting = retry < LAST_WAITING_RETRY;
    try {
      return webhookEvent === 'comment_created'
        ? this.comment(webhook, waiting)
        : this.issue(webhook, waiting);
    } catch (err) {
      if (!(err instanceof InvalidStateTransitionError)) {
        throw err;
      }
      // Something later is already stored.
      return waiting
        ? { result: 'retry', reason: err.message }
        : { result: 'ignored', reason: err.message };
    }
  }

  private issue(webhook: JiraWebhook, waiting: boolean): JiraOutcome {
    const { store } = this.options;
    const { issue, changelog, timestamp, webhookEvent } = webhook;
    const changes = webhookEvent === 'jira:issue_updated' ? (changelog?.items ?? []) : [];
    const moved = changes.find((c) => c.field === 'key');
    if (moved?.from && moved.from !== issue.key) {
      // A move gives the issue a new key, and so a new ticket here.
      this.close(moved.from, `jira:moved:${changelog!.id}`, timestamp);
    }
    if (webhookEvent === 'jira:issue_deleted') {
      return this.close(issue.key, 'jira:deleted', timestamp);
    }

    const projectPolicy = this.projects.get(issue.fields.project.key);
    if (!projectPolicy) {
      return { result: 'ignored', reason: `project ${issue.fields.project.key} isn't configured` };
    }
    // A ticket keeps the policy it started with when the configuration changes.
    const policyId = store.getTicket(issue.key)?.policyId ?? projectPolicy.id;
    const policy = this.options.policies.find((p) => p.id === policyId) ?? projectPolicy;
    const status = changes.find((c) => c.field === 'status');
    const priority = changes.find((c) => c.field === 'priority');

    const stored = store.listEvents(issue.key);
    const isNew = stored.length === 0;
    const events = isNew ? this.open(webhook, policy, status, priority) : [];
    if (!changelog || stored.some((e) => e.eventKey.startsWith(`jira:change:${changelog.id}:`))) {
      return this.apply(issue.key, isNew ? policy.id : undefined, events);
    }

    const add = (type: TicketEvent['type'], extra: Partial<TicketEvent> = {}) =>
      events.push({
        eventKey: `jira:change:${changelog.id}:${type}`,
        type,
        timestamp: toIso(timestamp),
        ...extra,
      });
    if (priority) {
      const name = this.priority(priority.to, policy, issue.key);
      if (name !== undefined) {
        add('PRIORITY_CHANGED', { priority: name });
      }
    }
    if (status) {
      const before = this.options.worker.evaluateEvents(
        issue.key,
        policyId,
        [...stored, ...events],
        timestamp,
      );
      const from = this.phase(status.from);
      if (before.currentState !== from && waiting) {
        return {
          result: 'retry',
          reason: `${issue.key} should be ${from} before this change, but is ${before.currentState}`,
        };
      }
      const name = status.to ?? issue.fields.status.name;
      const to =
        // Jira's own category catches finished statuses that the configuration misses.
        issue.fields.status.name === name &&
        issue.fields.status.statusCategory?.key === 'done' &&
        this.phase(name) === 'OPEN'
          ? 'RESOLVED'
          : this.phase(name);
      for (const type of steps(before.currentState, to)) {
        add(type, type === 'PAUSED' ? { reason: this.paused.get(normalize(name))! } : {});
      }
    }
    return this.apply(issue.key, isNew ? policy.id : undefined, events);
  }

  /** Count the first public comment by an agent as the first response. */
  private comment(webhook: JiraWebhook, waiting: boolean): JiraOutcome {
    const { store } = this.options;
    const { issue, comment } = webhook;
    if (!comment) {
      return { result: 'ignored', reason: 'the webhook has no comment' };
    }
    if (!this.projects.has(issue.fields.project.key)) {
      return { result: 'ignored', reason: `project ${issue.fields.project.key} isn't configured` };
    }
    const { accountId, accountType } = comment.author;
    if (comment.jsdPublic === false || comment.visibility !== undefined) {
      return { result: 'ignored', reason: 'the comment is internal' };
    }
    if (accountType !== undefined && accountType !== 'atlassian') {
      return { result: 'ignored', reason: `the comment is by a ${accountType} account` };
    }

    const stored = store.listEvents(issue.key);
    if (stored.length === 0) {
      return waiting
        ? { result: 'retry', reason: `${issue.key} isn't known yet` }
        : { result: 'ignored', reason: `${issue.key} isn't known` };
    }
    const opened = stored.find((e) => e.type === 'OPENED');
    if (accountId !== undefined && opened?.metadata?.reporter === accountId) {
      return { result: 'ignored', reason: 'the comment is by the reporter' };
    }
    const at = parseJiraTime(comment.created);
    const { currentState, firstResponseAtUtc } = this.options.worker.evaluateEvents(
      issue.key,
      store.getTicket(issue.key)!.policyId,
      stored,
      at,
    );
    if (firstResponseAtUtc !== null || currentState === 'RESOLVED') {
      return { result: 'ignored', reason: 'the first response is no longer awaited' };
    }
    return this.apply(issue.key, undefined, [
      { eventKey: `jira:comment:${comment.id}`, type: 'FIRST_RESPONSE', timestamp: toIso(at) },
    ]);
  }

  /**
   * The events that open an issue seen for the first time. Its history before this webhook is
   * unknown, so an issue that is already paused or finished counts as such since its creation.
   */
  private open(
    { issue }: JiraWebhook,
    policy: SlaPolicyConfig,
    status: { from: string | null } | undefined,
    priority: { from: string | null } | undefined,
  ): TicketEvent[] {
    const { fields } = issue;
    const timestamp = toIso(parseJiraTime(fields.created ?? ''));
    const name = this.priority(
      priority ? priority.from : (fields.priority?.name ?? null),
      policy,
      issue.key,
    );
    const statusName = status ? status.from : fields.status.name;
    const reporter = fields.reporter?.accountId;
    return [
      {
        eventKey: 'jira:opened',
        type: 'OPENED',
        timestamp,
        ...(name !== undefined && { priority: name }),
        ...(reporter !== undefined && { metadata: { reporter } }),
      },
      ...steps('OPEN', this.phase(statusName)).map((type) => ({
        eventKey: `jira:opened:${type}`,
        type,
        timestamp,
        ...(type === 'PAUSED' && { reason: this.paused.get(normalize(statusName ?? ''))! }),
      })),
    ];
  }

  /** Stop the clocks of an issue that was deleted or moved away. */
  private close(ticketId: string, eventKey: string, timestamp: number): JiraOutcome {
    const { store, worker } = this.options;
    const ticket = store.getTicket(ticketId);
    if (!ticket || worker.evaluate(ticketId, ticket.policyId).currentState === 'RESOLVED') {
      return { result: 'ignored', reason: `${ticketId} isn't open here` };
    }
    return this.apply(ticketId, undefined, [
      { eventKey, type: 'RESOLVED', timestamp: toIso(timestamp) },
    ]);
  }

  private apply(ticketId: string, policyId: string | undefined, events: TicketEvent[]): JiraOutcome {
    if (events.length === 0) {
      return { result: 'ignored', reason: 'nothing changed for the SLA' };
    }
    const { addedEvents } = this.options.worker.ingest(ticketId, policyId, events);
    return { result: 'applied', ticketId, addedEvents };
  }

  private phase(status: string | null): Phase {
    const name = normalize(status ?? '');
    return this.resolved.has(name) ? 'RESOLVED' : this.paused.has(name) ? 'PAUSED' : 'OPEN';
  }

  /** The policy's name for a Jira priority, or undefined when the policy doesn't know it. */
  private priority(
    jiraName: string | null,
    policy: SlaPolicyConfig,
    ticketId: string,
  ): string | undefined {
    if (jiraName === null || jiraName === '') {
      return undefined;
    }
    const name = this.priorities.get(normalize(jiraName)) ?? jiraName;
    if (policy.priorityMilestones && !Object.hasOwn(policy.priorityMilestones, name)) {
      this.options.logger.warn(
        { ticketId, priority: name, policyId: policy.id },
        'Ignored a Jira priority that the policy does not define',
      );
      return undefined;
    }
    return name;
  }
}

/** Add POST /jira/webhook. Jira signs each request instead of sending the worker's token. */
export function registerJiraWebhook(
  app: FastifyInstance,
  options: { connector: JiraConnector; secret: string },
): void {
  void app.register(async (scope) => {
    // The signature covers the exact bytes, so check it before parsing.
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', { parseAs: 'buffer' }, (_request, body, done) => done(null, body));

    scope.post('/jira/webhook', { bodyLimit: BODY_LIMIT }, async (request, reply) => {
      const body = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
      const signature = request.headers['x-hub-signature'];
      if (!hasValidSignature(body, signature, options.secret)) {
        throw requestError(401, 'The X-Hub-Signature header is missing or wrong.');
      }
      let json: unknown;
      try {
        json = JSON.parse(body.toString('utf8'));
      } catch {
        throw requestError(400, 'The body is not valid JSON.');
      }
      const retry = Number(request.headers['x-atlassian-webhook-retry'] ?? 0) || 0;
      const outcome = options.connector.receive(json, retry);
      request.log.info(outcome, 'Jira webhook');
      // Jira sends a webhook again after a 409.
      return reply.status(outcome.result === 'retry' ? 409 : 200).send(outcome);
    });
  });
}

function hasValidSignature(body: Buffer, header: unknown, secret: string): boolean {
  const expected = Buffer.from(`sha256=${createHmac('sha256', secret).update(body).digest('hex')}`);
  const actual = Buffer.from(typeof header === 'string' ? header : '');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function requestError(statusCode: number, message: string): Error {
  return Object.assign(new Error(message), {
    statusCode,
    code: statusCode === 401 ? 'UNAUTHORIZED' : 'BAD_REQUEST',
  });
}

/** The events that take a ticket from one state to another. */
function steps(from: TicketLifecycleState, to: Phase): ('PAUSED' | 'RESUMED' | 'RESOLVED' | 'REOPENED')[] {
  if (from === to) {
    return [];
  }
  if (to === 'RESOLVED') {
    return ['RESOLVED'];
  }
  if (from === 'RESOLVED') {
    return to === 'PAUSED' ? ['REOPENED', 'PAUSED'] : ['REOPENED'];
  }
  return to === 'PAUSED' ? ['PAUSED'] : ['RESUMED'];
}

function ownString(item: object, key: string): string | null {
  const value: unknown = Object.hasOwn(item, key) ? item[key as keyof typeof item] : null;
  return typeof value === 'string' ? value : null;
}

const normalize = (name: string): string => name.trim().toLowerCase();
const toIso = (ms: number): string => new Date(ms).toISOString();

/** Jira writes offsets without a colon, as in 2026-03-16T10:00:00.000-0400. */
function parseJiraTime(value: string): number {
  const time = DateTime.fromISO(value, { setZone: true });
  if (!time.isValid) {
    throw requestError(400, `"${value}" is not a time.`);
  }
  return time.toMillis();
}
