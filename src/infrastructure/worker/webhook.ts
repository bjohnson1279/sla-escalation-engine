import { createHmac } from 'node:crypto';

const SECRET_PREFIX = 'whsec_';

/**
 * Decode a Standard Webhooks signing secret: "whsec_" followed by 24-64 base64-encoded bytes.
 * See https://www.standardwebhooks.com
 */
export function parseWebhookSecret(secret: string): Buffer {
  const encoded = secret.startsWith(SECRET_PREFIX) ? secret.slice(SECRET_PREFIX.length) : '';
  const key = Buffer.from(encoded, 'base64');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded) || key.length < 24 || key.length > 64) {
    throw new Error('Webhook secret must be "whsec_" followed by 24-64 base64-encoded bytes.');
  }
  return key;
}

export function signWebhook(key: Buffer, id: string, timestampSeconds: number, body: string): string {
  const signature = createHmac('sha256', key)
    .update(`${id}.${timestampSeconds}.${body}`)
    .digest('base64');
  return `v1,${signature}`;
}

export type SendResult = { ok: true } | { ok: false; error: string };
export type WebhookSender = (id: string, body: string) => Promise<SendResult>;

export interface WebhookOptions {
  url: string;
  secret: string;
  timeoutMs: number;
  now?: () => number;
}

export function createWebhookSender(options: WebhookOptions): WebhookSender {
  const key = parseWebhookSecret(options.secret);
  const now = options.now ?? Date.now;

  return async (id, body) => {
    const timestamp = Math.floor(now() / 1000);
    try {
      const response = await fetch(options.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'user-agent': 'sla-escalation-worker',
          'webhook-id': id,
          'webhook-timestamp': String(timestamp),
          'webhook-signature': signWebhook(key, id, timestamp, body),
        },
        body,
        // A redirect counts as a failure, so signed payloads only go to the configured URL.
        redirect: 'manual',
        signal: AbortSignal.timeout(options.timeoutMs),
      });
      await response.body?.cancel();
      return response.ok ? { ok: true } : { ok: false, error: `HTTP ${response.status}` };
    } catch (err) {
      return { ok: false, error: describeFetchError(err) };
    }
  };
}

function describeFetchError(err: unknown): string {
  if (!(err instanceof Error)) {
    return String(err);
  }
  // fetch reports "fetch failed" and keeps the useful part (e.g. ECONNREFUSED) in the cause.
  const cause = err.cause as { code?: unknown; message?: unknown } | undefined;
  const detail = cause?.code ?? cause?.message;
  return detail ? `${err.message}: ${String(detail)}` : err.message;
}
