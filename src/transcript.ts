import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';

export type Segment = { start: Date; end: Date };

const PROJECTS_DIR = resolve(process.env.CLAUDE_CONFIG_DIR ?? resolve(homedir(), '.claude'), 'projects');

/** Claude ukládá transkript pod cestou cwd s nahrazenými oddělovači. */
export function transcriptPath(sessionId: string, cwd: string, projectsDir = PROJECTS_DIR) {
  const direct = resolve(projectsDir, cwd.replace(/[/.]/g, '-'), `${sessionId}.jsonl`);
  if (existsSync(direct)) return direct;

  for (const dir of readdirSync(projectsDir, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    const candidate = resolve(projectsDir, dir.name, `${sessionId}.jsonl`);
    if (existsSync(candidate)) return candidate;
  }

  return null;
}

/** Hlavní transkript plus transkripty subagentů ve složce `<session-id>/`. */
function sessionTranscripts(mainPath: string): string[] {
  const paths = [mainPath];
  const dir = mainPath.replace(/\.jsonl$/, '');
  if (existsSync(dir)) {
    for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.jsonl')) paths.push(resolve(entry.parentPath, entry.name));
    }
  }
  return paths;
}

function readTimestamps(paths: string[], from: Date, to: Date): Date[] {
  const stamps: Date[] = [];
  for (const path of paths) {
    for (const line of readFileSync(path, 'utf8').split('\n')) {
      const match = /"timestamp":"([^"]+)"/.exec(line);
      if (!match) continue;
      const at = new Date(match[1]);
      if (!Number.isNaN(at.getTime()) && at >= from && at <= to) stamps.push(at);
    }
  }
  return stamps.sort((a, b) => a.getTime() - b.getTime());
}

/**
 * Souvislé úseky aktivity. Mezera delší než gapMs (čekání na limit, zásah
 * člověka po dnech) úsek ukončí a do času se nepočítá.
 */
export function activeSegments(stamps: Date[], gapMs: number): Segment[] {
  const segments: Segment[] = [];
  for (const at of stamps) {
    const last = segments.at(-1);
    if (last && at.getTime() - last.end.getTime() <= gapMs) {
      last.end = at;
    } else {
      segments.push({ start: at, end: at });
    }
  }
  return segments;
}

export function segmentsMinutes(segments: Segment[]) {
  const ms = segments.reduce((sum, segment) => sum + (segment.end.getTime() - segment.start.getTime()), 0);
  return Math.max(1, Math.round(ms / 60_000));
}

export function formatMinutes(minutes: number) {
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return hours ? `${hours} h ${String(rest).padStart(2, '0')} min` : `${rest} min`;
}

/** Aktivní úseky běhu podle transkriptu session; bez transkriptu celý běh. */
export function measureRun(sessionId: string, cwd: string, run: { startedAt: Date; endedAt: Date }, gapMinutes: number): Segment[] {
  const path = transcriptPath(sessionId, cwd);
  if (!path) return [{ start: run.startedAt, end: run.endedAt }];
  const stamps = readTimestamps(sessionTranscripts(path), run.startedAt, run.endedAt);
  return stamps.length ? activeSegments(stamps, gapMinutes * 60_000) : [{ start: run.startedAt, end: run.endedAt }];
}

/** Subagenti session, které ukončení procesu zabilo uprostřed práce (od `since`). */
export function interruptedSubagents(sessionId: string, cwd: string, since: Date, projectsDir = PROJECTS_DIR): string[] {
  const main = transcriptPath(sessionId, cwd, projectsDir);
  if (!main) return [];
  const names: string[] = [];
  for (const path of sessionTranscripts(main).slice(1)) {
    const lines = readFileSync(path, 'utf8').trimEnd().split('\n');
    const last = lines.at(-1) ?? '';
    if (!/Request interrupted/.test(last)) continue;
    const stamp = /"timestamp":"([^"]+)"/.exec(last)?.[1];
    if (!stamp || new Date(stamp) < since) continue;
    names.push(agentDescription(path));
  }
  return names;
}

/** Popis úkolu je v sousedním meta souboru; v transkriptu by první "description" patřila definici nástroje. */
function agentDescription(transcriptPath: string) {
  const meta = transcriptPath.replace(/\.jsonl$/, '.meta.json');
  try {
    const parsed = JSON.parse(readFileSync(meta, 'utf8')) as { description?: string };
    if (parsed.description) return parsed.description;
  } catch {
    // bez meta souboru stačí název
  }
  return transcriptPath.replace(/^.*\//, '').replace(/\.jsonl$/, '');
}

/** Poslední vstup StructuredOutput v hlavním transkriptu od `since`. */
export function lastStructuredOutput(sessionId: string, cwd: string, since: Date, projectsDir = PROJECTS_DIR): unknown {
  const main = transcriptPath(sessionId, cwd, projectsDir);
  if (!main) return null;
  let found: unknown = null;
  for (const line of readFileSync(main, 'utf8').split('\n')) {
    if (!line.includes('"StructuredOutput"')) continue;
    let entry: { type?: string; timestamp?: string; message?: { content?: unknown } };
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry.type !== 'assistant' || !entry.timestamp || new Date(entry.timestamp) < since) continue;
    if (!Array.isArray(entry.message?.content)) continue;
    for (const block of entry.message.content as { type?: string; name?: string; input?: unknown }[]) {
      if (block.type === 'tool_use' && block.name === 'StructuredOutput') found = block.input;
    }
  }
  return found;
}
