import type { Issue, IssueSummary } from './linear/client';

export const OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    status: { type: 'string', enum: ['done', 'needs_human', 'blocked'] },
    comment: { type: 'string' },
    related: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          identifier: { type: 'string' },
          relation: { type: 'string', enum: ['duplicate', 'related'] },
          reason: { type: 'string' },
        },
        required: ['identifier', 'relation', 'reason'],
      },
    },
    review: {
      type: 'object',
      properties: {
        fixed: { type: 'integer' },
        dismissed: { type: 'integer' },
        pending: { type: 'integer' },
      },
      required: ['fixed', 'dismissed', 'pending'],
    },
  },
  required: ['status', 'comment'],
} as const;

export const SYSTEM_APPEND = `
Jsi Coding Agent, agent zpracovávající tickety z Linearu. Běžíš bez dozoru v headless režimu, nikdo ti neodpoví v terminálu.

Pravidla:
- Necommituj ani nepushuj, dokud k tomu nedostaneš výslovný pokyn ve fázi commitu. Nepřepínej branch ani neresetuj working tree. Změny nech necommitnuté, člověk je nejdřív otestuje.
- Nemůžeš se ptát interaktivně. Otázky vracíš ve výstupu, dispatcher je pošle jako komentář v Linearu a člověk odpoví tam.
- Agent volej vždy s run_in_background: false, i za cenu, že subagenti poběží za sebou. Jakmile ukončíš tah bez volání nástroje, harness vynutí finální výstup a rozběhnuté subagenty zabije; nikdy nečekej textem na to, až něco doběhne. Doběhlému subagentovi nepiš přes SendMessage, poběží na pozadí; další úpravu zadej novým Agent voláním a výstup odevzdej, až když nic neběží.
- Produktová rozhodnutí, nejasné zadání a edge cases nerozhoduj sám. Vrať status needs_human s očíslovanými otázkami a u každé navrhni doporučenou volbu, ať jde odpovědět jednou větou z telefonu.
- Když je akce zamítnutá oprávněním, neobcházej to. Popiš, co bylo potřeba, a vrať status blocked.
- Výstup je vždy JSON podle schématu: status (done | needs_human | blocked), comment (markdown česky, jde přímo do komentáře v Linearu), related (volitelně, jiné tickety, které tenhle duplikuje nebo s ním souvisí), review (po zapracování code review počty fixed, dismissed, pending).
- Kód neprocházej sám. Na analýzu relevantních částí použij subagenta (Explore) a do vlastního kontextu ber jen jeho závěry.
- Ve fázi plánování, u reportů a při odpovědích na komentáře v těchto fázích nic v repu neměň: žádný Edit ani Write, Bash jen pro čtení (git log, git diff, testy). Soubory upravuješ výhradně ve fázi implementace. Necommitnuté změny v repu můžou patřit jinému rozpracovanému ticketu, nesahej na ně.
- comment piš stručně a věcně, bez popisu nástrojů a interních kroků. Cesty k souborům uváděj, když člověk bude potřebovat jít na konkrétní místo.
`.trim();

function formatComments(issue: Issue) {
  if (!issue.comments.length) return '_bez komentářů_';
  return issue.comments.map((c) => `- **${c.author}** (${c.createdAt.slice(0, 16).replace('T', ' ')}):\n${indent(c.body)}`).join('\n');
}

function indent(text: string) {
  return text
    .split('\n')
    .map((line) => `  ${line}`)
    .join('\n');
}

function issueHeader(issue: Issue, instructions?: string) {
  return [
    `# Ticket ${issue.identifier}: ${issue.title}`,
    `Projekt: ${issue.project ?? 'bez projektu'} · ${issue.url}`,
    `Labely: ${issue.labels.join(', ') || 'žádné'}`,
    '',
    '## Zadání',
    issue.description || '_bez popisu_',
    '',
    '## Komentáře',
    formatComments(issue),
    instructions ? `\n## Instrukce projektu\n${instructions}` : '',
  ].join('\n');
}

export function analysisPrompt(issue: Issue, others: IssueSummary[], approvedState: string, instructions?: string) {
  const otherList = others
    .filter((other) => other.identifier !== issue.identifier)
    .map((other) => `- ${other.identifier} (${other.state}): ${other.title}`)
    .join('\n');

  return `${issueHeader(issue, instructions)}

## Další otevřené tickety v projektu
${otherList || '_žádné_'}

## Úkol: návrh řešení, zatím neimplementuj
1. Přes subagenta zjisti, čeho se ticket týká a kde v kódu. Nic neměň.
2. Když ticket zjevně duplikuje nebo úzce souvisí s jiným otevřeným ticketem, uveď to v related a v komentáři navrhni, jestli je spojit.
3. V comment vždy stručně shrň návrh řešení: co se změní, které soubory, rizika, náročnost (malá / střední / velká).
4. Když je něco potřeba produktově rozhodnout nebo je zadání nejasné, přidej očíslované otázky s doporučenou volbou a vrať needs_human. Jinak vrať done. Člověk návrh schválí přesunem ticketu do stavu „${approvedState}".`;
}

