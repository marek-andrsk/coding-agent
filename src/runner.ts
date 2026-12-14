import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { appDir } from './env';
import { log } from './log';
import { park, shutdownSignal } from './shutdown';

type RunOptions = {
  bin: string;
  cwd: string;
  prompt: string;
  sessionId: string;
  resume: boolean;
  schema?: object;
  appendSystemPrompt?: string;
  model?: string;
  effort?: string;
  timeoutMs: number;
};

export type RunResult = {
  startedAt: Date;
  endedAt: Date;
  ok: boolean;
  rateLimited: boolean;
  error: string | null;
  text: string;
  structured: unknown;
  deniedTools: string[];
};

type ClaudeJson = {
  is_error?: boolean;
  subtype?: string;
  result?: string;
  structured_output?: unknown;
  api_error_status?: number | null;
  permission_denials?: { tool_name: string }[];
};

/** Hook odmítne subagenty na pozadí; prompt sám model nedodržuje. */
const HOOK_SETTINGS = {
  hooks: {
    PreToolUse: [{ matcher: 'Agent|Task', hooks: [{ type: 'command', command: `node ${resolve(appDir, 'hooks', 'foreground-agent.mjs')}` }] }],
  },
};

const KILL_GRACE_MS = 10_000;

export async function runClaude(options: RunOptions): Promise<RunResult> {
  const args = [
    '-p',
    '--output-format',
    'json',
    '--permission-mode',
    'auto',
    '--permission-prompts',
    'none',
    options.resume ? '--resume' : '--session-id',
    options.sessionId,
  ];
  if (options.schema) args.push('--json-schema', JSON.stringify(options.schema));
  if (options.appendSystemPrompt) args.push('--append-system-prompt', options.appendSystemPrompt);
  args.push('--settings', JSON.stringify(HOOK_SETTINGS));
  if (options.model) args.push('--model', options.model);
  if (options.effort) args.push('--effort', options.effort);

  if (shutdownSignal.aborted) return park();
  const startedAt = new Date();
  let interrupted = false;
  log('runner', `${options.resume ? 'resume' : 'start'} ${options.sessionId.slice(0, 8)} v ${options.cwd}`);

  const { stdout, stderr, code, timedOut } = await new Promise<{ stdout: string; stderr: string; code: number | null; timedOut: boolean }>(
    (resolvePromise) => {
      // Bez proměnných rodičovské session (vnořený start) a bez API klíčů,
      // ať běh jede vždy na subscription přihlášení.
      // Souběžné běhy v jednom repu: git status a diff nebudou brát index.lock commitu ani pullu.
      const childEnv: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
      for (const name of ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN']) delete childEnv[name];

      const child = spawn(options.bin, args, { cwd: options.cwd, env: childEnv, stdio: ['pipe', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGTERM');
      }, options.timeoutMs);
      const stop = () => {
        interrupted = true;
        child.kill('SIGTERM');
        setTimeout(() => child.kill('SIGKILL'), KILL_GRACE_MS).unref();
      };
      shutdownSignal.addEventListener('abort', stop, { once: true });

      child.stdout.on('data', (chunk) => (stdout += chunk));
      child.stderr.on('data', (chunk) => (stderr += chunk));
      child.on('close', (code) => {
        clearTimeout(timer);
        shutdownSignal.removeEventListener('abort', stop);
        resolvePromise({ stdout, stderr, code, timedOut });
      });
      // Vnuk (příkaz nástroje) může držet stdout otevřený a close by nepřišel.
      child.on('exit', (code) => {
        if (interrupted) resolvePromise({ stdout, stderr, code, timedOut });
      });
      // Nespuštěný binárník nebo EPIPE na stdin je selhání běhu, ne pád dispatcheru.
      child.on('error', (error) => {
        clearTimeout(timer);
        shutdownSignal.removeEventListener('abort', stop);
        resolvePromise({ stdout, stderr: `${stderr}\n${error.message}`, code: -1, timedOut });
      });
      child.stdin.on('error', (error) => (stderr += `\nstdin: ${error.message}`));
      child.stdin.end(options.prompt);
    },
  );

  if (interrupted) {
    log('runner', `${options.sessionId.slice(0, 8)} přerušen ukončením služby`);
    return park();
  }
  const endedAt = new Date();
  let json: ClaudeJson | null = null;
  try {
    json = JSON.parse(stdout.trim().split('\n').at(-1) ?? '') as ClaudeJson;
  } catch {
    json = null;
  }

  const text = json?.result ?? stdout.trim();
  const failed = timedOut || code !== 0 || !json || json.is_error === true || (json.subtype && json.subtype !== 'success');
  const rateLimited =
    !!failed && !!json && (json.api_error_status === 429 || /rate limit|usage limit|limit reached|limit resets/i.test(text));

  const error = timedOut
    ? `Běh překročil limit ${Math.round(options.timeoutMs / 60_000)} min a byl ukončen.`
    : failed
      ? (text || stderr.trim() || `claude skončil s kódem ${code}`).slice(0, 2000)
      : null;

  return {
    startedAt,
    endedAt,
    ok: !failed,
    rateLimited,
    error,
    text,
    structured: json?.structured_output ?? null,
    deniedTools: json?.permission_denials?.map((denial) => denial.tool_name) ?? [],
  };
}
