import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { SlaPolicyConfigSchema } from '../../application/schemas.js';
import { DEFAULT_POLICIES } from '../../domain/default-policies.js';
import { EscalationEngine } from '../../domain/escalation-engine.js';
import type { SlaPolicyConfig } from '../../domain/types.js';
import { checkJiraConfig, JiraConfigSchema, type JiraConfig } from './jira.js';
import { parseWebhookSecret } from './webhook.js';

const WebhookUrlSchema = z.string().refine((value) => {
  const url = URL.canParse(value) ? new URL(value) : null;
  return url !== null && /^https?:$/.test(url.protocol) && !url.username && !url.password;
}, 'must be an http(s) URL without a username or password');

const WebhookSecretSchema = z.string().superRefine((value, ctx) => {
  try {
    parseWebhookSecret(value);
  } catch (err) {
    ctx.addIssue({ code: 'custom', message: (err as Error).message });
  }
});

const SLACK_HOSTS = ['hooks.slack.com', 'hooks.slack-gov.com'];
const SlackUrlSchema = z.string().refine((value) => {
  const url = URL.canParse(value) ? new URL(value) : null;
  return url !== null && url.protocol === 'https:' && SLACK_HOSTS.includes(url.host);
}, 'must be a Slack incoming webhook URL (https://hooks.slack.com/services/...)');

const TargetSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('webhook').optional(),
    url: WebhookUrlSchema,
    secret: WebhookSecretSchema,
  }),
  z.strictObject({ type: z.literal('slack'), url: SlackUrlSchema }),
]);
const TargetsSchema = z.record(z.string().min(1), TargetSchema);

const EnvSchema = z.object({
  WEBHOOK_URL: WebhookUrlSchema.optional(),
  WEBHOOK_SECRET: WebhookSecretSchema.optional(),
  SLACK_WEBHOOK_URL: SlackUrlSchema.optional(),
  WORKER_TARGETS_FILE: z.string().min(1).optional(),
  JIRA_CONFIG_FILE: z.string().min(1).optional(),
  JIRA_WEBHOOK_SECRET: z.string().min(16, 'must be at least 16 characters').optional(),
  WORKER_API_TOKEN: z.string().min(24, 'must be at least 24 characters'),
  WORKER_DB_PATH: z.string().min(1).default('./data/worker.db'),
  WORKER_POLICIES_FILE: z.string().min(1).optional(),
  WORKER_HOST: z.string().min(1).default('127.0.0.1'),
  WORKER_PORT: z.coerce.number().int().min(0).max(65_535).default(3100),
  WORKER_POLL_MS: z.coerce.number().int().min(100).max(60_000).default(1_000),
  WORKER_REMINDER_MINUTES: z.coerce.number().int().min(0).max(100_000).default(60),
  WORKER_REMINDER_LIMIT: z.coerce.number().int().min(1).max(100).default(5),
  WORKER_RETENTION_DAYS: z.coerce.number().min(0).max(36_500).default(90),
  WORKER_MAX_LATE_HOURS: z.coerce.number().positive().default(24),
});

export type WorkerConfig = z.infer<typeof EnvSchema>;

export function loadConfig(env: NodeJS.ProcessEnv): WorkerConfig {
  // An empty variable means "not set", which is how Docker Compose passes missing ones.
  const present = Object.fromEntries(Object.entries(env).filter(([, value]) => value !== ''));
  const result = EnvSchema.safeParse(present);
  if (!result.success) {
    throw new Error(`Invalid worker configuration:\n${listProblems(result.error)}`);
  }
  return result.data;
}

/** One line per problem, naming the field but never its value, which may be a secret. */
function listProblems(error: z.ZodError): string {
  return error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n');
}

export type WebhookTarget = z.infer<typeof TargetSchema>;

/** Where webhooks go when their notify target isn't in the targets file. */
export function defaultTarget(config: WorkerConfig): WebhookTarget {
  const { WEBHOOK_URL: url, WEBHOOK_SECRET: secret, SLACK_WEBHOOK_URL: slackUrl } = config;
  if (slackUrl !== undefined && url === undefined) {
    return { type: 'slack', url: slackUrl };
  }
  if (slackUrl === undefined && url !== undefined && secret !== undefined) {
    return { url, secret };
  }
  throw new Error(
    'Invalid worker configuration:\n  Set either WEBHOOK_URL and WEBHOOK_SECRET, or SLACK_WEBHOOK_URL.',
  );
}

/** Load the notify targets that have their own webhook from a JSON object, keyed by name. */
export function loadTargets(path: string | undefined): ReadonlyMap<string, WebhookTarget> {
  if (!path) {
    return new Map();
  }
  const text = readFileSync(path, 'utf8');
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    // The parser's own message quotes the file, which holds secrets.
    throw new Error(`Invalid webhook targets in ${path}: not valid JSON.`);
  }
  const result = TargetsSchema.safeParse(json);
  if (!result.success) {
    throw new Error(`Invalid webhook targets in ${path}:\n${listProblems(result.error)}`);
  }
  return new Map(Object.entries(result.data));
}

/** Load the Jira settings, or null when the connector is off. */
export function loadJira(
  config: WorkerConfig,
  policies: readonly SlaPolicyConfig[],
): { config: JiraConfig; secret: string } | null {
  const { JIRA_CONFIG_FILE: path, JIRA_WEBHOOK_SECRET: secret } = config;
  if (path === undefined && secret === undefined) {
    return null;
  }
  if (path === undefined || secret === undefined) {
    throw new Error(
      'Invalid worker configuration:\n  Set both JIRA_CONFIG_FILE and JIRA_WEBHOOK_SECRET, or neither.',
    );
  }
  const result = JiraConfigSchema.safeParse(JSON.parse(readFileSync(path, 'utf8')));
  if (!result.success) {
    throw new Error(`Invalid Jira configuration in ${path}:\n${listProblems(result.error)}`);
  }
  const problems = checkJiraConfig(result.data, policies);
  if (problems.length > 0) {
    throw new Error(`Invalid Jira configuration in ${path}:\n  ${problems.join('\n  ')}`);
  }
  return { config: result.data, secret };
}

/** Names that no milestone notifies, which usually means a typo. */
export function findUnusedTargets(
  names: Iterable<string>,
  policies: readonly SlaPolicyConfig[],
): string[] {
  const used = new Set(
    policies
      .flatMap((p) => [...p.milestones, ...Object.values(p.priorityMilestones ?? {}).flat()])
      .map((m) => m?.notifyTarget),
  );
  return [...names].filter((name) => !used.has(name));
}

/** Load policies from a JSON array, or use the built-in illustrative ones. */
export function loadPolicies(path: string | undefined): readonly SlaPolicyConfig[] {
  if (!path) {
    return DEFAULT_POLICIES;
  }
  const policies: SlaPolicyConfig[] = z
    .array(SlaPolicyConfigSchema)
    .min(1)
    .parse(JSON.parse(readFileSync(path, 'utf8')));
  const ids = new Set<string>();
  for (const policy of policies) {
    EscalationEngine.validatePolicy(policy);
    if (ids.has(policy.id)) {
      throw new Error(`Policy id "${policy.id}" appears more than once in ${path}.`);
    }
    ids.add(policy.id);
  }
  return policies;
}
