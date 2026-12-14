import { realpathSync } from 'node:fs';
import { check } from './check';
import { loadConfig, type Config } from './config';
import { Dispatcher } from './dispatcher';
import { Linear } from './linear/client';
import { describe, log } from './log';
import { shutdown, shutdownSignal } from './shutdown';
import { State } from './state/state';
import { sleep } from './time';
import { formatMinutes } from './transcript';
import { Updater, confirmStart, guard, guardTrial } from './update';
import { ASSIGNMENT_RULES, Workflow, agentStates, resolveIdentity } from './workflow';

/** Systemd čeká TimeoutStopSec (90 s), pak zabije všechno. */
const DRAIN_TIMEOUT_MS = 60_000;
const BOOT_RETRY_MS = 10_000;
const BOOT_RETRY_MAX_MS = 5 * 60_000;

async function boot() {
  const config = loadConfig();
  const linear = new Linear();
  const state = new State();
  const identity = await resolveIdentity(linear, config.human, state.appActor().since);
  const flow = new Workflow(linear, await linear.team(config.team), agentStates(config.states), identity);
  const dispatcher = new Dispatcher(config, linear, state, flow);
  return { config, linear, state, flow, dispatcher };
}

/** Po změně pravidel přiřazení jednou srovná assignee a delegate u otevřených ticketů. */
async function syncAssignments({ config, state, flow }: Awaited<ReturnType<typeof boot>>) {
  if (state.appActor().assignmentRules === ASSIGNMENT_RULES) return;
  await flow.syncAssignments(Object.values(config.states));
  state.markAssignmentsSynced(ASSIGNMENT_RULES);
}

/** Checkouty agentů (repa projektů) po realpath; neexistující vynechá. */
function agentWorkdirs(config: Config) {
  return config.projects.flatMap(({ repo: dir }) => {
    try {
      return [realpathSync(dir)];
    } catch {
      return [];
    }
  });
}

/** Výpadek Linearu nebo sítě při startu není pád: zkouší znovu, dokud to crash guard nevzdá. Null = konec. */
async function bootWithRetry() {
  for (let delay = BOOT_RETRY_MS; !shutdownSignal.aborted; delay = Math.min(delay * 2, BOOT_RETRY_MAX_MS)) {
    try {
      const agent = await boot();
      await syncAssignments(agent);
      return agent;
    } catch (error) {
      log('agent', `start selhal, zkusím znovu za ${delay / 1000} s`, describe(error));
      if (await guard(guardTrial)) return null;
      await sleep(delay, shutdownSignal);
    }
  }
  return null;
}

/** Crash guard spouští main.ts před načtením tohohle modulu. */
async function run() {
  let signals = 0;
  const stop = (signal: NodeJS.Signals) => {
    if (signals++) return;
    log('agent', `${signal}: končím, rozdělané běhy přeruším a po startu na ně navážu`);
    shutdown();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  const agent = await bootWithRetry();
  if (!agent) process.exit(0);
  const { config, dispatcher } = agent;
  log('agent', `běžím, tým ${config.team}, ${config.projects.length} projektů, ${config.jobs.length} jobů, poll ${config.pollSeconds}s`);
  const updating = config.selfUpdate ? new Updater(dispatcher, agentWorkdirs(config)).run() : Promise.resolve();

  let confirmed = false;
  while (!shutdownSignal.aborted) {
    try {
      await dispatcher.tick();
      if (!confirmed) confirmStart();
      confirmed = true;
    } catch (error) {
      log('agent', 'tick selhal', describe(error));
      if (!confirmed && (await guard(guardTrial))) shutdown();
    }
    await sleep(config.pollSeconds * 1000, shutdownSignal);
  }
  const drained = await dispatcher.drain(DRAIN_TIMEOUT_MS);
  await updating;
  log('agent', drained ? 'ukončeno čistě' : `po ${DRAIN_TIMEOUT_MS / 1000} s pořád něco běží, končím i tak`);
  process.exit(0);
}

async function once() {
  const agent = await boot();
  await syncAssignments(agent);
  await agent.dispatcher.tick();
  await agent.dispatcher.idle();
}

async function job(name: string | undefined) {
  if (!name) throw new Error('Použití: pnpm job <název>');
  const { dispatcher } = await boot();
  await dispatcher.runJobNow(name);
}

async function status() {
  const { config, state } = await boot();
  const rows = state.issues();
  if (!rows.length) console.log('Žádný rozpracovaný ticket.');
  for (const [, item] of rows) {
    const flags = [item.inFlight ? 'běží/přerušeno' : null, item.retryAfter ? `retry ${item.retryAfter.slice(11, 16)}` : null]
      .filter(Boolean)
      .join(', ');
    console.log(
      `${item.identifier.padEnd(9)} ${item.phase.padEnd(15)} ${formatMinutes(item.activeMinutes).padEnd(12)} běhů ${item.runs}  session ${item.sessionId}${flags ? `  [${flags}]` : ''}`,
    );
  }
  for (const item of config.jobs) {
    const s = state.job(item.name);
    console.log(`job ${item.name}: naposledy ${s.lastRunAt ?? 'nikdy'}, commit ${s.lastCommit?.slice(0, 8) ?? '-'}`);
  }
}

export const commands: Record<string, (arg?: string) => Promise<void>> = { run, once, job, status, check };
