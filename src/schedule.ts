import type { Phase } from './state/state';

/** analysis jen čte a běží souběžně i nad rozpracovaným repem; development mění repo, proto jeden na repo. */
export type Pool = 'analysis' | 'development';
export type RunKind = 'triage' | 'todo' | 'commit' | 'reply' | 'resume' | 'job';
type Limits = Record<Pool, number>;

/** Pool podle fáze, kterou běh skutečně zpracuje; report jen čte. */
export function poolOf(kind: RunKind, phase: Phase | undefined): Pool {
  if (kind === 'job') return 'analysis';
  if (kind === 'commit') return 'development';
  if (phase === 'report') return 'analysis';
  if (kind === 'todo') return 'development';
  return phase === 'implementation' || phase === 'commit' ? 'development' : 'analysis';
}

export class Slots {
  private readonly held = new Map<string, { pool: Pool; repo: string }>();

  constructor(private readonly limits: Limits) {}

  canStart(pool: Pool, repo: string) {
    if (this.count(pool) >= this.limits[pool]) return false;
    return pool === 'analysis' || ![...this.held.values()].some((slot) => slot.pool === 'development' && slot.repo === repo);
  }

  full() {
    return this.count('analysis') >= this.limits.analysis && this.count('development') >= this.limits.development;
  }

  take(key: string, pool: Pool, repo: string) {
    this.held.set(key, { pool, repo });
  }

  release(key: string) {
    this.held.delete(key);
  }

  private count(pool: Pool) {
    return [...this.held.values()].filter((slot) => slot.pool === pool).length;
  }
}
