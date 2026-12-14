import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';
import { appDir, expandHome } from './env';

const projectSchema = z.object({
  linearProject: z.string().min(1),
  repo: z.string().min(1).transform(expandHome),
  instructions: z.string().optional(),
}).strict();

const jobSchema = z.object({
  name: z.string().regex(/^[a-z0-9-]+$/),
  cron: z.string().min(1),
  project: z.string().min(1),
  /** Relative to the app checkout, or absolute / `~/`. */
  promptFile: z
    .string()
    .min(1)
    .transform((path) => (path.startsWith('~') ? expandHome(path) : resolve(appDir, path))),
  issueTitle: z.string().min(1),
}).strict();

const configSchema = z.object({
  team: z.string().min(1),
  /** Email of the human's Linear account; assignee of every ticket. */
  human: z.string().email(),
  limits: z
    .object({
      analysis: z.number().int().min(1).max(6).default(3),
      development: z.number().int().min(1).max(6).default(3),
    })
    .strict()
    .default({}),
  pollSeconds: z.number().int().min(15).default(60),
  gapMinutes: z.number().int().min(1).default(5),
  runTimeoutMinutes: z.number().int().min(5).default(120),
  rateLimitRetryMinutes: z.number().int().min(1).default(30),
  /** Fast-forward to origin/main and restart; only enable on a checkout whose origin you control. */
  selfUpdate: z.boolean().default(false),
  claude: z
    .object({
      bin: z.string().default('claude'),
      /** Run `claude update` once a day. */
      autoUpdate: z.boolean().default(false),
      model: z.string().optional(),
      effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).optional(),
    })
    .strict()
    .default({}),
  review: z
    .object({
      enabled: z.boolean().default(true),
      level: z.enum(['low', 'medium', 'high']).default('medium'),
      maxRounds: z.number().int().min(1).max(10).default(5),
    })
    .strict()
    .default({}),
  states: z
    .object({
      triage: z.string().default('Triage …'),
      planning: z.string().default('Plánování'),
      needsHuman: z.string().default('Potřebuje člověka'),
      todo: z.string().default('Pracuj …'),
      implementing: z.string().default('Implementace'),
      needsTesting: z.string().default('Kontrola člověkem'),
      commitPush: z.string().default('Commit & push …'),
      done: z.string().default('Done'),
    })
    .strict()
    .default({}),
  projects: z.array(projectSchema).min(1),
  jobs: z.array(jobSchema).default([]),
}).strict();

export type Config = z.infer<typeof configSchema>;
export type ProjectConfig = Config['projects'][number];
export type JobConfig = Config['jobs'][number];

export function loadConfig(path = resolve(appDir, 'coding-agent.config.json')): Config {
  if (!existsSync(path)) throw new Error(`Chybí konfigurace ${path}, zkopíruj coding-agent.config.example.json.`);
  const config = configSchema.parse(JSON.parse(readFileSync(path, 'utf8')));

  for (const job of config.jobs) {
    if (!config.projects.some((project) => project.linearProject === job.project)) {
      throw new Error(`Job ${job.name} odkazuje na neznámý projekt ${job.project}.`);
    }
  }

  return config;
}

export function findProject(config: Config, linearProjectName: string | null | undefined) {
  return config.projects.find((project) => project.linearProject === linearProjectName) ?? null;
}
