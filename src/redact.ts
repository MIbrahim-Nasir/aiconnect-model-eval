// Keeps secrets and account identifiers out of everything this project writes. A trace never receives the request's
// headers, so the key has no way in; this is the second check, for a provider that echoes a key or names the account
// in an error body.

const KEY_SHAPE = /\bsk-[A-Za-z0-9_-]{16,}/g;
const BEARER = /\bBearer\s+[A-Za-z0-9._-]{16,}/gi;
const ACCOUNT_FIELDS = new Set(['user_id', 'userId', 'org_id', 'organization']);

export function redactText(text: string, secrets: readonly string[] = []): string {
  const named = secrets.filter((secret) => secret.length >= 8)
    .reduce((clean, secret) => clean.replaceAll(secret, '[REDACTED]'), text);
  return named.replace(KEY_SHAPE, '[REDACTED]').replace(BEARER, 'Bearer [REDACTED]');
}

export function redact<T>(value: T, secrets: readonly string[] = []): T {
  if (typeof value === 'string') {
    return redactText(value, secrets) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redact(item, secrets)) as T;
  }
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value).filter(([key]) => !ACCOUNT_FIELDS.has(key))
      .map(([key, item]) => [key, redact(item, secrets)])) as T;
  }
  return value;
}
