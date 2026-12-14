import { homedir } from 'node:os';
import { z } from 'zod';
import { log } from './log';
import type { RunResult } from './runner';
import { formatMinutes, lastStructuredOutput } from './transcript';

const outputSchema = z.object({
  status: z.enum(['done', 'needs_human', 'blocked']),
  comment: z.string().min(1),
  related: z.array(z.object({ identifier: z.string(), relation: z.enum(['duplicate', 'related']), reason: z.string() })).optional(),
  review: z.object({ fixed: z.number().int(), dismissed: z.number().int(), pending: z.number().int() }).optional(),
});
export type Output = z.infer<typeof outputSchema>;
export type ReviewRound = { round: number; fixed: number; dismissed: number; pending: number; clean: boolean };
export type ReviewInfo = { rounds: ReviewRound[]; capped: boolean; failedRound?: number };

export function parseOutput(result: RunResult): Output {
  const parsed = outputSchema.safeParse(result.structured);
  if (parsed.success) return parsed.data;
  return { status: 'needs_human', comment: result.text || 'Agent nevrátil použitelný výstup.' };
}

/**
 * Zpráva ve frontě (třeba hand-back subagenta) po StructuredOutput vyvolá další tah, jehož výsledek
 * už výstup nemá. Vezme se poslední odevzdaný výstup a pozdní text se k němu připojí.
 */
export function recoverStructured(result: RunResult, sessionId: string, cwd: string, projectsDir?: string) {
  if (outputSchema.safeParse(result.structured).success) return;
  const parsed = outputSchema.safeParse(lastStructuredOutput(sessionId, cwd, result.startedAt, projectsDir));
  if (!parsed.success) return;
  log('run', `${sessionId.slice(0, 8)}: výstup obnoven z transkriptu, po odevzdání proběhl další tah`);
  const late = result.text.trim();
  result.structured = late ? { ...parsed.data, comment: `${parsed.data.comment}\n\n**Dodatek po odevzdání:** ${late}` } : parsed.data;
}

export function formatReviewInfo(info: ReviewInfo, maxRounds: number) {
  const parts = info.rounds.map((r) => (r.clean ? `kolo ${r.round}: čisté` : `kolo ${r.round}: opraveno ${r.fixed}, zamítnuto ${r.dismissed}, čeká ${r.pending}`));
  if (info.failedRound) parts.push(`kolo ${info.failedRound}: review selhalo`);
  if (!parts.length) return '';
  const warning = info.capped
    ? `\n⚠️ Strop ${maxRounds} kol dosažen, opravy z posledního kola už nikdo nezkontroloval. Poslední nálezy jsou níže.`
    : info.failedRound
      ? `\n⚠️ Review v kole ${info.failedRound} selhalo, změny od posledního úspěšného review nejsou zkontrolované.`
      : '';
  return `**Code review:** ${parts.join(' · ')}${warning}\n\n`;
}

export function timeFooter(minutes: number, total: number, session?: { id: string; repo: string }) {
  const time = `⏱ Coding Agent ${formatMinutes(minutes)} tento běh, celkem ${formatMinutes(total)}`;
  if (!session) return time;
  return `${time}\n\`cd ${session.repo.replace(homedir(), '~')} && claude --resume ${session.id}\``;
}
