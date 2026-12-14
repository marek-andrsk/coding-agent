import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { promisify } from 'node:util';
import { loadConfig } from './config';
import { Linear } from './linear/client';
import { describe } from './log';

const exec = promisify(execFile);

export async function check() {
  const config = loadConfig();
  const linear = new Linear();
  const team = await linear.team(config.team);
  const problems: string[] = [];

  console.log(`Linear app user: ${await linear.viewerId()}`);
  await linear.userIdByEmail(config.human).then(
    (id) => console.log(`člověk ${config.human}: ${id}`),
    (error: unknown) => problems.push(describe(error)),
  );

  for (const name of Object.values(config.states)) {
    if (!team.states.some((state) => state.name === name)) problems.push(`stav "${name}" v týmu ${team.key} chybí`);
  }
  const done = team.states.find((state) => state.name === config.states.done);
  if (done && done.type !== 'completed') problems.push(`stav "${done.name}" musí být typu Completed, je ${done.type}`);

  const projects = await linear.projectNames();
  for (const project of config.projects) {
    if (!projects.includes(project.linearProject)) problems.push(`projekt "${project.linearProject}" v Linearu chybí`);
    if (!existsSync(project.repo)) problems.push(`repo ${project.repo} neexistuje`);
    else if (!existsSync(`${project.repo}/.git`)) problems.push(`${project.repo} není git repo`);
  }

  for (const job of config.jobs) {
    if (!existsSync(job.promptFile)) problems.push(`prompt ${job.promptFile} pro job ${job.name} chybí`);
  }

  try {
    const { stdout } = await exec(config.claude.bin, ['--version']);
    console.log(`claude: ${stdout.trim()}`);
  } catch {
    problems.push(`claude (${config.claude.bin}) nejde spustit`);
  }

  console.log(`tým: ${team.name} (${team.key}), stavy: ${team.states.map((state) => state.name).join(', ')}`);
  if (problems.length) {
    console.log('\nProblémy:');
    for (const problem of problems) console.log(`- ${problem}`);
    process.exitCode = 1;
  } else {
    console.log('\nVšechno sedí.');
  }
}
