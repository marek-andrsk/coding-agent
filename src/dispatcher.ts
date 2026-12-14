import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Cron } from 'croner';
import { findProject, type Config, type JobConfig, type ProjectConfig } from './config';
import { Jobs } from './jobs';
import { isClosed, type Issue, type Linear } from './linear/client';
import { describe, log } from './log';
import { Pipeline, type IssueCandidate } from './pipeline';
import { Slots, poolOf, type Pool } from './schedule';
import { parkedCount } from './shutdown';
import type { State } from './state/state';
import { sleep } from './time';
import { formatMinutes } from './transcript';
import type { Workflow } from './workflow';

const exec = promisify(execFile);

type JobCandidate = { kind: 'job'; job: JobConfig; project: ProjectConfig };
type Candidate = IssueCandidate | JobCandidate;

const CLI_UPDATE_MS = 24 * 60 * 60 * 1000;

export class Dispatcher {
  private readonly running = new Map<string, Promise<void>>();
  private readonly slots: Slots;
  private readonly pipeline: Pipeline;
  private readonly jobs: Jobs;
  private readonly lockNotices = new Set<string>();
  /** Čekací komentáře u ticketů, které ještě nejsou ve stavu. */
  private readonly notices = new Set<string>();
  private readonly startedAt = new Date();
  /** První update až hodinu po startu, ať nezdržuje první tick. */
  private cliCheckedAt = Date.now() - CLI_UPDATE_MS + 60 * 60 * 1000;
  private cliUpdating = false;
  private paused = false;
  private ticking = false;

  constructor(
    private readonly config: Config,
    private readonly linear: Linear,
    private readonly state: State,
    private readonly flow: Workflow,
  ) {
    this.slots = new Slots(config.limits);
    this.pipeline = new Pipeline(config, linear, state, flow);
    this.jobs = new Jobs(config, linear, state, flow, this.pipeline);
  }

  async tick() {
    if (this.paused) return;
    this.ticking = true;
    try {
      await this.poll();
    } finally {
      this.ticking = false;
    }
  }

  /** Pauza může přijít uprostřed: po ní už nic nového nezačne. */
  private async poll() {
    const s = this.config.states;
    const issues = await this.linear.issuesInStates(this.flow.team.key, [
      s.triage,
      s.planning,
      s.needsHuman,
      s.todo,
      s.implementing,
      s.needsTesting,
      s.commitPush,
    ]);

    await this.forgetClosed(issues);
    if (this.paused) return;
    this.updateCli();

    const candidates = [...this.dueJobs(), ...this.issueCandidates(issues)];
    for (const candidate of candidates) {
      if (this.slots.full() || this.paused) break;
      const pool = poolOf(candidate.kind, candidate.kind === 'job' ? undefined : this.state.issue(candidate.issue.id)?.phase);
      if (!this.slots.canStart(pool, candidate.project.repo)) continue;
      if (candidate.kind === 'todo' && pool === 'development' && !(await this.repoFree(candidate, issues))) continue;
      if (this.paused) break;

      this.start(candidate, pool);
    }
  }

