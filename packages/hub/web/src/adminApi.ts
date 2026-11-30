// Calls for the two organisation-admin surfaces: Node enrollment tokens (`nodes:enroll`,
// ADR-0016) and v1 webhooks (`webhooks:manage`, ADR-0028). Both go through `hubFetch`, which adds
// the cookie session's `X-Xenon-CSRF` or the pasted key.

import { clearApiKeyAndSignalUnauth, hubFetch, type ApiError } from './api';
import { classifyFailure, failureText, parseJson } from './auth';
import type { CreatedEnrollmentToken, EnrollmentToken } from './enrollmentModel';
import type { SsoConfigView, SsoSavePayload } from './ssoModel';
import type {
  DeliveryView,
  WebhookEventInfo,
  WebhookTestResult,
  WebhookView,
} from './webhookModel';

async function adminFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await hubFetch(path, {
    ...init,
    headers: {
      Accept: 'application/json',
      ...((init.headers as Record<string, string> | undefined) ?? {}),
    },
  });
  const raw = await res.text().catch(() => '');
  if (!res.ok) {
    const err: ApiError = new Error(failureText(res.status, res.statusText, raw));
    err.status = res.status;
    // The Hub names the field a 400 is about; a form shows the message beside it.
    (err as { field?: string }).field = (parseJson(raw) as { field?: string } | null)?.field;
    err.kind = classifyFailure(res.status);
    (err as { body?: unknown }).body = parseJson(raw);
    if (err.kind === 'unauthenticated') clearApiKeyAndSignalUnauth();
    throw err;
  }
  return (raw ? JSON.parse(raw) : undefined) as T;
}

const json = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

const id = encodeURIComponent;

// ───────── Node enrollment tokens ─────────
export const fetchEnrollmentTokens = (): Promise<EnrollmentToken[]> =>
  adminFetch<{ tokens: EnrollmentToken[] }>('/v1/node-enrollment-tokens').then(
    (r) => r.tokens ?? [],
  );

/** The answer holds the token, once. Keep it in component state only. */
export const createEnrollmentToken = (body: {
  name?: string;
  expiresInMinutes: number;
}): Promise<CreatedEnrollmentToken> =>
  adminFetch<CreatedEnrollmentToken>('/v1/node-enrollment-tokens', json('POST', body));

export const revokeEnrollmentToken = (tokenId: string): Promise<void> =>
  adminFetch<void>(`/v1/node-enrollment-tokens/${id(tokenId)}`, { method: 'DELETE' });

// ───────── v1 webhooks ─────────
export const fetchWebhookEvents = (): Promise<WebhookEventInfo[]> =>
  adminFetch<{ events: WebhookEventInfo[] }>('/v1/webhooks/events').then((r) => r.events ?? []);

export const fetchV1Webhooks = (): Promise<WebhookView[]> =>
  adminFetch<{ webhooks: WebhookView[] }>('/v1/webhooks').then((r) => r.webhooks ?? []);

/** The answer holds the signing secret, once. */
export const createV1Webhook = (
  body: Record<string, unknown>,
): Promise<{ webhook: WebhookView; secret: string }> =>
  adminFetch('/v1/webhooks', json('POST', body));

export const updateV1Webhook = (
  webhookId: string,
  body: Record<string, unknown>,
): Promise<WebhookView> => adminFetch(`/v1/webhooks/${id(webhookId)}`, json('PATCH', body));

export const deleteV1Webhook = (webhookId: string): Promise<void> =>
  adminFetch<void>(`/v1/webhooks/${id(webhookId)}`, { method: 'DELETE' });

export const rotateWebhookSecret = (webhookId: string): Promise<{ secret: string }> =>
  adminFetch(`/v1/webhooks/${id(webhookId)}/rotate-secret`, { method: 'POST' });

/** Answers 200 whether or not the sample arrived: read `delivered`. */
export const testV1Webhook = (webhookId: string): Promise<WebhookTestResult> =>
  adminFetch(`/v1/webhooks/${id(webhookId)}/test`, json('POST', {}));

export interface DeliveryPage {
  deliveries: DeliveryView[];
  nextBefore: string | null;
}

