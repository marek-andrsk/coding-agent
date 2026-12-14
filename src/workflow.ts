import type { Config } from './config';
import type { Assignment, Comment, Issue, Linear, Team } from './linear/client';
import { log } from './log';

export type Identity = {
  agentId: string;
  humanId: string;
  /** Komentáře starší než první start agenta se nečtou. */
  since: string;
};

/** Verze pravidel přiřazení; při změně se otevřené tickety jednou srovnají. */
export const ASSIGNMENT_RULES = 3;

/** Stavy, kde je agent delegate; assignee je vždy člověk. */
export function agentStates(states: Config['states']) {
  return [states.planning, states.implementing, states.commitPush];
}

export function assignmentFor(state: string, agentStates: string[], identity: Identity): Assignment {
  return {
    assigneeId: identity.humanId,
    delegateId: agentStates.includes(state) ? identity.agentId : null,
  };
}

export function unreadComments(issue: Issue, lastCommentAt: string, identity: Identity): Comment[] {
  return issue.comments.filter(
    (comment) =>
      comment.createdAt > lastCommentAt &&
      comment.createdAt >= identity.since &&
      comment.authorId !== identity.agentId,
  );
}

export async function resolveIdentity(linear: Linear, humanEmail: string, since: string): Promise<Identity> {
  const [agentId, humanId] = await Promise.all([linear.viewerId(), linear.userIdByEmail(humanEmail)]);
  return { agentId, humanId, since };
}

/** Tým v Linearu z pohledu agenta: každá změna stavu nese i assignee a delegate podle stavu. */
export class Workflow {
  constructor(
    private readonly linear: Linear,
    readonly team: Team,
    private readonly agentStates: string[],
    readonly identity: Identity,
  ) {}

  private stateId(name: string) {
    const found = this.team.states.find((state) => state.name === name);
    if (!found) throw new Error(`Stav "${name}" v týmu ${this.team.key} neexistuje.`);
    return found.id;
  }

  private update(state: string) {
    return { stateId: this.stateId(state), ...assignmentFor(state, this.agentStates, this.identity) };
  }

  async move(issueId: string, state: string) {
    await this.linear.updateIssue(issueId, this.update(state));
  }

  async create(input: { state: string; projectId?: string; title: string; description: string }) {
    const { state, ...rest } = input;
    return this.linear.createIssue({ teamId: this.team.id, ...this.update(state), ...rest });
  }

  unread(issue: Issue, lastCommentAt: string) {
    return unreadComments(issue, lastCommentAt, this.identity);
  }

  /** Srovná assignee a delegate otevřených ticketů ve stavech z konfigurace. */
  async syncAssignments(states: string[]) {
    let changed = 0;
    for (const issue of await this.linear.openAssignments(this.team.key, states)) {
      const target = assignmentFor(issue.state, this.agentStates, this.identity);
      if (issue.assigneeId === target.assigneeId && issue.delegateId === target.delegateId) continue;
      await this.linear.updateIssue(issue.id, target);
      changed++;
    }
    log('linear', `${this.team.key}: assignee a delegate srovnané u ${changed} ticketů`);
  }
}
