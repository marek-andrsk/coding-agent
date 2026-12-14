import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { env } from './env';

/** JSON soubor ve stavovém adresáři (~/.coding-agent). */
export function readStateFile<T>(file: string, fallback: T): T {
  const path = resolve(env.stateDir, file);
  return existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as T) : fallback;
}

export function writeStateFile(file: string, data: unknown) {
  mkdirSync(env.stateDir, { recursive: true });
  const path = resolve(env.stateDir, file);
  writeFileSync(`${path}.tmp`, JSON.stringify(data, null, 2));
  renameSync(`${path}.tmp`, path);
}