  /** Headless `claude -p` se sám neaktualizuje. Běží na pozadí, tick neblokuje; bez stdin, ať update nečeká na vstup. */
  private updateCli() {
    if (!this.config.claude.autoUpdate || this.cliUpdating || this.running.size || Date.now() - this.cliCheckedAt < CLI_UPDATE_MS) return;
    this.cliCheckedAt = Date.now();
    this.cliUpdating = true;
    exec(this.config.claude.bin, ['update'], { timeout: 5 * 60 * 1000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] } as Parameters<typeof exec>[2])
      .then(({ stdout }) => log('cli', String(stdout).trim().split('\n').at(-1) ?? 'update hotový'))
      .catch((error: unknown) => log('cli', 'update selhal', describe(error)))
      .finally(() => (this.cliUpdating = false));
  }

  /** Nic nového nezačne, rozdělané doběhnou; drží ho updater do nasazení nové verze. */
  pause() {
    this.paused = true;
  }

  resume() {
    this.paused = false;
  }

  /** Rozdělaný tick se počítá taky, jinak by updater přerušil běhy, které tick spustí až po pauze. */
  get busy() {
    return this.ticking || this.running.size > 0 || this.cliUpdating;
  }

  async idle() {
    await Promise.all(this.running.values());
  }

  /** Po shutdown(): čeká, až každá úloha doběhne, nebo se její běh zaparkuje. False po vypršení času. */
  async drain(timeoutMs: number) {
    const deadline = Date.now() + timeoutMs;
    while (this.running.size > parkedCount()) {
      if (Date.now() > deadline) return false;
      await sleep(200);
    }
    return true;
  }

  async runJobNow(name: string) {
    const job = this.config.jobs.find((item) => item.name === name);
    if (!job) throw new Error(`Job ${name} v konfiguraci není.`);
    const project = findProject(this.config, job.project)!;
    await this.jobs.process(job, project);
  }

  /**
   * Ticket založený jobem během pollu by v seznamu chyběl, proto se před zapomenutím ověřuje přímo.
   * Zapomíná se jen ticket, který je podle typu stavu zavřený nebo v Linearu neexistuje; přejmenování stavů ani výpadek ho nesmí smazat.
   */
  private async forgetClosed(issues: Issue[]) {
    const open = new Set(issues.map((issue) => issue.id));
    for (const [id, item] of this.state.issues()) {
      if (open.has(id) || this.running.has(id)) continue;
      let current: Issue | null;
      try {
        current = await this.linear.findIssue(id);
      } catch (error) {
        log('state', `${item.identifier}: stav nejde ověřit`, describe(error));
        continue;
      }
      if (current && !isClosed(current)) {
        log('state', `${item.identifier} je ve stavu "${current.state}", který dispatcher nesleduje`);
        continue;
      }
      log('state', `${item.identifier} uzavřen, zapomínám session (čas ${formatMinutes(item.activeMinutes)})`);
      this.state.forgetIssue(id);
    }
  }

  private dueJobs(): Candidate[] {
    const now = new Date();
    const due: Candidate[] = [];
    for (const job of this.config.jobs) {
      if (this.running.has(`job:${job.name}`)) continue;
      const { lastRunAt: last, retryAfter } = this.state.job(job.name);
      if (retryAfter && new Date(retryAfter) > now) continue;
      const next = new Cron(job.cron).nextRun(last ? new Date(last) : this.startedAt);
      if (next && next <= now) due.push({ kind: 'job', job, project: findProject(this.config, job.project)! });
    }
    return due;
  }

  private issueCandidates(issues: Issue[]): Candidate[] {
    const s = this.config.states;
    const now = Date.now();
    const byKind: Record<IssueCandidate['kind'], Candidate[]> = { resume: [], reply: [], commit: [], todo: [], triage: [] };

    for (const issue of [...issues].sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
      if (this.running.has(issue.id)) continue;
      const project = findProject(this.config, issue.project);
      if (!project) continue;
      const known = this.state.issue(issue.id);
      if (known?.retryAfter && new Date(known.retryAfter).getTime() > now) continue;

      if (known?.inFlight && (issue.state === s.planning || issue.state === s.implementing || issue.state === s.commitPush)) {
        byKind.resume.push({ kind: 'resume', issue, project, newComments: [] });
      } else if (known && (issue.state === s.needsHuman || issue.state === s.needsTesting)) {
        const newComments = this.flow.unread(issue, known.lastCommentAt);
        if (newComments.length) byKind.reply.push({ kind: 'reply', issue, project, newComments });
      } else if (issue.state === s.commitPush && !known?.inFlight) {
        byKind.commit.push({ kind: 'commit', issue, project, newComments: known ? this.flow.unread(issue, known.lastCommentAt) : [] });
      } else if (issue.state === s.todo) {
        byKind.todo.push({ kind: 'todo', issue, project, newComments: known ? this.flow.unread(issue, known.lastCommentAt) : [] });
      } else if (issue.state === s.triage) {
        byKind.triage.push({ kind: 'triage', issue, project, newComments: [] });
      }
    }

    return [...byKind.resume, ...byKind.reply, ...byKind.commit, ...byKind.todo, ...byKind.triage];
  }

  /** Implementace potřebuje repo bez jiného rozpracovaného ticketu a čistý working tree. */
  private async repoFree(candidate: IssueCandidate, issues: Issue[]) {
    const s = this.config.states;
    const { issue, project } = candidate;
    const locking = issues.find(
      (other) =>
        other.id !== issue.id &&
        (other.state === s.implementing || other.state === s.needsTesting || other.state === s.commitPush) &&
        findProject(this.config, other.project)?.repo === project.repo,
    );
    if (locking) {
      const key = `${issue.id}:${locking.id}`;
      if (!this.lockNotices.has(key)) {
        this.lockNotices.add(key);
        log('issue', `${issue.identifier} čeká, repo drží ${locking.identifier} (${locking.state})`);
      }
      return false;
    }

    const { stdout } = await exec('git', ['status', '--porcelain'], { cwd: project.repo, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } });
    if (stdout.trim()) {
      await this.noticeDirtyRepo(issue);
      return false;
    }
    return true;
  }

  /** Čekací komentář jen jednou; u ticketu, který ještě není ve stavu, si to pamatuje do restartu. */
  private async noticeDirtyRepo(issue: Issue) {
    const known = this.state.issue(issue.id);
    if (known ? known.dirtyRepoNotified : this.notices.has(issue.id)) return;
    await this.linear.comment(
      issue.id,
      '**čekám**\n\nRepo má necommitnuté změny, takže implementaci zatím nezačínám. Jakmile bude working tree čistý, pokračuju sám.',
    );
    if (known) this.state.updateIssue(issue.id, { dirtyRepoNotified: true });
    else this.notices.add(issue.id);
  }

  private start(candidate: Candidate, pool: Pool) {
    const key = candidate.kind === 'job' ? `job:${candidate.job.name}` : candidate.issue.id;
    this.slots.take(key, pool, candidate.project.repo);

    const work = (candidate.kind === 'job' ? this.jobs.process(candidate.job, candidate.project) : this.processIssue(candidate))
      .catch((error: unknown) => log('dispatcher', `${key} selhal`, describe(error)))
      .finally(() => {
        this.running.delete(key);
        this.slots.release(key);
      });

    this.running.set(key, work);
  }

  private async processIssue(candidate: IssueCandidate) {
    this.notices.delete(candidate.issue.id);
    return this.pipeline.process(candidate);
  }
}