export const fetchDeliveries = (
  webhookId: string,
  query: { status?: string; before?: string; limit?: number } = {},
): Promise<DeliveryPage> => {
  const q = new URLSearchParams();
  if (query.status) q.set('status', query.status);
  if (query.before) q.set('before', query.before);
  if (query.limit) q.set('limit', String(query.limit));
  const qs = q.toString();
  return adminFetch(`/v1/webhooks/${id(webhookId)}/deliveries${qs ? `?${qs}` : ''}`);
};

export const redeliver = (webhookId: string, deliveryId: string): Promise<DeliveryView> =>
  adminFetch(`/v1/webhooks/${id(webhookId)}/deliveries/${id(deliveryId)}/redeliver`, {
    method: 'POST',
  });

/** What to say for a 403 or 404 from these routes; any other failure speaks for itself. */
export function plainFailure(err: unknown, thing: string): string {
  const e = err as ApiError | null;
  if (e?.status === 403) {
    return `Your role cannot manage ${thing}. Ask an administrator of this organisation.`;
  }
  return e?.message ?? String(err);
}

// ───────── AI provider (`ai:manage`, ADR-0043) ─────────
export type AiProviderId = 'anthropic' | 'openai' | 'gemini' | 'ollama';

export interface AiProviderInfo {
  id: AiProviderId;
  name: string;
  keyRequired: boolean;
  baseUrl: { allowed: boolean; default: string };
  defaultModel: string;
  models: string[];
  note: string;
}

export interface AiSettingsView {
  provider: AiProviderId | null;
  model: string | null;
  baseUrl: string | null;
  diagnosis: boolean;
  sendScreenshots: boolean;
  sendPageSource: boolean;
  source: 'organisation' | 'environment' | null;
  key: { set: boolean; hint: string | null; from: 'organisation' | 'environment' | null };
  effective: { provider: AiProviderId; model: string; baseUrl: string | null } | null;
  off: string | null;
  canStoreKey: boolean;
  allowPrivate: boolean;
  providers: AiProviderInfo[];
  updatedAt: string | null;
}

export interface AiTestResult {
  ok: boolean;
  provider: AiProviderId;
  model: string;
  latencyMs: number;
  message: string;
}

export const fetchAiSettings = (): Promise<AiSettingsView> => adminFetch('/v1/ai/settings');

/** `apiKey` goes to the Hub once and is never read back. */
export const saveAiSettings = (body: Record<string, unknown>): Promise<AiSettingsView> =>
  adminFetch('/v1/ai/settings', json('PUT', body));

export const resetAiSettings = (): Promise<AiSettingsView> =>
  adminFetch('/v1/ai/settings', { method: 'DELETE' });

export const testAiSettings = (body: Record<string, unknown>): Promise<AiTestResult> =>
  adminFetch('/v1/ai/settings/test', json('POST', body));

// ───────── Microsoft Entra single sign-on (`sso:manage`) ─────────
/** `null` before any settings are saved (the Hub answers 404). */
/** The settings, or null before any are saved; the redirect URI to register either way. */
export const fetchSsoConfig = async (): Promise<{
  config: SsoConfigView | null;
  redirectUri: string | null;
}> => {
  try {
    const config = await adminFetch<SsoConfigView>('/v1/auth/sso/config');
    return { config, redirectUri: config.redirectUri ?? null };
  } catch (err) {
    if ((err as ApiError).status !== 404) throw err;
    const body = (err as { body?: { redirectUri?: unknown } }).body;
    return {
      config: null,
      redirectUri: typeof body?.redirectUri === 'string' ? body.redirectUri : null,
    };
  }
};

/** `clientSecret` goes to the Hub only when it changed, and is never read back. */
export const saveSsoConfig = (body: SsoSavePayload): Promise<SsoConfigView> =>
  adminFetch('/v1/auth/sso/config', json('PUT', body));

export const enableSso = (): Promise<SsoConfigView> =>
  adminFetch('/v1/auth/sso/config/enable', { method: 'POST' });

export const disableSso = (): Promise<SsoConfigView> =>
  adminFetch('/v1/auth/sso/config/disable', { method: 'POST' });

/** The Entra address to open in this browser; the Hub sets the binding cookie on the answer. */
export const testSso = (): Promise<{ redirectUrl: string }> =>
  adminFetch('/v1/auth/sso/config/test', { method: 'POST' });

export const setMemberBreakGlass = (userId: string, value: boolean): Promise<unknown> =>
  adminFetch(`/v1/users/${id(userId)}/break-glass`, json('PUT', { value }));
