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

export type SendResult =
  | { ok: true }
  /** With retryAfterMs, the receiver asked not to be called again before then. */
  | { ok: false; error: string; retryAfterMs?: number };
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
    const result = await postJson(
      options.url,
      body,
      {
        'webhook-id': id,
        'webhook-timestamp': String(timestamp),
        'webhook-signature': signWebhook(key, id, timestamp, body),
      },
      options.timeoutMs,
    );
    if ('error' in result) {
      return { ok: false, error: result.error };
    }
    const { ok, status } = result.response;
    return ok ? { ok: true } : { ok: false, error: `HTTP ${status}` };
  };
}

/** POST a JSON body. Returns the response, with the start of its text if it failed, or why there was none. */
export async function postJson(
  url: string,
  body: string,
  headers: Record<string, string>,
  timeoutMs: number,
): Promise<{ response: Response; text: string } | { error: string }> {
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'user-agent': 'sla-escalation-worker',
        ...headers,
      },
      body,
      // A redirect counts as a failure, so payloads only go to the configured URL.
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    return { response, text: await readError(response) };
  } catch (err) {
    return { error: describeFetchError(err) };
  }
}

/** Read the first chunk of a failed response and drop the rest. The status is what matters. */
async function readError(response: Response): Promise<string> {
  if (response.ok) {
    await response.body?.cancel();
    return '';
  }
  const reader = response.body?.getReader();
  try {
    const chunk = await reader?.read();
    return new TextDecoder().decode(chunk?.value as Uint8Array | undefined).trim();
  } catch {
    return '';
  } finally {
    reader?.cancel().catch(() => {});
  }
}

function describeFetchError(err: unknown): string {
  if (!(err instanceof Error)) {
    return String(err);
  }
  // fetch reports "fetch failed" and keeps the useful part (e.g. ECONNREFUSED) in the cause.
  const cause = err.cause as { code?: string; message?: string } | undefined;
  const detail = cause?.code ?? cause?.message;
  return detail ? `${err.message}: ${detail}` : err.message;
}