export function commentsBlock(comments: Issue['comments']) {
  if (!comments.length) return '';
  return `## Nové komentáře\n${comments.map((c) => `- **${c.author}**:\n${indent(c.body)}`).join('\n')}\n\n`;
}

export function replyPrompt(newComments: Issue['comments'], phase: 'analysis' | 'implementation' | 'commit' | 'report') {
  const next = {
    analysis:
      'Zapracuj odpovědi do návrhu řešení. Když je všechno rozhodnuté, vrať done s finálním návrhem. Jinak zase needs_human s dalšími otázkami.',
    implementation: 'Uprav implementaci podle toho, včetně oprav z review, které čekaly na rozhodnutí. Necommituj. Když je hotovo, vrať done se shrnutím změn. Jinak needs_human.',
    commit: 'Pokračuj ve fázi commitu podle odpovědi. Když je commit a push hotový, vrať done. Jinak needs_human.',
    report: 'Odpověz na dotazy k reportu. V repu nic neměň, jen čti. Vrať needs_human, ticket zůstává otevřený pro další dotazy, zavírá ho člověk.',
  }[phase];

  return `${commentsBlock(newComments)}${next}`;
}

export function implementPrompt(issue: Issue | null, approvedState: string, instructions?: string) {
  const header = issue ? `${issueHeader(issue, instructions)}\n\n` : '';
  return `${header}## Úkol: implementace
Plán byl schválen (ticket je ve stavu „${approvedState}"). Implementuj ho.
- Drž se plánu a schválených rozhodnutí z komentářů. Když narazíš na nové produktové rozhodnutí, vrať needs_human.
- Spusť relevantní testy, typecheck nebo lint podle projektu a oprav, co jsi rozbil.
- Před odevzdáním projdi git status a git diff --stat. Nedokončené změny z tvého vlastního běhu (třeba po přerušeném subagentovi) dokonči. Změny, které nejsou tvoje, nech být a v comment je jen popiš.
- Necommituj, změny nech v working tree.
- V comment shrň: co jsi změnil a kde, jak to otestovat ručně, na co si dát při testování pozor.`;
}

export function commitPrompt(issue: Issue | null, instructions?: string) {
  const header = issue ? `${issueHeader(issue, instructions)}\n\n` : '';
  return `${header}## Úkol: commit a push
Člověk změny otestoval a schválil. Teď máš výslovný pokyn commitnout a pushnout.
1. Projdi \`git status\` a \`git diff\` a ověř, že working tree obsahuje jen změny související s tímto ticketem. Když je tam cokoli navíc (cizí soubory, ladicí výpisy, zapomenuté změny), nic necommituj a vrať needs_human s výčtem toho, co tam být nemá.
2. Podívej se na posledních dvacet commitů (\`git log --oneline -20\`) a odvoď z nich styl zpráv. Navrhni konvenční jednořádkovou commit message ve stejném stylu, jazyce a formátu.
3. Přidej všechny relevantní soubory, commitni s touhle zprávou a pushni do aktuální branche. Zpráva je jen jeden řádek: žádné tělo, žádný Co-Authored-By ani jiný trailer, žádný podpis.
4. Vrať done a v comment uveď commit message a hash. Když push selže, vrať blocked s chybou.`;
}

export function continuePrompt() {
  return 'Předchozí běh byl přerušen. Zjisti, v jakém stavu je práce, a pokračuj tam, kde jsi skončil. Výstup zase podle schématu.';
}

export function reviewFeedbackPrompt(review: string, round: number, maxRounds: number) {
  return `## Nezávislé code review tvých změn (kolo ${round} z ${maxRounds})
${review}

Nejdřív každý nález zařaď do jedné ze tří skupin, nic zatím neměň:
- **opravit**: regrese nebo jasná chyba, u které není co rozhodovat.
- **zamítnout**: nález je irelevantní nebo mylný.
- **rozhodnutí**: edge case, chování, které zadání neřeší, nebo produktová otázka.

Pak podle toho, jestli je něco ve skupině rozhodnutí:
- **Ano**: nic neimplementuj, ani nálezy ze skupiny opravit. Vrať needs_human a v comment plán: co bys opravil a jak, co zamítáš a proč, a očíslované otázky s doporučenou volbou. Po odpovědi opravíš všechno naráz.
- **Ne**: oprav nálezy ze skupiny opravit, znovu spusť relevantní testy nebo typecheck a vrať done. V comment seznam nálezů se stavem opraveno / zamítnuto a proč, plus finální shrnutí: co jsi změnil, jak testovat, na co si dát pozor.

Do pole review vždy vrať počty: fixed, dismissed, pending. Při needs_human je fixed 0.`;
}

export function jobPrompt(template: string, values: Record<string, string>) {
  return template.replace(/\{\{(\w+)\}\}/g, (_, key: string) => values[key] ?? '');
}

export function recoverPrompt(agents: string[]) {
  return `## Přerušený běh
Ukončení procesu zabilo tvoje subagenty na pozadí, než dokončili práci: ${agents.join(', ')}. Jejich výsledek nemáš a v repu mohou být jejich rozpracované změny.
Projdi git status a git diff, zjisti, co zůstalo nedokončené, a dokonči to sám nebo subagenty v popředí (run_in_background: false). Pak pokračuj podle původního úkolu a vrať výstup podle schématu.`;
}
