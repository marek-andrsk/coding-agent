import { randomUUID } from 'node:crypto';
import type { Config, ProjectConfig } from './config';
import type { Comment, Issue, Linear } from './linear/client';
import { describe, log } from './log';
import { formatReviewInfo, parseOutput, recoverStructured, timeFooter, type Output, type ReviewInfo, type ReviewRound } from './output';
import {
  OUTPUT_SCHEMA,
  SYSTEM_APPEND,
  analysisPrompt,
  commentsBlock,
  commitPrompt,
  continuePrompt,
  implementPrompt,
  recoverPrompt,
  replyPrompt,
  reviewFeedbackPrompt,
} from './prompts';
import { runClaude, type RunResult } from './runner';
import type { RunKind } from './schedule';
import type { IssueState, Phase, State } from './state/state';
import { formatMinutes, interruptedSubagents, measureRun, segmentsMinutes, transcriptPath, type Segment } from './transcript';
import type { Workflow } from './workflow';

export type IssueCandidate = { kind: Exclude<RunKind, 'job'>; issue: Issue; project: ProjectConfig; newComments: Comment[] };
type Failure = Pick<RunResult, 'rateLimited' | 'error'>;

/** One ticket run: prompt by phase, claude -p with --resume, review loop, comment and state move. */
export class Pipeline {
  constructor(
    private readonly config: Config,
    private readonly linear: Linear,
    private readonly state: State,
    private readonly flow: Workflow,
  ) {}

  async process(candidate: IssueCandidate) {
    const { issue, project, kind } = candidate;
    const s = this.config.states;
    const existing = this.state.issue(issue.id);
    const phase: Phase = kind === 'todo' ? 'implementation' : kind === 'commit' ? 'commit' : (existing?.phase ?? 'analysis');
    // Přerušení před prvním zápisem transkriptu: session neexistuje, resume by selhal, začne se znovu.
    const isNewSession = !existing || !transcriptPath(existing.sessionId, project.repo);
    const restart = kind === 'resume' && isNewSession;

    const item: IssueState = existing ?? {
      identifier: issue.identifier,
      sessionId: randomUUID(),
      phase,
      repo: project.repo,
      inFlight: false,
      lastCommentAt: '',
      activeMinutes: 0,
      runs: 0,
      failures: 0,
    };
    const latestComment = issue.comments.at(-1)?.createdAt ?? item.lastCommentAt;
    this.state.setIssue(issue.id, {
      ...item,
      phase,
      inFlight: true,
      lastCommentAt: latestComment > item.lastCommentAt ? latestComment : item.lastCommentAt,
      retryAfter: undefined,
      dirtyRepoNotified: false,
    });

    log('issue', `${issue.identifier} ${kind} (${phase})`);
    let prompt: string;
    try {
      const workingState = { analysis: s.planning, implementation: s.implementing, commit: s.commitPush, report: s.planning }[phase];
      if (issue.state !== workingState) await this.flow.move(issue.id, workingState);

      if (kind === 'resume' && !restart) prompt = continuePrompt();
      else if (kind === 'reply') prompt = replyPrompt(candidate.newComments, phase);
      else if (kind === 'todo' || (restart && phase === 'implementation'))
        prompt = commentsBlock(candidate.newComments) + implementPrompt(isNewSession ? issue : null, s.todo, project.instructions);
      else if (kind === 'commit' || (restart && phase === 'commit')) prompt = commentsBlock(candidate.newComments) + commitPrompt(isNewSession ? issue : null, project.instructions);
      else prompt = analysisPrompt(issue, issue.projectId ? await this.linear.openIssuesInProject(issue.projectId) : [], s.todo, project.instructions);
    } catch (error) {
      // Claude ještě neběžel: vrátit značky, ať se komentář neztratí, a zkusit to za chvíli.
      this.state.updateIssue(issue.id, {
        inFlight: item.inFlight,
        lastCommentAt: item.lastCommentAt,
        retryAfter: new Date(Date.now() + 5 * 60_000).toISOString(),
      });
      throw error;
    }

    const segments: Segment[] = [];
    let result = await this.run(project, item.sessionId, !isNewSession, prompt, segments);
    if (!result.ok) {
      await this.handleFailure(issue, result, segments);
      return;
    }
    let output = parseOutput(result);

    let reviewInfo: ReviewInfo | undefined;
    if (phase === 'implementation' && output.status === 'done' && this.config.review.enabled) {
      const loop = await this.reviewLoop(issue, project, item.sessionId, segments);
      if (loop.failed) {
        await this.handleFailure(issue, loop.failed, segments);
        return;
      }
      if (loop.result) {
        result = loop.result;
        output = loop.output!;
      }
      reviewInfo = { rounds: loop.rounds, capped: loop.capped, failedRound: loop.failedRound };
    }

    await this.finish(issue, phase, output, result, segments, reviewInfo);
  }

