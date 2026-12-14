import { AppToken, TransientError, UnauthorizedError, isTransient } from './auth';

const ENDPOINT = 'https://api.linear.app/graphql';

type WorkflowState = { id: string; name: string; type: string };
export type Team = { id: string; key: string; name: string; states: WorkflowState[] };

export type Comment = {
  id: string;
  body: string;
  createdAt: string;
  author: string;
  authorId: string | null;
};

export type Issue = {
  id: string;
  identifier: string;
  title: string;
  description: string;
  url: string;
  createdAt: string;
  state: string;
  stateType: string;
  project: string | null;
  projectId: string | null;
  labels: string[];
  comments: Comment[];
};

export class LinearApiError extends Error {
  constructor(
    message: string,
    readonly codes: string[],
  ) {
    super(message);
  }
}

export function isClosed(issue: Issue) {
  return issue.stateType === 'completed' || issue.stateType === 'canceled';
}

export type IssueSummary = { identifier: string; title: string; state: string };
type IssueAssignment = { id: string; identifier: string; state: string; assigneeId: string | null; delegateId: string | null };
export type Assignment = { assigneeId: string | null; delegateId: string | null };

type IssueNode = {
  id: string;
  identifier: string;
  title: string;
  description: string | null;
  url: string;
  createdAt: string;
  state: { name: string; type: string };
  project: { id: string; name: string } | null;
  labels: { nodes: { name: string }[] };
  comments: { nodes: { id: string; body: string; createdAt: string; user: { id: string; name: string } | null }[] };
};

const ISSUE_FIELDS = `
  id identifier title description url createdAt
  state { name type }
  project { id name }
  labels { nodes { name } }
  comments(first: 100) { nodes { id body createdAt user { id name } } }
`;

export class Linear {
  private readonly token = new AppToken();

