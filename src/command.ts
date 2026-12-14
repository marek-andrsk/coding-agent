import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);

export async function command(cmd: string, args: string[], cwd: string, timeoutMs: number, env: NodeJS.ProcessEnv = process.env, signal?: AbortSignal) {
  const { stdout } = await exec(cmd, args, { cwd, timeout: timeoutMs, env, signal, maxBuffer: 16 * 1024 * 1024 });
  return stdout.trim();
}

/** Bez dotazu na heslo, jinak by služba visela. */
export function git(cwd: string, args: string[], timeoutMs = 30_000, signal?: AbortSignal) {
  return command('git', args, cwd, timeoutMs, { ...process.env, GIT_TERMINAL_PROMPT: '0' }, signal);
}

/** Konec výstupu selhaného příkazu (tsc píše chyby na stdout). */
export function commandOutput(error: unknown, limit = 2000) {
  const { stderr, stdout, message } = error as { stderr?: string; stdout?: string; message?: string };
  const output = [stderr, stdout].map((text) => text?.trim()).filter(Boolean).join('\n');
  return (output || message || String(error)).slice(-limit);
}
