import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { git } from './command';
import type { Config, JobConfig, ProjectConfig } from './config';
import type { Linear } from './linear/client';
import { log } from './log';
import { parseOutput, timeFooter } from './output';
import type { Pipeline } from './pipeline';
import { jobPrompt } from './prompts';
import type { State } from './state/state';
import { formatMinutes, segmentsMinutes, type Segment } from './transcript';
import type { Workflow } from './workflow';

export class Jobs {
  constructor(
    private readonly config: Config,
    private readonly linear: Linear,
    private readonly state: State,
    private readonly flow: Workflow,
    private readonly pipeline: Pipeline,
  ) {}

  async process(job: JobConfig, project: ProjectConfig) {
    try {
      await this.run(job, project);
    } catch (error) {
      this.defer(job, this.config.rateLimitRetryMinutes);
      throw error;
    }
  }

  /** Neúspěšný job se nesmí stát znovu splatným hned v dalším pollu. */
  private defer(job: JobConfig, minutes: number) {
    const retryAfter = new Date(Date.now() + minutes * 60_000).toISOString();
    this.state.setJob(job.name, { ...this.state.job(job.name), retryAfter });
    log('job', `${job.name} odložen do ${retryAfter.slice(11, 16)}`);
  }

  private async run(job: JobConfig, project: ProjectConfig) {
    const now = new Date();
    log('job', `${job.name} startuje`);

    await git(project.repo, ['fetch', '--all', '--quiet'], 5 * 60_000).catch(() => log('job', `${job.name}: git fetch selhal, pracuju s lokálním stavem`));
    const until = await git(project.repo, ['rev-parse', '@{u}']).catch(() => git(project.repo, ['rev-parse', 'HEAD']));
    const since = this.state.job(job.name).lastCommit ?? (await git(project.repo, ['rev-parse', 'HEAD']));

    const template = readFileSync(job.promptFile, 'utf8');
    const values = {
      project: project.linearProject,
      date: now.toISOString().slice(0, 10),
      week: isoWeek(now),
      since,
      until,
      instructions: project.instructions ?? '',
    };

    const segments: Segment[] = [];
    const sessionId = randomUUID();
    const result = await this.pipeline.run(project, sessionId, false, jobPrompt(template, values), segments);
    const minutes = segmentsMinutes(segments);

    if (!result.ok) {
      log('job', `${job.name} selhal`, result.error ?? '');
      if (result.rateLimited) this.defer(job, this.config.rateLimitRetryMinutes);
      else this.state.setJob(job.name, { ...this.state.job(job.name), lastRunAt: now.toISOString(), retryAfter: undefined });
      return;
    }

    const output = parseOutput(result);
    const projectId = await this.linear.projectId(project.linearProject);
    const issue = await this.flow.create({
      projectId,
      state: this.config.states.needsHuman,
      title: jobPrompt(job.issueTitle, values),
      description: `${output.comment}\n\n_Rozsah: ${since.slice(0, 8)}..${until.slice(0, 8)}. Dotazy komentářem. Až budeš hotový, přesuň do „${this.config.states.done}"._\n\n${timeFooter(minutes, minutes, { id: sessionId, repo: project.repo })}`,
    });

    this.state.setJob(job.name, { lastRunAt: now.toISOString(), lastCommit: until, retryAfter: undefined });
    this.state.setIssue(issue.id, {
      identifier: issue.identifier,
      sessionId,
      phase: 'report',
      repo: project.repo,
      inFlight: false,
      lastCommentAt: '',
      activeMinutes: minutes,
      runs: 1,
      failures: 0,
    });
    log('job', `${job.name} → ${issue.identifier} (${formatMinutes(minutes)})`);
  }
}

function isoWeek(date: Date) {
  const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  const yearStart = Date.UTC(d.getUTCFullYear(), 0, 1);
  const week = Math.ceil(((d.getTime() - yearStart) / 86_400_000 + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}