  /** 5xx, 429 a síťové chyby se zkouší znovu, Linear občas vypadne na pár sekund. */
  private async query<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    let lastError: Error | null = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        return await this.request<T>(query, variables);
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
        if (!isTransient(lastError) || attempt === 3) throw lastError;
        await new Promise((resolve) => setTimeout(resolve, attempt * 2000));
      }
    }
    throw lastError;
  }

  private async request<T>(query: string, variables: Record<string, unknown>): Promise<T> {
    const token = await this.token.get();
    try {
      return await this.send<T>(query, variables, token);
    } catch (error) {
      if (!(error instanceof UnauthorizedError)) throw error;
      return this.send<T>(query, variables, await this.token.rejected(token));
    }
  }

  private async send<T>(query: string, variables: Record<string, unknown>, token: string): Promise<T> {
    const response = await fetch(ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ query, variables }),
    });

    const raw = await response.text();
    let json: { data?: T; errors?: { message: string; extensions?: { code?: string } }[] };
    try {
      json = JSON.parse(raw);
    } catch {
      if (response.status === 401) throw new UnauthorizedError(`Linear: 401 ${raw.slice(0, 200)}`);
      throw new TransientError(`Linear: ${response.status} ${raw.slice(0, 200)}`);
    }
    if (response.status === 401 || json.errors?.some((e) => e.extensions?.code === 'AUTHENTICATION_ERROR')) {
      throw new UnauthorizedError(`Linear: ${response.status} ${json.errors?.map((e) => e.message).join('; ') ?? response.statusText}`);
    }
    if (response.status >= 500 || response.status === 429) {
      throw new TransientError(`Linear: ${response.status} ${json.errors?.map((e) => e.message).join('; ') ?? response.statusText}`);
    }
    if (!response.ok || json.errors?.length) {
      const codes = json.errors?.flatMap((e) => e.extensions?.code ?? []) ?? [];
      throw new LinearApiError(`Linear: ${json.errors?.map((e) => e.message).join('; ') ?? response.statusText}`, codes);
    }

    return json.data as T;
  }

  /** App user agenta, pod kterým běží všechny zápisy. */
  async viewerId() {
    const data = await this.query<{ viewer: { id: string } }>(`{ viewer { id } }`);
    return data.viewer.id;
  }

  async userIdByEmail(email: string) {
    const data = await this.query<{ users: { nodes: { id: string }[] } }>(
      `query($email: String!) { users(filter: { email: { eq: $email } }) { nodes { id } } }`,
      { email },
    );
    const found = data.users.nodes[0];
    if (!found) throw new Error(`Uživatel ${email} v Linearu neexistuje (config human).`);
    return found.id;
  }

  async team(key: string): Promise<Team> {
    const data = await this.query<{ teams: { nodes: { id: string; key: string; name: string; states: { nodes: WorkflowState[] } }[] } }>(
      `query($key: String!) { teams(filter: { key: { eq: $key } }) { nodes { id key name states { nodes { id name type } } } } }`,
      { key },
    );
    const team = data.teams.nodes[0];
    if (!team) throw new Error(`Tým ${key} v Linearu neexistuje.`);
    return { ...team, states: team.states.nodes };
  }

  async issuesInStates(teamKey: string, states: string[]): Promise<Issue[]> {
    const issues: Issue[] = [];
    let cursor: string | null = null;

    do {
      const data: {
        issues: { nodes: IssueNode[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } };
      } = await this.query(
        `query($teamKey: String!, $states: [String!]!, $after: String) {
          issues(first: 50, after: $after, filter: { team: { key: { eq: $teamKey } }, state: { name: { in: $states } } }) {
            nodes { ${ISSUE_FIELDS} }
            pageInfo { hasNextPage endCursor }
          }
        }`,
        { teamKey, states, after: cursor },
      );
      issues.push(...data.issues.nodes.map(mapIssue));
      cursor = data.issues.pageInfo.hasNextPage ? data.issues.pageInfo.endCursor : null;
    } while (cursor);

    return issues;
  }

  async issue(idOrIdentifier: string): Promise<Issue> {
    const found = await this.findIssue(idOrIdentifier);
    if (!found) throw new Error(`Ticket ${idOrIdentifier} v Linearu neexistuje.`);
    return found;
  }

  /** null jen pro neexistující ticket, výpadek Linearu se vyhodí. */
  async findIssue(idOrIdentifier: string): Promise<Issue | null> {
    try {
      const data = await this.query<{ issue: IssueNode | null }>(`query($id: String!) { issue(id: $id) { ${ISSUE_FIELDS} } }`, {
        id: idOrIdentifier,
      });
      return data.issue ? mapIssue(data.issue) : null;
    } catch (error) {
      if (error instanceof LinearApiError && error.codes.includes('ENTITY_NOT_FOUND')) return null;
      throw error;
    }
  }

  async openIssuesInProject(projectId: string, excludeStateTypes = ['completed', 'canceled']): Promise<IssueSummary[]> {
    const data = await this.query<{ issues: { nodes: { identifier: string; title: string; state: { name: string; type: string } }[] } }>(
      `query($projectId: ID!) {
        issues(first: 100, filter: { project: { id: { eq: $projectId } } }) { nodes { identifier title state { name type } } }
      }`,
      { projectId },
    );
    return data.issues.nodes
      .filter((node) => !excludeStateTypes.includes(node.state.type))
      .map((node) => ({ identifier: node.identifier, title: node.title, state: node.state.name }));
  }

  async projectId(name: string) {
    const data = await this.query<{ projects: { nodes: { id: string; name: string }[] } }>(
      `query($name: String!) { projects(filter: { name: { eq: $name } }) { nodes { id name } } }`,
      { name },
    );
    const found = data.projects.nodes[0];
    if (!found) throw new Error(`Projekt ${name} v Linearu neexistuje.`);
    return found.id;
  }

  async projectNames() {
    const data = await this.query<{ projects: { nodes: { name: string }[] } }>(`{ projects(first: 100) { nodes { name } } }`);
    return data.projects.nodes.map((node) => node.name);
  }

  async openAssignments(teamKey: string, states: string[]): Promise<IssueAssignment[]> {
    const issues: IssueAssignment[] = [];
    let cursor: string | null = null;

    do {
      const data: {
        issues: {
          nodes: { id: string; identifier: string; state: { name: string }; assignee: { id: string } | null; delegate: { id: string } | null }[];
          pageInfo: { hasNextPage: boolean; endCursor: string | null };
        };
      } = await this.query(
        `query($teamKey: String!, $states: [String!]!, $after: String) {
          issues(first: 100, after: $after, filter: {
            team: { key: { eq: $teamKey } }, state: { name: { in: $states }, type: { nin: ["completed", "canceled"] } }
          }) {
            nodes { id identifier state { name } assignee { id } delegate { id } }
            pageInfo { hasNextPage endCursor }
          }
        }`,
        { teamKey, states, after: cursor },
      );
      issues.push(
        ...data.issues.nodes.map((node) => ({
          id: node.id,
          identifier: node.identifier,
          state: node.state.name,
          assigneeId: node.assignee?.id ?? null,
          delegateId: node.delegate?.id ?? null,
        })),
      );
      cursor = data.issues.pageInfo.hasNextPage ? data.issues.pageInfo.endCursor : null;
    } while (cursor);

    return issues;
  }

  async updateIssue(issueId: string, input: Assignment & { stateId?: string }) {
    await this.query(`mutation($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success } }`, { id: issueId, input });
  }

  async comment(issueId: string, body: string): Promise<string> {
    const data = await this.query<{ commentCreate: { comment: { id: string } } }>(
      `mutation($issueId: String!, $body: String!) { commentCreate(input: { issueId: $issueId, body: $body }) { comment { id } } }`,
      { issueId, body },
    );
    return data.commentCreate.comment.id;
  }

  async createIssue(input: Assignment & { teamId: string; stateId: string; projectId?: string; title: string; description: string }) {
    const data = await this.query<{ issueCreate: { issue: { id: string; identifier: string; url: string } } }>(
      `mutation($input: IssueCreateInput!) { issueCreate(input: $input) { issue { id identifier url } } }`,
      { input },
    );
    return data.issueCreate.issue;
  }

  async relate(issueId: string, relatedIdentifier: string, type: 'related' | 'duplicate') {
    const related = await this.issue(relatedIdentifier);
    await this.query(
      `mutation($input: IssueRelationCreateInput!) { issueRelationCreate(input: $input) { success } }`,
      { input: { issueId, relatedIssueId: related.id, type } },
    );
  }
}

function mapIssue(node: IssueNode): Issue {
  return {
    id: node.id,
    identifier: node.identifier,
    title: node.title,
    description: node.description ?? '',
    url: node.url,
    createdAt: node.createdAt,
    state: node.state.name,
    stateType: node.state.type,
    project: node.project?.name ?? null,
    projectId: node.project?.id ?? null,
    labels: node.labels.nodes.map((label) => label.name),
    comments: node.comments.nodes
      .map((comment) => ({
        id: comment.id,
        body: comment.body,
        createdAt: comment.createdAt,
        author: comment.user?.name ?? 'neznámý',
        authorId: comment.user?.id ?? null,
      }))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
  };
}
