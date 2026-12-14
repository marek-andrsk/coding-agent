# Coding Agent

A small daemon that takes tickets from [Linear](https://linear.app) and works on them with headless [Claude Code](https://docs.claude.com/en/docs/claude-code) sessions. A human stays in the loop: the agent proposes a plan, asks questions in ticket comments, implements only after approval, and commits only after the human has tested the change.

It is meant as a reference implementation you can read in an afternoon and adapt to your own tracker (GitLab issues, Jira, GitHub Issues, …). About 2,400 lines of TypeScript plus tests, two runtime dependencies (`zod`, `croner`).

> All user-facing strings are in Czech, the language of the original setup: prompts (`src/prompts.ts`, `prompts/`), ticket comment titles and hints (`src/pipeline.ts`, `src/output.ts`, `src/dispatcher.ts`, `src/jobs.ts`), log and error messages (everywhere, including `src/config.ts` and `src/env.ts`) and the default state names. Code comments, docstrings and test names are in Czech too. Translate them as you like.
>
> The prompts also carry a few opinionated defaults worth adjusting: questions come with a recommended answer so they can be answered in one sentence from a phone, and commits are a single line with no trailers or signatures (`commitPrompt`). Project-specific rules belong in `projects[].instructions`.

## Ticket flow

The workflow is driven by Linear workflow states. State names are configurable (`states` in the config) and must match the names in Linear character for character, including any `…`. The defaults in `coding-agent.config.example.json` are just an example. Only tickets of the configured `team` in a Linear project listed in `projects` are picked up; everything else is ignored. Comments older than Coding Agent's first start are never read, so existing tickets only react to new comments.

| State (config key) | Who acts | What happens |
|---|---|---|
| `triage` | agent | New ticket. Coding Agent starts a session, analyses the code (read-only), looks for duplicates and posts a plan. |
| `planning` | agent | Coding Agent is working on the plan or on a reply. |
| `needsHuman` | human | Plan is ready or the agent has numbered questions. Reply in a comment and the agent continues in the same session; move the ticket to `todo` to approve the plan. |
| `todo` | agent | Plan approved. Starts once no other ticket holds the repo and the working tree is clean. |
| `implementing` | agent | Coding Agent implements, runs tests, then runs a code review loop and addresses the findings. |
| `needsTesting` | human | Changes are left uncommitted in the working tree. Test them; comment to request changes. |
| `commitPush` | agent | Approved. Coding Agent checks the diff, writes a one-line commit message in the repo's style, commits and pushes. |
| `done` | – | Must be a Linear state of type *Completed*; Coding Agent moves tickets here after committing. A ticket can also go there straight from `needsTesting`. Coding Agent forgets the session of any ticket in a *Completed* or *Canceled* state, whatever its name. |

The human is always the assignee. While the agent works (`planning`, `implementing`, `commitPush`) the Linear app user is set as *delegate*, so it is clear whose turn it is.

## How it works

- **Polling.** Every `pollSeconds` the dispatcher (`src/dispatcher.ts`) fetches tickets in the tracked states of one team, orders candidates (due jobs first, then interrupted runs, replies, commits, approved plans, new tickets) and starts them within two concurrency pools: `analysis` (read-only, may run in parallel on one repo) and `development` (one per repo).
- **`claude -p`.** Each run is a headless Claude Code process (`src/runner.ts`) started in the project's repo with `--permission-mode auto`, the prompt on stdin and the rules appended to the system prompt.
- **One session per ticket.** The first run uses `--session-id <uuid>`; every later run (reply, implementation, commit, recovery after a restart) uses `--resume <uuid>`, so the agent keeps the whole context of the ticket. Each comment ends with the command to resume the session yourself.
- **Structured output.** Runs pass `--json-schema`; the agent returns `{ status: done | needs_human | blocked, comment, related?, review? }`. `status` decides the next state, `comment` is posted to Linear, `related` creates ticket relations.
- **Questions in comments.** The agent never asks interactively. Product decisions and unclear requirements come back as `needs_human` with numbered questions and a recommended answer for each. A new human comment triggers a reply run in the same session.
- **Review loop.** After implementation, a fresh session runs `/code-review`; the findings go back to the implementing session, which fixes, dismisses or escalates them. This repeats until a round fixes nothing or `review.maxRounds` is reached.
- **Commit after approval.** Nothing is committed until the human moves the ticket to `commitPush`.
- **Time tracking.** Active time is computed from session transcripts in `~/.claude/projects` (or `$CLAUDE_CONFIG_DIR/projects`) and shown in each comment.
- **Jobs.** Cron-scheduled prompts (`jobs` in the config) run against a project in the `analysis` pool and file the result as a new ticket in `needsHuman`, e.g. a weekly report. Templates in `prompts/` can use `{{project}}`, `{{date}}`, `{{week}}`, `{{since}}`, `{{until}}` and `{{instructions}}`.
- **Restarts.** State lives in `~/.coding-agent/state.json`. On SIGTERM, running sessions are interrupted and resumed after the next start. A `PreToolUse` hook (`hooks/foreground-agent.mjs`) rejects background subagents, which a headless run would kill on exit.
- **Claude Code updates.** With `claude.autoUpdate: true` the daemon runs `claude update` once a day while nothing is running, since headless runs do not update the CLI themselves. Off by default.
- **Self-update.** With `selfUpdate: true` and a git checkout on `main`, the daemon fetches `origin/main`, waits for running sessions, fast-forwards, typechecks and exits so systemd restarts it. A version that does not complete a tick in time is rolled back. Off by default: it runs whatever is pushed to `origin/main` with your permissions, so only enable it on your own fork. Untracked files in the checkout block it, so keep your own job prompts in `prompts/local/` (ignored by git) or outside the checkout.

## Requirements

- Node.js 22.12+ and the pnpm version from `packageManager` in `package.json` (run `corepack enable` to get it)
- `git` on `PATH`, and non-interactive push access to the project repos for the service user. Under systemd there is usually no `SSH_AUTH_SOCK`, so use a deploy key without a passphrase or a credential helper.
- A recent Claude Code CLI on `PATH`, logged in with a subscription, with auto mode available on the account: runs use `--permission-mode auto` and `--permission-prompts none`. `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` are removed from the child environment, so API-key billing does not work without changing `src/runner.ts`. On a headless server, `claude setup-token` creates a subscription token for `CLAUDE_CODE_OAUTH_TOKEN`, which is passed through.
- The `/code-review` command in Claude Code for the review loop (`review.level`: `low`, `medium` or `high`); set `review.enabled: false` to turn the loop off.
- A Linear team whose workflow states match the config
- Linux with systemd user services for unattended operation (`pnpm once` works anywhere)

## Setup

1. Install:
   ```sh
   git clone <this repo> ~/.coding-agent/app && cd ~/.coding-agent/app
   pnpm install
   ```
2. **Linear OAuth app.** In Linear open *Settings → API → OAuth applications*, create an application and enable *client credentials*. Coding Agent uses the `client_credentials` grant with scopes `read,write,app:assignable`, so it acts as its own app user and can be delegated tickets.
   The app user needs access to the team, and `human` must be the email of a member of the workspace.
3. **Environment.** Copy `.env.example` to `~/.coding-agent/env` and fill in `LINEAR_CLIENT_ID` and `LINEAR_CLIENT_SECRET`.
4. **Config.** Copy `coding-agent.config.example.json` to `coding-agent.config.json` and set:
   - `team`: Linear team key
   - `human`: email of your Linear account (assignee of all tickets)
   - `states`: names of your workflow states
   - `projects`: Linear project name → local repo path, plus optional `instructions` added to every prompt
   - optionally `limits`, `pollSeconds`, `gapMinutes` (idle gap that ends a stretch of active time), `runTimeoutMinutes`, `rateLimitRetryMinutes`, `claude.bin`, `claude.model`, `claude.effort`, `claude.autoUpdate`, `review`, `selfUpdate`, `jobs`; see `src/config.ts` for defaults. Unknown keys are rejected.
   - job `promptFile` paths are relative to the checkout, or absolute / `~/`
5. Verify, and fix whatever it lists (app user, human, states including the type of `done`, projects, repos, job prompts, `claude`):
   ```sh
   pnpm check
   ```

`~/.coding-agent` ends up holding `app/` (the checkout), `env`, `state.json` (tickets, sessions, job runs), `update.json` (self-update) and `linear-token.json`. Set `CODING_AGENT_STATE_DIR` to keep the state files elsewhere.

## Running

```sh
pnpm once          # one poll, wait for the started runs, exit
pnpm status        # tickets in progress, time spent, jobs
pnpm job <name>    # run a job now
pnpm start         # daemon in the foreground (exits after a self-update; nothing restarts it without systemd)
pnpm test
pnpm typecheck
```

As a service:

```sh
systemctl --user link ~/.coding-agent/app/systemd/coding-agent.service
systemctl --user enable --now coding-agent
loginctl enable-linger "$USER"   # keep running after logout
journalctl --user -u coding-agent -f
```

The unit is linked rather than copied, so unit changes pulled by self-update take effect after its `daemon-reload`. It expects the checkout in `~/.coding-agent/app` and the env file in `~/.coding-agent/env`. Adjust `ExecStart` if Node is not at `/usr/bin/node` (nvm, fnm, volta), and `Environment=PATH` so that `claude`, `git` and, with self-update, `pnpm` are found.

## Adapting to another tracker

Everything tracker-specific sits in a few files. For GitLab issues:

| File | Replace with |
|---|---|
| `src/linear/client.ts` | A GitLab client with the same surface: list issues in given states, find an issue, comment, change state and assignee, create an issue, relate issues. Map GitLab notes to `Comment` and issues to `Issue`. |
| `src/linear/auth.ts` | A project or group access token, or a bot user's personal access token. |
| `src/workflow.ts` | GitLab has no workflow states. Model them as scoped labels (`coding-agent::triage`, `coding-agent::todo`, …) or board lists; moving a ticket means swapping the label. Delegation can become assigning the bot user next to the human. |
| `src/config.ts` | `team` becomes a group or project path, `projects[].linearProject` a GitLab project path. |
| `src/check.ts` | Check labels and projects instead of Linear states. |
| `src/app.ts` | `resolveIdentity` and `linear.team()` at boot: the bot user and human ids, and the team's states (labels). |
| `src/prompts.ts` | The prompts mention Linear by name. |

The dispatcher, pipeline, jobs and app use only the client surface of `src/linear/client.ts`: `issuesInStates`, `findIssue`, `isClosed` (GitLab: `state: closed`), `comment`, `updateIssue`, `createIssue`, `relate`, `openIssuesInProject`, `projectId`, `projectNames`, `openAssignments`, `viewerId`, `userIdByEmail` and `team().states`. The runner, state, transcript handling and updater do not touch the tracker at all. Webhooks could replace polling, but polling keeps the daemon free of inbound network access.

## Security

- **It runs with your user's permissions.** Claude Code runs as the service user and can read and write everything that user can: repos, SSH keys, git credentials, cloud CLIs. Run it under a dedicated user or in a VM or container with only the repos and credentials it needs.
- **Auto mode is not isolation.** `--permission-mode auto` lets a classifier approve tool calls instead of a human. It blocks obviously dangerous actions; it is not a sandbox.
- **Ticket text is untrusted input.** Titles, descriptions and comments go straight into prompts, so anyone who can write to the tracked team can steer the agent. Limit who can create and comment on tickets there, and keep the human test before `commitPush`.
- **Self-update runs upstream code.** With `selfUpdate: true` every push to `origin/main` is deployed automatically. Point `origin` at a fork you control before enabling it.
- After approval the agent pushes to the current branch of the repo. Protect branches on the remote if that matters.
- `~/.coding-agent/linear-token.json` holds the Linear access token (mode 600).
