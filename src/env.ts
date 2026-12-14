import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const appDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export function expandHome(path: string) {
  return path.startsWith('~/') || path === '~' ? resolve(homedir(), path.slice(2)) : resolve(path);
}

function requireEnv(name: string) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Chybí proměnná prostředí ${name}.`);
  return value;
}

export const env = {
  get linearClientId() {
    return requireEnv('LINEAR_CLIENT_ID');
  },
  get linearClientSecret() {
    return requireEnv('LINEAR_CLIENT_SECRET');
  },
  get stateDir() {
    return expandHome(process.env.CODING_AGENT_STATE_DIR?.trim() || '~/.coding-agent');
  },
};
