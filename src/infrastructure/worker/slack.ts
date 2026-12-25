import type { SlaMetric, TriggeredMilestone } from '../../domain/types.js';
import { postJson, type WebhookSender } from './webhook.js';

/** Slack allows one message per second per channel, with short bursts. */
export const SLACK_GAP_MS = 1_000;

const MAX_HEADER_LENGTH = 150;
const MAX_TEXT_LENGTH = 500;

const METRIC_NAMES: Record<SlaMetric, string> = {
  FIRST_RESPONSE: 'First response',
  RESOLUTION: 'Resolution',
};

/** The parts of a webhook body that a Slack message shows. */
interface EscalationBody {
  data: {
    ticketId: string;
    policyId: string;
    currentPriority: string | null;
    milestone: TriggeredMilestone;
    reminder?: { number: number };
  };
}

/** Send escalations to a Slack channel through an incoming webhook, whose URL is itself the secret. */
export function createSlackSender(options: { url: string; timeoutMs: number }): WebhookSender {
  return async (_id, body) => {
    const message = buildSlackMessage(JSON.parse(body) as EscalationBody);
    const result = await postJson(options.url, JSON.stringify(message), {}, options.timeoutMs);
    if ('error' in result) {
      return { ok: false, error: result.error };
    }
    const { response, text } = result;
    if (response.ok) {
      return { ok: true };
    }
    // Slack explains a failure with a short code, such as "no_service" for a removed webhook.
    const code = /^[a-z_]{1,50}$/.test(text) ? `: ${text}` : '';
    const retryAfter = Number(response.headers.get('retry-after'));
    return {
      ok: false,
      error: `HTTP ${response.status}${code}`,
      ...(retryAfter > 0 && { retryAfterMs: retryAfter * 1_000 }),
    };
  };
}

export function buildSlackMessage({ data }: EscalationBody): object {
  const { milestone, reminder, ticketId } = data;
  const breached = milestone.severity === 'BREACH';
  const title = [
    `${breached ? '🔴' : '🟡'} ${reminder ? `Reminder ${reminder.number}: ` : ''}SLA ${breached ? 'breach' : 'warning'}`,
    ticketId,
  ].join(' · ');
  const triggeredAt = Math.floor(Date.parse(milestone.triggeredAtUtc) / 1_000);

  const fields: [label: string, mrkdwn: string][] = [
    ['Metric', METRIC_NAMES[milestone.metric]],
    ['Business time used', formatMinutes(milestone.elapsedBusinessMinutesAtEvaluation)],
    // Slack shows this in each reader's own time zone.
    [
      'Triggered',
      `<!date^${triggeredAt}^{date_short_pretty} {time}|${milestone.triggeredAtUtc}>`,
    ],
    ['Tier', String(milestone.escalationTier)],
  ];
  if (data.currentPriority !== null) {
    fields.push(['Priority', escapeText(data.currentPriority)]);
  }
  if (milestone.notifyTarget !== undefined) {
    fields.push(['For', escapeText(milestone.notifyTarget)]);
  }

  return {
    // Shown in notifications.
    text: escapeText(`${title} · ${milestone.name}`),
    blocks: [
      { type: 'header', text: plainText(title, MAX_HEADER_LENGTH) },
      { type: 'section', text: plainText(milestone.name, MAX_TEXT_LENGTH) },
      {
        type: 'section',
        fields: fields.map(([label, value]) => ({
          type: 'mrkdwn',
          text: `*${label}*\n${value}`,
          verbatim: true,
        })),
      },
      { type: 'context', elements: [plainText(`Policy: ${data.policyId}`, MAX_TEXT_LENGTH)] },
    ],
  };
}

function plainText(text: string, maxLength: number): object {
  return { type: 'plain_text', text: truncate(text, maxLength), emoji: false };
}

/** Escape Slack's control characters, so that ticket data can't mention a channel or add a link. */
function escapeText(text: string): string {
  return truncate(text, MAX_TEXT_LENGTH)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function truncate(text: string, maxLength: number): string {
  if (text.length <= maxLength) {
    return text;
  }
  // Don't leave half of an emoji at the end.
  return `${text.slice(0, maxLength - 1).replace(/[\uD800-\uDBFF]$/, '')}…`;
}

function formatMinutes(total: number): string {
  const hours = Math.floor(total / 60);
  const minutes = Math.floor(total % 60);
  return [hours > 0 && `${hours}h`, (minutes > 0 || hours === 0) && `${minutes}m`]
    .filter(Boolean)
    .join(' ');
}
