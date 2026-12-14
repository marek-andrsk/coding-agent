import { realpathSync } from 'node:fs';
import { command, commandOutput, git } from './command';
import { appDir } from './env';
import { log } from './log';
import { shutdown, shutdownSignal } from './shutdown';
import { readStateFile, writeStateFile } from './statefile';
import { sleep } from './time';

const BRANCH = 'main';
const REMOTE = `origin/${BRANCH}`;
const FILE = 'update.json';
const INTERVAL_MS = 60_000;
/** Déle se na doběhnutí běhů nečeká; přerušené naváže restart. */
const MAX_WAIT_MS = 30 * 60_000;
/** Nová verze bez úspěšného ticku se vrátí po tolika startech nebo po TRIAL_MS od prvního startu. */
const TRIAL_STARTS = 3;
const TRIAL_MS = 15 * 60_000;
const FETCH_TIMEOUT_MS = 60_000;
const PNPM_TIMEOUT_MS = 10 * 60_000;
const SYSTEMCTL_TIMEOUT_MS = 60_000;

const INSTALL_FILES = ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml'];

/** Nasazená verze, dokud ji nepotvrdí první úspěšný tick; at = první start. */
export type Trial = { from: string; to: string; commit: string; at: string; starts: number };
/** Rozdělaná změna checkoutu; když se nedokončí, checkout se vrací na from. */
type Applying = { from: string; to: string };
type UpdateFile = { failed?: string; trial?: Trial; applying?: Applying };

type FollowUps = { install: boolean; daemonReload: boolean };
type TrialVerdict = 'none' | 'stale' | 'start' | 'rollback';
type Pausable = { pause(): void; resume(): void; readonly busy: boolean };

/** Cesty relativně ke kořeni repa. */
export function followUps(files: string[]): FollowUps {
  return {
    install: files.some((file) => INSTALL_FILES.includes(file)),
    daemonReload: files.some((file) => file.startsWith('systemd/')),
  };
}

/** Checkout, ve kterém pracují agenti (repo projektu); ten updater nesmí převíjet. */
export function agentCheckout(root: string, workdirs: string[]) {
  return workdirs.find((dir) => dir === root) ?? null;
}

/** Chyba kontroly po aktualizaci nesmí zastavit start. */
export function guard(check: () => Promise<boolean>) {
  return check().catch((error: unknown) => {
    log('update', 'kontrola po aktualizaci selhala', commandOutput(error));
    return false;
  });
}

export function trialVerdict(trial: Trial | undefined, head: string | null, now: number): TrialVerdict {
  if (!trial) return 'none';
  if (head !== trial.to) return 'stale';
  return trial.starts >= TRIAL_STARTS || trialOverdue(trial, now) ? 'rollback' : 'start';
}

export function trialOverdue(trial: Trial, now: number) {
  return trial.starts > 0 && now - Date.parse(trial.at) > TRIAL_MS;
}

/**
 * Aktualizace z origin/main v runtime checkoutu, mimo hlavní smyčku. Při změně pozastaví dispatcher,
 * počká na doběhnutí běhů, převine, ověří typecheckem a ukončí proces; systemd ho spustí znovu.
 */
export class Updater {
  private waitingSince: number | null = null;
  private notice: string | null = null;

  constructor(
    private readonly dispatcher: Pausable,
    private readonly workdirs: string[],
  ) {}

  async run() {
    while (!shutdownSignal.aborted) {
      if (await this.step()) return shutdown();
      await sleep(INTERVAL_MS, shutdownSignal);
    }
  }

  /** True = nová verze je připravená, proces má skončit. */
  private async step() {
    try {
      if (this.waitingSince === null) {
        const reason = await blocker(this.workdirs);
        if (reason !== this.notice && reason) log('update', reason);
        this.notice = reason;
        if (reason !== null) return false;
        this.waitingSince = Date.now();
        this.dispatcher.pause();
        log('update', `nová verze na ${REMOTE}, nic nového nezačínám a čekám na rozdělané běhy`);
      }
      if (this.dispatcher.busy) {
        if (Date.now() - this.waitingSince < MAX_WAIT_MS) return false;
        log('update', `po ${MAX_WAIT_MS / 60_000} min pořád něco běží, aktualizuju i tak`);
      }
      return await this.apply();
    } catch (error) {
      if (!shutdownSignal.aborted) log('update', 'aktualizace selhala, zkusím znovu', commandOutput(error));
      this.continue();
      return false;
    }
  }

