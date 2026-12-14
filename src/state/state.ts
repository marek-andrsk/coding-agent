import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { env } from '../env';

/** report: ticket created by a scheduled job; replies only answer questions about it. */
export type Phase = 'analysis' | 'implementation' | 'commit' | 'report';

export type IssueState = {
  identifier: string;
  sessionId: string;
  phase: Phase;
  repo: string;
  /** Rozpracovaný běh; po pádu dispatcheru se dokončí resume. */
  inFlight: boolean;
  lastCommentAt: string;
  activeMinutes: number;
  runs: number;
  failures: number;
  retryAfter?: string;
  dirtyRepoNotified?: boolean;
};

type JobState = {
  lastRunAt?: string;
  lastCommit?: string;
  retryAfter?: string;
};

type AppActorState = {
  /** Od kdy agent píše jako app user; starší komentáře se nečtou. */
  since: string;
  /** Verze pravidel přiřazení, podle které jsou otevřené tickety srovnané. */
  assignmentRules?: number;
};

type StateFile = {
  issues: Record<string, IssueState>;
  jobs: Record<string, JobState>;
  appActor: AppActorState;
};

export class State {
  private data: StateFile;
  private readonly path: string;

  constructor(dir = env.stateDir) {
    mkdirSync(dir, { recursive: true });
    this.path = resolve(dir, 'state.json');
    this.data = existsSync(this.path) ? (JSON.parse(readFileSync(this.path, 'utf8')) as StateFile) : ({ issues: {}, jobs: {} } as StateFile);
    this.data.issues ??= {};
    this.data.jobs ??= {};
    if (!this.data.appActor) {
      this.data.appActor = { since: new Date().toISOString() };
      this.save();
    }
  }

  appActor() {
    return this.data.appActor;
  }

  markAssignmentsSynced(rules: number) {
    this.data.appActor = { since: this.data.appActor.since, assignmentRules: rules };
    this.save();
  }

  issue(id: string) {
    return this.data.issues[id] ?? null;
  }

  issues() {
    return Object.entries(this.data.issues);
  }

  setIssue(id: string, value: IssueState) {
    this.data.issues[id] = value;
    this.save();
  }

  updateIssue(id: string, patch: Partial<IssueState>) {
    const current = this.data.issues[id];
    if (!current) throw new Error(`Ticket ${id} není ve stavu.`);
    this.data.issues[id] = { ...current, ...patch };
    this.save();
  }

  forgetIssue(id: string) {
    delete this.data.issues[id];
    this.save();
  }

  job(name: string) {
    return this.data.jobs[name] ?? {};
  }

  setJob(name: string, value: JobState) {
    this.data.jobs[name] = value;
    this.save();
  }

  private save() {
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.data, null, 2));
    renameSync(tmp, this.path);
  }
}