  async run(project: ProjectConfig, sessionId: string, resume: boolean, prompt: string, segments: Segment[], structured = true, recovering = false): Promise<RunResult> {
    const result = await runClaude({
      bin: this.config.claude.bin,
      cwd: project.repo,
      prompt,
      sessionId,
      resume,
      schema: structured ? OUTPUT_SCHEMA : undefined,
      appendSystemPrompt: structured ? SYSTEM_APPEND : undefined,
      model: this.config.claude.model,
      effort: this.config.claude.effort,
      timeoutMs: this.config.runTimeoutMinutes * 60_000,
    });
    segments.push(...measureRun(sessionId, project.repo, result, this.config.gapMinutes));
    if (structured && result.ok) recoverStructured(result, sessionId, project.repo);

    // Pojistka za hook: výstup odevzdaný, zatímco subagenty na pozadí ještě běžely, je neúplný. Jednou se pokračuje.
    const killed = structured && result.ok && !recovering ? interruptedSubagents(sessionId, project.repo, result.startedAt) : [];
    if (!killed.length) return result;
    log('run', `${sessionId.slice(0, 8)}: ukončení běhu zabilo subagenty (${killed.join(', ')}), pokračuju`);
    return this.run(project, sessionId, true, recoverPrompt(killed), segments, true, true);
  }

  async handleFailure(issue: Issue, result: Failure, segments: Segment[]) {
    const item = this.state.issue(issue.id)!;
    const minutes = segmentsMinutes(segments);
    const activeMinutes = item.activeMinutes + minutes;

    if (result.rateLimited) {
      const retryAfter = new Date(Date.now() + this.config.rateLimitRetryMinutes * 60_000).toISOString();
      log('issue', `${issue.identifier} narazil na limit, zkusím znovu ${retryAfter.slice(11, 16)}`);
      this.state.updateIssue(issue.id, { activeMinutes, retryAfter, runs: item.runs + 1 });
      return;
    }

    const failures = item.failures + 1;
    if (failures < 3) {
      const retryAfter = new Date(Date.now() + 5 * 60_000).toISOString();
      log('issue', `${issue.identifier} chyba (${failures}/3)`, result.error ?? '');
      this.state.updateIssue(issue.id, { activeMinutes, failures, retryAfter, runs: item.runs + 1 });
      return;
    }

    const body = `**chyba**\n\nBěh třikrát po sobě selhal, nechávám to na tobě.\n\n\`\`\`\n${result.error ?? 'neznámá chyba'}\n\`\`\`\n\n${timeFooter(minutes, activeMinutes, { id: item.sessionId, repo: item.repo })}`;
    await this.linear.comment(issue.id, body);
    await this.flow.move(issue.id, this.config.states.needsHuman);
    this.state.updateIssue(issue.id, { activeMinutes, failures: 0, inFlight: false, runs: item.runs + 1 });
  }