  private async apply() {
    const signal = shutdownSignal;
    const from = await git(appDir, ['rev-parse', 'HEAD']);
    const to = await git(appDir, ['rev-parse', REMOTE]);
    const commit = await lastCommit(to);
    const actions = followUps(await changedFiles(from, to));
    let merged = false;
    writeUpdateFile({ ...readUpdateFile(), applying: { from, to } });
    try {
      signal.throwIfAborted();
      await git(appDir, ['merge', '--ff-only', '--quiet', to]);
      merged = true;
      if (actions.install) await pnpm(['install', '--frozen-lockfile'], signal);
      await pnpm(['typecheck'], signal);
      signal.throwIfAborted();
      await services(actions);
      writeUpdateFile({ ...readUpdateFile(), applying: undefined, trial: { from, to, commit, at: new Date().toISOString(), starts: 0 } });
      log('update', `${short(from)} → ${short(to)}, restartuju`);
      return true;
    } catch (error) {
      if (signal.aborted) {
        log('update', `aktualizace na ${short(commit)} přerušená, vracím ${short(from)}, po startu ji zkusím znovu`);
        if (merged) await revertApplying({ from, to });
        else writeUpdateFile({ ...readUpdateFile(), applying: undefined });
        return false;
      }
      const output = commandOutput(error, 1500);
      log('update', `aktualizace na ${short(commit)} selhala, zůstávám na ${short(from)}`, output);
      const revertFailure = merged ? await revert({ from, to }) : null;
      writeUpdateFile({ ...readUpdateFile(), applying: undefined, failed: commit });
      this.continue();
      if (revertFailure) log('update', 'návrat se nepovedl, oprav ručně', revertFailure);
      return false;
    }
  }

  private continue() {
    this.waitingSince = null;
    this.dispatcher.resume();
  }
}

/** Před bootem příkazu run. True = checkout je vrácený na předchozí verzi a proces má skončit. */
export async function guardStart() {
  const { trial, applying, ...rest } = readUpdateFile();
  if (applying) {
    log('update', `aktualizace na ${short(applying.to)} se nedokončila, vracím ${short(applying.from)}`);
    await revertApplying(applying);
    return true;
  }
  const head = await git(appDir, ['rev-parse', 'HEAD']).catch(() => null);
  const now = Date.now();
  const verdict = trialVerdict(trial, head, now);
  if (!trial || verdict === 'none') return false;
  if (verdict === 'stale') {
    writeUpdateFile(rest);
    return false;
  }
  if (verdict === 'start') {
    writeUpdateFile({ ...rest, trial: { ...trial, starts: trial.starts + 1, at: trial.starts ? trial.at : new Date(now).toISOString() } });
    return false;
  }
  await rollback(trial, `spadl ${trial.starts}× po startu`);
  return true;
}

/** Při opakovaném startu a selhaném ticku. True = verze nepotvrzená po lhůtě je vrácená a proces má skončit. */
export async function guardTrial() {
  const { trial } = readUpdateFile();
  if (!trial || !trialOverdue(trial, Date.now())) return false;
  if ((await git(appDir, ['rev-parse', 'HEAD']).catch(() => null)) !== trial.to) return false;
  await rollback(trial, `neprošel tickem do ${TRIAL_MS / 60_000} min od startu`);
  return true;
}

async function rollback(trial: Trial, reason: string) {
  log('update', `${short(trial.to)} ${reason}, vracím ${short(trial.from)}`);
  const applying = { from: trial.from, to: trial.to };
  writeUpdateFile({ ...readUpdateFile(), trial: undefined, applying, failed: trial.commit });
  const revertFailure = await revert(applying);
  writeUpdateFile({ ...readUpdateFile(), applying: undefined });
  if (revertFailure) log('update', 'návrat se nepovedl, oprav ručně', revertFailure);
}

