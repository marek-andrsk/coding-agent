import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { env } from '../env';

const TOKEN_ENDPOINT = 'https://api.linear.app/oauth/token';
const TOKEN_SCOPE = 'read,write,app:assignable';
const TOKEN_RENEW_MS = 24 * 60 * 60 * 1000;

export class TransientError extends Error {}
export class UnauthorizedError extends Error {}

type StoredToken = { accessToken: string; expiresAt: string };

/** App token z client credentials grantu, cachovaný na disku; platí ~30 dní, obnovuje se den před koncem nebo po 401. */
export class AppToken {
  private readonly path = resolve(env.stateDir, 'linear-token.json');
  private current: StoredToken | null = existsSync(this.path) ? (JSON.parse(readFileSync(this.path, 'utf8')) as StoredToken) : null;
  private pending: Promise<string> | null = null;

  async get() {
    if (this.current && new Date(this.current.expiresAt).getTime() - Date.now() > TOKEN_RENEW_MS) return this.current.accessToken;
    return this.renew();
  }

  /** Souběžné 401 se stejným tokenem vyžádají jen jeden nový. */
  async rejected(token: string) {
    if (this.current && this.current.accessToken !== token) return this.current.accessToken;
    return this.renew();
  }

  private renew() {
    this.pending ??= this.request().finally(() => (this.pending = null));
    return this.pending;
  }

  private async request() {
    const response = await fetch(TOKEN_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        scope: TOKEN_SCOPE,
        client_id: env.linearClientId,
        client_secret: env.linearClientSecret,
      }),
    });
    const json = (await response.json().catch(() => null)) as { access_token?: string; expires_in?: number; error?: string; error_description?: string } | null;
    if (!response.ok || !json?.access_token || !json.expires_in) {
      const message = `Linear OAuth: ${response.status} ${json?.error_description ?? json?.error ?? response.statusText}`;
      throw response.status >= 500 || response.status === 429 ? new TransientError(message) : new Error(message);
    }

    this.current = { accessToken: json.access_token, expiresAt: new Date(Date.now() + json.expires_in * 1000).toISOString() };
    mkdirSync(env.stateDir, { recursive: true });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.current, null, 2), { mode: 0o600 });
    renameSync(tmp, this.path);
    return this.current.accessToken;
  }
}

export function isTransient(error: Error) {
  return error instanceof TransientError || error.name === 'TypeError' || /fetch failed|ECONNRESET|ETIMEDOUT|EAI_AGAIN/i.test(error.message);
}