  /**
   * Čisté review a zapracování se opakují, dokud agent něco opravuje. Otázka smyčku
   * přeruší (rozhoduje člověk), čisté review ji ukončí, strop hlídá maxRounds.
   */
  private async reviewLoop(issue: Issue, project: ProjectConfig, sessionId: string, segments: Segment[]) {
    const { level, maxRounds } = this.config.review;
    const rounds: ReviewRound[] = [];
    let result: RunResult | null = null;
    let output: Output | null = null;
    let capped = false;

    let failedRound: number | undefined;
    for (let round = 1; round <= maxRounds; round++) {
      const review = await this.run(project, randomUUID(), false, `/code-review ${level}`, segments, false);
      if (!review.ok || !review.text.trim()) {
        // Limit se řeší standardním odkladem a resume; jiná chyba nebo prázdný výstup se přizná v komentáři.
        if (review.rateLimited) return { failed: review, rounds, capped, result, output, failedRound };
        log('review', `${issue.identifier} review v kole ${round} selhalo`, review.error ?? 'prázdný výstup');
        failedRound = round;
        break;
      }

      result = await this.run(project, sessionId, true, reviewFeedbackPrompt(review.text, round, maxRounds), segments);
      if (!result.ok) return { failed: result, rounds, capped, result: null, output: null, failedRound };
      output = parseOutput(result);
      // Bez počtů se raději předpokládá, že se něco opravilo; strop smyčku ohlídá.
      const counts = output.review ?? { fixed: output.status === 'done' ? 1 : 0, dismissed: 0, pending: output.status === 'done' ? 0 : 1 };
      // Otázka jde na člověka hned, i kdyby model vrátil done.
      if (counts.pending > 0 && output.status === 'done') output.status = 'needs_human';
      rounds.push({ round, ...counts, clean: counts.fixed === 0 && counts.pending === 0 && counts.dismissed === 0 });
      log('review', `${issue.identifier} kolo ${round}: opraveno ${counts.fixed}, zamítnuto ${counts.dismissed}, čeká ${counts.pending}`);

      if (output.status !== 'done' || counts.fixed === 0) break;
      if (round === maxRounds) capped = true;
    }

    return { failed: null, rounds, capped, result, output, failedRound };
  }

  private async finish(issue: Issue, phase: Phase, output: Output, result: RunResult, segments: Segment[], reviewInfo?: ReviewInfo) {
    const s = this.config.states;
    const item = this.state.issue(issue.id)!;
    const minutes = segmentsMinutes(segments);
    const activeMinutes = item.activeMinutes + minutes;

    for (const relation of output.related ?? []) {
      await this.linear.relate(issue.id, relation.identifier, relation.relation).catch((error: unknown) =>
        log('issue', `${issue.identifier} vazba na ${relation.identifier} selhala`, describe(error)),
      );
    }

    const doneTitle = { analysis: 'plán k schválení', implementation: 'hotovo k testování', commit: 'commitnuto a pushnuto', report: 'odpověď' }[phase];
    const title = { done: doneTitle, needs_human: 'potřebuju rozhodnutí', blocked: 'zablokováno' }[output.status];
    const denied = result.deniedTools.length ? `\n\nZamítnuté nástroje: ${[...new Set(result.deniedTools)].join(', ')}` : '';
    const reviewSummary = reviewInfo ? formatReviewInfo(reviewInfo, this.config.review.maxRounds) : '';
    const doneHint = {
      analysis: `\n\n_Schválení: přesuň ticket do „${s.todo}". Připomínky: napiš komentář._`,
      implementation: `\n\n_Po otestování přesuň do „${s.commitPush}", nebo rovnou do „${s.done}". Úpravy: napiš komentář._`,
      commit: '',
      report: `\n\n_Další dotazy komentářem. Až budeš hotový, přesuň do „${s.done}"._`,
    }[phase];
    const hint = output.status === 'done' || phase === 'report' ? doneHint : '\n\n_Odpověz komentářem, pokračuju sám._';

    const nextState = output.status !== 'done' ? s.needsHuman : { analysis: s.needsHuman, implementation: s.needsTesting, commit: s.done, report: s.needsHuman }[phase];

    const body = `**${title}**\n\n${reviewSummary}${output.comment}${denied}${hint}\n\n${timeFooter(minutes, activeMinutes, { id: item.sessionId, repo: item.repo })}`;
    await this.linear.comment(issue.id, body);
    await this.flow.move(issue.id, nextState);

    this.state.updateIssue(issue.id, { activeMinutes, failures: 0, inFlight: false, runs: item.runs + 1 });

    log('issue', `${issue.identifier} → ${nextState} (${formatMinutes(minutes)}, celkem ${formatMinutes(activeMinutes)})`);
  }
}