/** Návrat po přerušené aktualizaci; commit se neoznačí za selhaný. */
async function revertApplying(applying: Applying) {
  const revertFailure = await revert(applying);
  writeUpdateFile({ ...readUpdateFile(), applying: undefined });
  if (revertFailure) log('update', `aktualizace na ${short(applying.to)} se nedokončila, návrat se nepovedl, oprav ručně`, revertFailure);
}

/** Nasazenou verzi potvrdí první úspěšný tick; starts 0 = verze nasazená až tímto procesem. */
export function confirmStart() {
  const { trial, ...rest } = readUpdateFile();
  if (!trial?.starts) return;
  writeUpdateFile(rest);
  log('update', `verze ${short(trial.to)} běží`);
}

/** Null = je co nasadit, '' = nic nového, jinak důvod, proč ne. */
async function blocker(workdirs: string[]): Promise<string | null> {
  if (readUpdateFile().trial) return 'nasazená verze ještě neprošla prvním tickem, další aktualizace počká';
  const root = await git(appDir, ['rev-parse', '--show-toplevel']).catch(() => null);
  if (root === null) return `${appDir} není v git checkoutu, aktualizace vypnutá`;
  if (agentCheckout(realpathSync(root), workdirs)) return `${root} je checkout, ve kterém pracují agenti, aktualizace vypnutá`;
  const branch = await git(appDir, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (branch !== BRANCH) return `checkout je na ${branch}, ne na ${BRANCH}, aktualizace vypnutá`;
  try {
    await git(appDir, ['fetch', '--quiet', 'origin', BRANCH], FETCH_TIMEOUT_MS, shutdownSignal);
  } catch (error) {
    return `git fetch selhal: ${commandOutput(error, 300)}`;
  }
  if (!(await changedFiles('HEAD', REMOTE)).length) return '';
  const commit = await lastCommit(REMOTE);
  if (commit === readUpdateFile().failed) return `${short(commit)} už selhal, čekám na další push`;
  const ancestor = await git(appDir, ['merge-base', '--is-ancestor', 'HEAD', REMOTE]).then(
    () => true,
    () => false,
  );
  if (!ancestor) return `HEAD není předek ${REMOTE}, neaktualizuju`;
  if (await git(appDir, ['status', '--porcelain'])) return 'checkout má necommitnuté změny, neaktualizuju';
  return null;
}

/** Null, nebo výstup kroku, který selhal. Opakovatelné, když proces skončí uprostřed. */
async function revert({ from, to }: Applying) {
  try {
    const actions = followUps(await changedFiles(from, to));
    await git(appDir, ['reset', '--hard', '--quiet', from]);
    if (actions.install) await pnpm(['install', '--frozen-lockfile']);
    await services(actions);
    return null;
  } catch (error) {
    const output = commandOutput(error, 1000);
    log('update', `návrat na ${short(from)} selhal`, output);
    return output;
  }
}

async function services(actions: FollowUps) {
  if (actions.daemonReload) await command('systemctl', ['--user', 'daemon-reload'], appDir, SYSTEMCTL_TIMEOUT_MS);
}

function pnpm(args: string[], signal?: AbortSignal) {
  return command('pnpm', args, appDir, PNPM_TIMEOUT_MS, { ...process.env, CI: 'true' }, signal);
}

async function changedFiles(from: string, to: string) {
  return (await git(appDir, ['diff', '--relative', '--name-only', from, to])).split('\n').filter(Boolean);
}

/** Poslední commit na ref; podle něj se pamatuje selhaná verze. */
function lastCommit(ref: string) {
  return git(appDir, ['log', '-1', '--format=%H', ref, '--', '.']);
}

function readUpdateFile() {
  return readStateFile<UpdateFile>(FILE, {});
}

function writeUpdateFile(data: UpdateFile) {
  writeStateFile(FILE, data);
}

function short(sha: string) {
  return sha.slice(0, 8);
}
