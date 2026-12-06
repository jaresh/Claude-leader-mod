# Foreman

Foreman runs your work through one **lead session** that only delegates. Start it with `./foreman`; every command it adds is `/foreman-<name>` (`/foreman-jobs`, `/foreman-projects`, `/foreman-budget`, `/foreman-doctor`, …), so none clashes with Claude Code's own.

Claude Code mods (plugins with a hooks module) for working through one **lead session**: it delegates typed jobs to workers (Claude subagents or GitHub Copilot CLI), tracks them live on an animated dashboard beside the chat, and stops at the gates you answer (plan approval, review). A second mod runs agent code reviews with comments on individual lines.

This is a proof of concept. Screenshots are from real CLI sessions; personal details are hidden in them.

## Quick start

```sh
git clone https://github.com/jaresh/Claude-leader-mod.git
cd Claude-leader-mod
./setup.sh        # once
./foreman          # each morning
```

The leader is one session you start at the beginning of the day, in this repo. It manages every job you need done, on any project on disk.

**Everything lives in this repo,** ignored by git, and nothing is installed outside it:

| Folder | What it holds |
|---|---|
| `local/` | your settings (`config.json`), your own tools, the credential policy and vault, the leader's workflows, run files, worktrees |
| `projects/<name>/` | each project's setup and knowledge: `project.json`, `knowledge.md`, `workflows.json`, `tools.json` (see [projects/README.md](projects/README.md)) |
| `repos/` | projects cloned for the leader from a git URL |
| `mods/` | the leader itself, jobdesk and reviewdesk: the only part in git, so `git pull` updates it |

`./setup.sh` does the setup in one go:
1. **Checks the machine:** Claude Code, `python3` and `git` are required; `gh`, `curl`, `jq`, `rg` and Copilot CLI are used when present. It also checks that both mods validate.
2. **Writes your settings** to `local/config.json`, asking a few questions: spend limits for Claude and Copilot, the leader's model, and, with Copilot installed, the Copilot model for each job difficulty (Haiku, Sonnet and Opus 5.5 by default; Enter keeps them). An existing file is kept; `--reconfigure` asks again and keeps your values. A first run copies what an earlier version kept in `~/.claude/jobdesk` into `local/`.
3. **Connects your systems,** if you want: Jira, Confluence, a service API, test reports. URLs and emails go into the config; tokens go into the credential store, typed hidden.
4. **Adds your projects:** a folder, or a git URL cloned into `repos/` (`--project PATH|URL`, repeatable). The leader scans each one and starts its onboarding job when it next starts.

`--yes` takes every default and asks nothing.

`./foreman` starts Claude Code in this folder, from wherever you run it, with both mods loaded from `mods/`. jobdesk turns itself on only there: loaded in a session anywhere else, it leaves the model, compaction and the pane alone, and keeps only its credential guard.

Inside the leader, `/foreman-doctor` checks everything again; `/foreman-projects` lists your projects, and `/foreman-projects add <path or git URL>` adds one. Or just ask: "add the project ~/work/shop", or "start a new project, billing, for the shop's invoices", which makes a new git repository in `repos/billing`.

## jobdesk mod

`mods/jobdesk` is a Claude Code mod (a plugin with a hooks module). Inside one lead session it gives you:

- **Jobs pane** docked next to the chat, an animated dashboard that redraws 4 times a second while jobs run:
  - The header and a session card show the leader's model, a context bar, the estimated cost and rate-limit bars.
  - A card for each job that needs you pulses amber.
  - A card for each running job shows its phase pipeline (`✓ Plan ─ ⠇ Implement ─ ◦ Verify ─ ◇ Review ─ ○ Complete`) with a spinner, plus the worker's latest note.
  - A timeline lane per job is coloured by phase, with amber stretches for time spent waiting on you.
  - A session log lists starts, phase moves, gates, your answers, blocked tool calls and worker notes.

  See `docs/screenshots/deck-running.gif`.
- **Inbox for your input, with options.** Jobs waiting on a plan approval, a review or a question appear at the top of the pane, like a question in Claude Code's interactive mode:
  - The worker offers 2 to 4 numbered options, each with a one-line trade-off. It marks the one it recommends (★). Options that accept the plan or the work pass the gate; the others send the job back with your choice.
  - The last field is your own answer. Type `2: also update the docs` to pick option 2 and add a note.
  - **Cancel job** stops the job.
  - A row above the prompt says which jobs need you and what is recommended. You also get a toast and a notification.
- **Leader tools:**
  - `job_start` starts a job.
  - `job_status` lists the jobs.
  - `job_answer` relays a decision you stated in the chat, for example "option 2 for job 1", with your own words as a note. The worker also gets your message as you typed it, and your words win over the leader's relay. A question of yours ("what is #3 asking?") is never relayed as an answer. `decision: close` ends a waiting job you're done with, without another worker run.
  - A cancel is yours: `job_answer` refuses one unless your last message asks for it (cancel, stop, drop, forget…).
  - On a subscription, jobdesk warns you itself (a toast, a log line and a notification) when the 5-hour or 7-day window crosses 80%, and again at 95%.
  - `job_status` with `job: N` returns one job in full: what its worker wrote before the gate (the whole plan, its findings), the options, and an onboarding's draft. It also shows the subscription's 5-hour and 7-day windows.
  - The leader is told (in its system prompt) to ask you with `AskUserQuestion`: options, the recommended one first, and room for your own answer.
- **Workers:**
  - Each job runs as a background `jobdesk:worker` subagent.
  - It reports progress with `job_progress`.
  - It stops at each gate with a `<job-input type="…">` block.
  - After you answer, the mod forks the same worker, so it keeps its context. If the fork can't start, it starts a fresh worker with a summary of the earlier runs.
- **Enforced in hooks, not prompts:**
  - Read-only phases can't Edit or Write.
  - Workers can't `git push`, `gh pr` or `gh api`.
  - Cancelled jobs are refused any further tool calls.
- **Commands:** `/foreman-jobs` opens the pane. `/foreman-show N` shows one job in full, straight to you, with no leader turn. `/foreman-job <kind> <task>` starts a job without asking the leader. `/foreman-retro` runs a retro, and `/foreman-retro queue` lists the queue.

### Copilot CLI jobs

The leader can also hand a job to GitHub Copilot CLI: `job_start` with `runner: "copilot"` (and optionally `model`), or `/foreman-job copilot <kind> <task>` (`/foreman-job copilot:auto …` picks the model, here Copilot's own choice). The dashboard tracks it like any other job, marked `⌁ COPILOT · <model>` with a `═` lane.

- jobdesk starts Copilot as a child process (`hooks/copilot.ts` builds the command line). The worker prints `JOB-PHASE: <phase> · <note>` lines, which drive the live status, and ends with the same `<job-input>` / `<job-done>` blocks as a Claude worker.
- **One session per job.** jobdesk names the job's Copilot session at its first run (`--session-id`). After you answer a gate, the same id resumes it, so Copilot keeps its whole conversation.
- Cancelling kills the process.
- **Toolbox and credentials through a bridge.** Each Copilot run gets the jobdesk toolbox as an MCP server, `bin/jobdesk-bridge`, passed with `--additional-mcp-config`.
  - The bridge holds no tools and no credentials. It hands each call back to jobdesk over a Unix socket in `local/run` (folder 0700, socket 0600). jobdesk runs the tool exactly as it would for a Claude worker: read tools only, the credential policy, values cut out of the answer.
  - Copilot's environment has every stored credential's name and `JOBDESK_VAULT_PASSPHRASE` blanked, so a value exported in your shell doesn't reach it. `COPILOT_GITHUB_TOKEN`, `GH_TOKEN` and `GITHUB_TOKEN` are left alone, since Copilot logs in with them.
  - Copilot's output is redacted too: every value jobdesk has handed out this session is cut from its progress notes, gates and results.
- **Copilot's own limits.** Copilot's tool calls don't pass through Claude Code, so jobdesk sets Copilot's own flags for each run:
  - `--deny-tool=write` in read-only phases;
  - `--deny-tool=shell(git push:*)`, and the same for `gh pr`, `gh issue`, `gh api` and `gh release`, so every subcommand and option is covered;
  - denials for the commands that read the credential store;
  - `--disable-builtin-mcps`, because Copilot's built-in GitHub MCP server could comment on PRs; GitHub goes through the toolbox instead;
  - `--no-ask-user`, because a worker asks through its gates, not Copilot's prompt;
  - `--secret-env-vars`, naming every stored credential, so Copilot also strips them from its shell and MCP environments and redacts them from its output.

  These are Copilot's rules, not jobdesk's guard. A Copilot worker that reads the vault's key file with a plain `cat` isn't stopped, so use a passphrase or an OS keychain if that matters.
- **Checked against Copilot CLI 1.0.61:** the flags against `copilot --help` and `copilot help permissions`, and a real job. In that job Copilot printed `JOB-PHASE` lines, called a toolbox tool through the bridge, stopped at the plan gate with options, resumed its session after the approval and stopped at the review gate. `/foreman-doctor` checks the flags against the Copilot installed on your machine.
- **Copilot's shell is `/bin/bash`.** Copilot CLI 1.0.61 starts every shell command there, whatever `PATH` or `$SHELL` say. Where it is missing (NixOS without envfs, some containers), each command fails with `Failed to start bash process`, and the model may still write the output it expected. jobdesk fails such a run and says no command ran, instead of passing on its plan or result, and `/foreman-doctor` reports the missing path. On NixOS, `services.envfs.enable = true;` or a `/bin/bash` link fixes it.
- **Cost.** Copilot prints its stats on stderr (`AI Credits 0.12 (4s)`), and jobdesk adds them to the ledger; see [Spend limits](#spend-limits-claude-and-copilot).
- **Models by difficulty, as Claude jobs:** a Copilot job runs on the same Claude model a Claude job of its difficulty would: `simple` on `claude-haiku-5.5`, `normal` on `claude-sonnet-5.5`, `hard` on `claude-opus-5.5`. The leader sets the difficulty, so Copilot is scheduled the way Claude is. A model the plan doesn't offer fails the job at once, at no cost.
- Settings: `copilotCommand` (default `copilot`; e.g. `gh copilot --`) and `copilotModel` (empty by default, which schedules by difficulty; a name there, `auto` included, puts every Copilot job on that one model).
- **Your setup, in `local/config.json`:**
  ```json
  "copilot": {
    "enabled": true,
    "models": { "simple": "claude-haiku-5.5", "normal": "claude-sonnet-5.5", "hard": "claude-opus-5.5" }
  }
  ```
  - `models` changes the model a difficulty runs on; the defaults are the ones above. A difficulty left out keeps its default. Use the model names your Copilot plan lists. `./setup.sh` asks for them when Copilot is installed, offering the defaults (`--reconfigure` asks again, offering the current ones), and `/foreman-doctor` shows what is set.
  - `"enabled": false` turns Copilot off where it can't be used properly (a free plan, a test machine). No job goes to it, not even one asked of it by name; jobs that would have moved to Copilot at Claude's limit wait for you instead; the leader is told every job runs on Claude; doctor skips its checks.
  - Copilot is a worker like a Claude one: it gets the job's brief, reports at the same gates, and you approve. A Copilot limit in dollars goes under `budgets.copilot` (for example `"monthly": 400`).
- `tools/fake-copilot` is a stand-in that prints the protocol without doing any work, for trying the flow without Copilot installed. Point `copilotCommand` at it. With `FAKE_COPILOT_TOOL=tb_<name>` (and `FAKE_COPILOT_ARGS` as JSON) it also calls that toolbox tool through the bridge, as Copilot would.

### Toolbox: core, project and personal tools

Tools the leader and workers call instead of working out the same commands again. Each is registered as `mcp__jobdesk__tb_<name>`. There are two types:

- **shell:** a bash snippet, with parameters passed as `$1`, `$2`, …
- **http:** a request (method, URL, auth, body, plus a `jq` filter to trim the answer). jobdesk builds the curl command, so service APIs need no hand-written curl.

Tools come in three layers. A later layer replaces an earlier one's tool of the same name.

| Layer | Where | What it's for |
|---|---|---|
| core | `mods/jobdesk/toolbox/*.json`, one file per system, shipped with the mod | The team's setup |
| project | `projects/<name>/tools.json` in the leader's folder | A project's own tools, offered as `tb_<name>_<tool>` and run in that project |
| personal | `local/tools.json` or `local/tools/*.json` in the leader's folder | Your own tools, for every project |

The core toolbox starts with these categories:

| Category | File | Tools |
|---|---|---|
| code | `github.json` | `gh_pr_view`, `gh_pr_diff`, `gh_pr_checks`, `gh_pr_review_comments`, `gh_issue_view`, `gh_pr_comment` |
| tracker | `jira.json` | `jira_issue`, `jira_search`, `jira_comment` (http) |
| tests | `tests.json` | `test_run` (`TEST_CMD`), `test_failures` (JUnit XML), `test_report_run` (a test reporting service, http) |
| data | `services.json` | `service_get`, `service_search` (an internal service API, http) |
| search | `search.json` | `code_search` (ripgrep), `docs_search` (Confluence, http) |

To add a core tool, add it to a file there, or add a new file for a new system. `mods/jobdesk/toolbox/README.md` documents the format.

- **Personal config** goes in `local/config.json`:
  - `env` holds settings the tools read, for example `JIRA_URL`, `TEST_CMD` or `SERVICE_API_URL`.
  - `disable` switches off core or project tools you don't use.
  - Keep secrets such as `JIRA_TOKEN` in your environment, not in files. A tool stops with a clear message when a variable it needs is missing.
- **Parameters are never run.** A value like `$(…)` or `${HOME}` reaches the tool or service as typed.
- **Access:** `read` tools only look. `write` tools act outside the machine (a PR comment, a Jira comment):
  - Workers can't call them. They offer the action as an option at their next gate instead.
  - The leader asks you before using one.
- **Workers** find the read tools listed in their first prompt.
- `/foreman-tools` lists every tool by layer, with its type, category, what it replaces, the variables it needs and how often it was called. `/foreman-tools reload` re-reads the files.
- **Repeated operations become tools.**
  - jobdesk records the shape of each shell command a worker runs. Inputs are reduced to placeholders: `gh run view 4411 --log-failed` counts as `gh run view N --log-failed`. It also records the toolbox tools the worker called.
  - The retro gets the operations that repeat across queued jobs, plus the current toolbox. It can propose a shell or http **tool**, with its command shown in full on the proposal.
  - An accepted tool goes into the project file or your personal file, as proposed, and is available right away.

### Credential store

Secrets for toolbox tools, such as `JIRA_TOKEN` or `SERVICE_API_TOKEN`, stay encrypted outside the repo, and no model ever sees one.

- **Adding one.** Run this in a terminal of your own; the input is hidden:
  `python3 mods/jobdesk/bin/jobdesk-cred set JIRA_TOKEN`
  `/foreman-cred import JIRA_TOKEN` takes the value from an environment variable instead. In both cases the value goes straight into the store and never through the chat or a pane.
- **Where it's kept.** The first backend that works, unless `JOBDESK_CRED_BACKEND` names one:
  - **macOS Keychain** (`security`);
  - **Linux Secret Service**, i.e. GNOME Keyring or KWallet (`secret-tool`);
  - an **encrypted vault**, `local/vault.json`, with mode 0600. It uses only the Python standard library: an HMAC-SHA256 keystream with encrypt-then-MAC, so a changed entry fails to decrypt.
    - The vault's key comes from `JOBDESK_VAULT_PASSPHRASE` (PBKDF2, 600k rounds) or from a random key file next to it.
    - With the key file, the vault protects against the file being copied, committed or read on its own. It can't protect against someone who can read your home folder. Use a passphrase or an OS keychain for that.
- **Who gets what.** When a toolbox tool runs, jobdesk reads the credentials the tool `needs` from the store. It puts them in that tool's process environment only, never on a command line.
  - **Default access.** A core tool that declares a credential in `needs` may use it. A project, personal or retro-proposed tool may use it only after `/foreman-cred allow JIRA_TOKEN my_tool`; globs such as `jira_*` work too.
  - **Hosts.** `/foreman-cred hosts JIRA_TOKEN acme.atlassian.net` limits a credential to one host: an http tool gets it only for that host.
  - Every use is logged in the pane (`⚿ JIRA_TOKEN → jira_issue`). Use counts show in `/foreman-cred`.
- **Agents never see a value.** The leader and workers get names and policy only, from `cred_status`.
  - jobdesk cuts every value it has fetched out of all tool results, replacing it with `[credential JIRA_TOKEN]`. That covers toolbox output, Bash output and the rest.
  - No agent, the leader included, can read the vault, its key, the index or the policy, or run `jobdesk-cred get`. The guard refuses it, and refuses the store's folder itself or a wildcard in it (`cat local/*`, a Grep or Glob over the folder). If the guard itself fails, it refuses the call rather than letting it through.
  - Workers are told to ask for a missing credential at their next gate, not to look for one. The leader is told never to ask you to paste a secret into the chat.
- **Commands:**
  - `/foreman-cred` shows the store: names, which tools may use each, uses, and which credentials tools need that are missing.
  - `/foreman-cred allow|revoke NAME TOOL` and `/foreman-cred hosts NAME HOST…` change the policy, kept in `local/credentials.json`.
  - `/foreman-cred import NAME` and `/foreman-cred forget NAME` add or remove a credential.
- **Not covered:**
  - A Copilot worker gets credentials only through toolbox tools, by way of the bridge (see [Copilot CLI jobs](#copilot-cli-jobs)). Its own shell commands run outside Claude Code's hooks: the store is kept from it by Copilot's deny flags and a blanked environment, not by jobdesk's guard.
  - The Secret Service backend was run for real on GNOME Keyring. A throwaway credential was stored, listed, read back exactly (quotes, a backslash and `$` included), seen under `service=jobdesk`, and deleted. The macOS Keychain backend is tested only against a stand-in for `security`, which checks jobdesk's side: the arguments, the secret on stdin, and quoting. It refuses values with a line break, because `security -i` reads one command per line. The vault backend is tested for real.
  - The automatic choice uses the Secret Service only when a provider answers on the session bus. With `secret-tool` installed and no keyring running, it uses the vault.

### A stateless leader

The leader holds no job state of its own; jobdesk does.

- **Status at any time, kept short.** `job_status` returns what the leader can act on, and the leader is told to call it instead of relying on memory. It lists:
  - the open jobs, with their phases, what each waits for and its options;
  - jobs that ended since its last call;
  - the retro queue;
  - one line of spend against the limits.
  Ended jobs it has already seen are counted, not listed again. `full: true` adds every earlier job, the job kinds and the toolbox.
- **A small leader model, set by each developer.** The leader dispatches and relays; the work happens in workers. So jobdesk sets the model and effort of the leader's own requests; a worker's model follows its job's difficulty (below). Each developer sets these in `local/config.json`, over the plugin's options:
  ```json
  "leader": { "model": "claude-haiku-5-5", "effort": "medium", "compactAt": 90000, "idleMinutes": 5, "delegateOnly": true }
  ```
  - **`model`:** defaults to Haiku 5.5, which is much cheaper per token. `""` uses the session's model.
  - **`effort`:** `low`, `medium`, `high`, `xhigh` or `max`. Left out, the model's default applies.
  - **`compactAt`:** 90k tokens by default, under the 100k-token prompt past which Haiku 5.5 charges five times its rate. Right after a turn that leaves the context at `compactAt` or more, jobdesk compacts the leader; `0` turns that off. A request that still goes past 1.25 × `compactAt`, for example after one huge tool result, goes to the session's own model for that request, and the pane shows that in amber.
  - **`idleMinutes`:** idle compaction, described below, with `idleMinTokens`.
  - **`delegateOnly`:** on by default. The leader only delegates: its own `Bash`, `Read`, `Edit`, `Write`, `Grep` and `Glob` calls are refused, so even a quick check becomes a job. `false` gives it those tools back.
  - The pane shows the leader's model, effort and context: `haiku-5-5 · medium effort · 42k/140k ctx`. `/foreman-doctor` shows the settings in force.
- **Jobs outlive the session.** jobdesk saves the jobs per project.
  - A restart brings them back.
  - A job that was running when the session ended returns as a question: **Resume** (a fresh worker continues from its phase, with a summary of the earlier runs) or cancel.
- **Idle compaction.** After 5 minutes idle, once the context holds at least 40k tokens, jobdesk compacts the leader's conversation.
  - The summary keeps your goals and open decisions and drops job details, which jobdesk already holds.
  - It runs once per idle stretch and never while a turn runs.
  - The pane shows `leader idle 3m` and then `compacted 14:05 · 120k → 18k`.
  - The settings are `leader.idleMinutes` (0 turns it off) and `leader.idleMinTokens` in your config, or the `idleCompactMinutes` and `idleCompactMinTokens` options.

### The job queue: plans in one call

The leader plans once and jobdesk runs the plan, so no leader turn is spent per job or on waiting.

- **One call for a plan.** `jobs_start` takes several jobs. `afterItems` orders them by position in the list, and `after` waits for jobs that already exist; `job_start` takes `after` too.
- **Queued jobs start by themselves.** A job waits as `queued` until the jobs it depends on are done and its runner has a free slot. The runner is chosen by the spend limits when the job starts, not when it was queued.
- **Slots.** `"parallel": { "claude": 3, "copilot": 2 }` in `local/config.json`; those are the defaults. A job waiting on you at a gate holds no slot.
- **Broken dependencies.** A job whose dependency failed or was cancelled is cancelled too, with the reason (`not started: #2 cancelled`).
- **Where you see it.** The pane and status line show the queued count. Each queued job says what it waits for: `waits for #1`, `waits for a free claude slot (3 running)`, or `waits: no runner has budget left`.

### Routines: daily checks

A routine is a check jobdesk runs by itself each day on a project: the tests, the nightly, a service's health. It lives in the project's `projects/<name>/workflows.json`, next to its playbooks:

```json
"routines": [{
  "name": "nightly-check", "at": "08:30",
  "task": "Run the nightly (bash ci/nightly.sh) and report whether it is green.",
  "playbook": "nightly-check", "difficulty": "simple",
  "debug": { "playbook": "nightly-triage" }
}]
```

- At `at` (local time), or as soon as the leader starts if that time has passed, jobdesk starts an `execution` job with the task, offering the playbook. It runs once a day, and no leader turn is spent starting it.
- The worker reports `STATUS: green` or `STATUS: red` with the evidence.
  - **Green:** a line in the session log and a toast; the leader isn't woken.
  - **Red, no status, or a check that couldn't run:** you get a notification, the leader is told, and a debug job starts. It's an investigation, read-only, with the check's report and the `debug` playbook. Its findings wait for you at the usual gate. `"debug": false` only reports.
- The check's playbook counts like any other: once proven, the check runs a tier down, and a proven debug playbook skips its plan approval.
- `/foreman-routines` lists them and how each last went; `/foreman-routines run <name>` runs one now. `job_status` shows them to the leader.

### Spend limits: Claude and Copilot

Each developer sets their own limits, and the leader delegates by them: when one runner nears a limit, jobs go to the other.

Claude and Copilot are two pools of the same workers. A job on either runs on the model for its difficulty (Haiku, Sonnet or Opus 5.5) with the same brief, gates and review. Each pool has its own slots (`parallel`, by default 3 Claude and 2 Copilot). When the runner a job was routed to has no free slot, jobdesk starts it on the other one instead, if the other has a free slot and room under its limit. A job whose runner was named or forced waits for that runner. A runner with no limit set, or turned off, never takes another's jobs.

```jsonc
// local/config.json in the leader's folder (yours, ignored by git)
{
  "budgets": {
    "claude":  { "daily": 25, "monthly": 400 },
    "copilot": { "monthly": 300, "creditUsd": 0.01 },   // Copilot counts AI credits: 30,000 AIC = $300
    "switchAt": 0.7          // share of a limit at which jobs move to the other runner; per runner too
  }
}
```

- **Routing.** `job_start` takes `runner: "auto"` by default.
  - A runner under its `switchAt` share takes the job. Claude is preferred; `"prefer": "copilot"` turns that round.
  - A runner past its share hands jobs to the other while that one has room. With the example above, at $17.50 of $25 today Claude's jobs go to Copilot.
  - When both are past their shares, the one with more room left takes the job. When both are at a limit, nothing starts and the leader asks you.
  - A runner with no limits set isn't used as a fallback: a developer without Copilot leaves `copilot` out.
  - A runner you name yourself runs there whatever the limits: `/foreman-job claude <kind> <task>`, or the leader's `force: true` when you ask for it.
- **Tracking.**
  - **Ledger:** spend is kept per day and per runner in jobdesk's store, shared by every session and project. Months sum their days.
  - **Claude:** every few seconds, jobdesk adds what the session's Claude Code cost estimate grew by. That covers the leader and its Claude workers.
  - **Copilot:** Copilot counts usage in AI credits (AIC), and jobdesk converts them to dollars at `creditUsd`, $0.01 by default, so 40,000 AIC is $400. Limits are in dollars.
    - Each run adds the credits named in the usage summary Copilot prints.
    - If the summary counts premium requests instead, they're priced at `premiumRequestUsd`, $0.04 by default.
    - A run with no summary counts as one request, or as `perRunUsd`.
    - Copilot's figures are shown in both units: `copilot $85 of $400 this month (8,500 of 40,000 AIC)`.
  - **Per job:** each job also records what its runs cost, and retros see it.
- **These figures are estimates, not the bill.**
  - Claude Code prices its requests locally.
  - Claude usage outside jobdesk sessions isn't counted.
  - The wording of Copilot's usage summary wasn't checked against a real Copilot CLI.
  - `/foreman-budget spent claude today 12.40` sets a figure from the real dashboard. For Copilot, give the dashboard's credits: `/foreman-budget spent copilot month 8500 aic`. `/foreman-budget` shows where each runner stands; `/foreman-budget reload` re-reads the config.
- **Where you see it.**
  - **Status line:** both runners against their limits, `claude $18.20/25 day $140/400 mo ⚠ · copilot $85.00/300 mo`. ⚠ means past `switchAt`, ✖ means at the limit.
  - **Pane:** the same, with which runner the next job goes to.
  - **`job_status`:** both runners in full, AI credits included.
  - The leader is told to keep its own turns short when Claude is near its limit.
  - The config is re-read every minute, so a changed limit needs no restart.

### Job kinds

| Kind | Phases (⏸ = waits for you) |
|---|---|
| implementation | Plan ⏸ → Implement → Verify → Review ⏸ → Complete |
| investigation | Plan ⏸ → Reproduce → Analyse → Findings ⏸ → Conclusion (all read-only) |
| review-followup | Intake ⏸ → Fix → Verify → Reply ⏸ → Done |
| execution | Run → Report (read-only, no gate): a check, a run of the tests or a build, a lookup |
| operation | Prepare ⏸ → Run, in your own checkout with no worktree: merge a job's branch, tag, delete merged branches and worktrees, clean build output, bump a version. Prepare lists the exact commands and what each deletes, and you confirm them |

The built-in kinds are data (`KINDS` in `mods/jobdesk/hooks/register.tsx`). A retro can change them or add new ones: for one project in `projects/<name>/workflows.json`, for the leader in `local/workflows.json`.

- **A model by difficulty.** The leader gives each job a difficulty, and a Claude worker runs on its model: `simple` on Haiku (a check, a lookup, a clear small fix), `normal` on Sonnet (the default), `hard` on Opus (unclear causes, design choices, wide changes). Per million tokens, input/output: Haiku 5.5 $0.10/$0.50, Sonnet 5.5 $2/$10, Opus 5.5 $4/$20. Copilot jobs pick their own model (`auto`).
- **A model per phase.** A phase can name the model Claude workers run it on: `{ "name": "Reproduce", "model": "haiku" }`.
  - Use a cheap model where the work is simple, and a strong one where gates get sent back. A retro can propose this from each job's cost and how many rounds each gate took.
  - jobdesk sets the model on each request, from the phase the worker last reported.
  - While Claude is past its spend `switchAt` share, workers run one tier down (opus → sonnet → haiku); `"downgrade": false` under `budgets` turns that off.
- **Read-only means read-only.** In read-only phases a worker can't Edit or Write, and the guard refuses shell commands that change git state or delete or move files in your checkout (`git merge`, `git branch -D`, `rm -rf out`). It also refuses a git change that names no place, since that runs wherever the worker is. Copies, redirects and builds are fine, and so is anything in a scratch copy elsewhere. A change you want made in your checkout is an `operation` job.
- **A job ends when its last phase reports.** A run through a job's last phases with no gate after them (an execution, an investigation's Conclusion) is done even when the worker forgets `<job-done>`: what it said is the result. An unmarked run that stops before a gate still asks you.
- **A worktree per job that changes code.** Jobs whose phases aren't all read-only run in a git worktree and branch of their own, `jobdesk/job-<n>-<stamp>`, under `local/worktrees`. Parallel jobs never touch each other's files, or yours.
  - The review gate and the result show what the job changed on its branch: commits, files and untracked files.
  - Merging is your call; the leader is told to name the branch and never merge it.
  - `/foreman-jobs clean` removes the worktrees of ended jobs and keeps their branches. A worktree with uncommitted work is kept.
  - `"worktrees": false` in your config runs jobs in the repo itself.

### Fewer tokens

- **Haiku leader, short status.** See [A stateless leader](#a-stateless-leader).
- **Prompt cache.** A worker's first prompt starts with what every job of its kind shares (the toolbox list, lessons from retros) and ends with the job's own text, so the cached prefix is reused across jobs.
- **Fork or start fresh.** After a gate, a worker continues as a fork, which keeps its conversation. A worker holding more than `forkMaxTokens` (80k by default) is replaced by a fresh one with a short handoff, which costs less than re-sending its whole context.
- **Toolbox cache.** A read tool called again with the same arguments within `toolCacheSeconds` (300 by default) answers from the earlier call, so three jobs reading one PR call `gh` once.
  - Test tools and tools with `"cache": false` always run.
  - A credential policy change never answers from before the change.
  - The pane counts the calls answered from the cache.

### Retro queue

Every job that finishes (done, failed or cancelled) joins a retro queue. jobdesk writes the record itself from what it tracked, so workers report nothing extra:

- the time workers ran and the time the job waited on you;
- how many rounds each gate took;
- every answer you gave: the option you picked, and your own words;
- tool calls the guard blocked, the workers' notes, and fallbacks from a fork to a fresh worker.
- what the workers learned about the project: a worker that finds a fact the next one would need (where something lives, a command that works, a pitfall) adds up to three lines in a `<knowledge-note>`. They are facts, not instructions, and the retro may propose them for the project's `knowledge.md`, under a Learned heading, where you accept or drop them. Learned holds at most 15 facts: past that the oldest make room, and the log says which. When a long knowledge file is cut for a worker's prompt, the rest of the file is cut first and Learned is always kept whole.
- what became of the job's branch: merged and how soon, the CI result on its PR, and whether a later commit reverted it. jobdesk reads git and gh for each finished code job at start and hourly, for 30 days after it ended, and never changes anything to find out. A merge with no revert is the best evidence of what works.

The queue is kept per project in the mod's store, so it builds up across sessions. The pane shows `↻ retro N queued` with a **Run retro** button.

When you want a retro, press that button, type `/foreman-retro`, or ask the leader (`retro_run`). It runs as a job of its own: **Gather → Analyse → Proposals ⏸ → Apply**.

A retro can also start on its own if you set `"retro": { "after": 8, "atDigest": 3 }` in your config:
- one starts once a project has 8 finished jobs that no retro has covered yet;
- at digest time, one starts for any project with 3 or more, so its proposals are waiting for you in the morning;
- it stops at the Proposals gate like any other retro, so nothing applies until you accept;
- if you cancel it, the same jobs don't start another one;
- each one is a model run, so leave the setting out if you only want retros when you ask.

`/foreman-init` writes these values for you.

- A read-only `jobdesk:retro` agent looks for patterns across the queued jobs. Examples: a gate you keep sending back, changes you keep asking for, blocked tools, or cancelled jobs.
- It proposes at most 6 changes, each with the jobs that show the pattern:
  - **workflow**: a kind's new phase list, or a new kind;
  - **worker guidance**: a rule for all workers or for one kind;
  - **leader guidance**: a rule for how the leader splits, words or routes jobs;
  - **tool**: a new toolbox tool for an operation the workers repeat (see below);
  - **knowledge**: a fact for a project's `knowledge.md`, or a stale one to drop (project retros only);
  - **playbook**: a recipe for a procedure that settled across jobs but still needs judgement: its steps, the commands, and what to check after each. It is saved in `workflows.json`, at most 8 per project. When the steps are purely mechanical, the retro proposes a tool instead.

### Playbooks

- The leader can pass `playbook` to `job_start` when a job fits one. The tool's description lists each playbook with when it fits and how its jobs went.
- The worker gets the steps as a recipe it may follow, adapt or skip, as long as it says why.
- Counting:
  - a playbook job that finishes without a send-back counts as worked, as does one whose branch is merged and not reverted;
  - a failed, cancelled or sent-back job counts as failed, as does one whose branch is reverted;
  - an unmerged branch counts as neither.
- After 3 successes in a row a playbook is proven. Its jobs then:
  - skip the plan approval and run from Plan straight on to their review (Findings, Review), which still waits for you. An `operation` still stops at Prepare for you to confirm its commands: that's a check on your checkout, not a plan review;
  - run on Claude one model tier down (Opus to Sonnet to Haiku). This applies to Claude workers only, not Copilot.
- A playbook job that fails ends the streak, and the next job asks for its plan again.
- If such a job is sent back, the rework runs at the job's own tier again.
- A failure ends the streak, and the next retro sees the playbook's record so it can fix or drop it. A playbook that a retro changes starts its record over.
- At the Proposals gate you accept or reject each proposal. The recommended ones start accepted. You can also type a comment to have the agent rework them.
- **Apply** is done by the mod, not by the agent. It writes the accepted changes into the leader's folder: the project's `projects/<name>/workflows.json` (and `tools.json`), and lessons for the leader to `local/workflows.json`. They're yours to read and edit; none of it is committed.
  - Workflow changes apply to new jobs.
  - Worker rules go into each worker's prompt.
  - Leader rules go into the leader's system prompt, and into the `job_start` description, in case another plugin keeps jobdesk out of the system prompt.
  - Tools go to the project's or your personal `tools.json`.
  - The file also keeps a history of each retro: what was applied and why.
- The reviewed jobs then leave the queue.

**Auto-gates.** jobdesk records whether you approved a gate with the worker's recommended option, unchanged.
- **What the retro sees.** It gets those counts per job kind and gate. For a gate you approved as recommended every time, at least 3 times, it may propose an auto-gate.
- **What changes once you accept.** jobdesk approves that gate by itself with the recommended option, notes it in the log (`⏩ auto-gate`), and keeps the job moving with no wait for you or the leader. Questions are never auto-answered.
- **Seeing and removing them.** `/foreman-gates` lists the rules; `/foreman-gates off N` makes that gate ask you again. The rules live with the project, in `projects/<name>/workflows.json` in the leader's folder.

### Run it

`./setup.sh` once, then `./foreman` (see [Quick start](#quick-start)).

Then:
1. **Set up:** `./setup.sh` writes `local/config.json`; inside a session, `/foreman-init` writes a starting one if there is none.
2. **Check:** `/foreman-doctor` checks your setup, one line each:
   - git, `gh` (installed and logged in), `jq`, `curl`, `rg` and `python3`;
   - Copilot CLI, with every flag jobdesk passes checked against your `copilot --help`;
   - the credential store, and the credentials your tools still need;
   - your limits, slots, leader model and auto-gates.
3. **Use it:** ask "Delegate an investigation job: find out what this repo is for." Answer the gates in the Jobs pane, or just tell the leader ("approve job 1").

`/foreman-digest` shows the day so far. With `"digest": "18:00"` in your config, it's sent once a day as a notification: jobs done and stopped, gates waiting for you, branches to merge, and spend.

### Check it

```sh
claude plugin validate mods/jobdesk
claude plugin test mods/jobdesk                       # the mod: flows, gates, queue, limits, credentials
python3 -m unittest discover -s mods/jobdesk/tests    # jobdesk-cred and jobdesk-bridge
python3 -m unittest discover -s tests                 # ./setup.sh
```

The Python tests use only the standard library. They run the credential helper against a throwaway HOME with the vault backend, and the bridge as Copilot would start it.

### Screenshots (a real CLI session)

These were captured with `tools/cli_screenshot.py`, which runs `claude` in a pseudo-terminal. The font used there lacks the ⏸ glyph, so it shows as a box. A real terminal draws it correctly.

1. [Plan gate waiting for approval](docs/screenshots/1-plan-gate.png)
   - [Gates with options, one recommended (★), and your own answer](docs/screenshots/11-gate-options.png)
   - [Retro proposals from two real jobs](docs/screenshots/12-retro-proposals.png)
   - [The leader applies them; workflows.json is written](docs/screenshots/13-retro-applied.png)
2. [After approval: findings waiting for review](docs/screenshots/2-review-gate.png)
3. [Job done](docs/screenshots/3-done.png)

## reviewdesk mod

`mods/reviewdesk` runs a code review with an agent, with comments on individual lines.

- `/foreman-review [base]` loads `git diff <base>` (default `HEAD`) into a **Review** pane and starts a read-only `reviewdesk:reviewer` agent. Its findings (`bug` / `warning` / `nit`) appear in boxes under the lines they refer to. The leader can start the same review with the `review_start` tool ("review my changes").
- `/foreman-review open` gives the pane the keyboard:
  - `j` / `k` move to the next or previous line.
  - `n` jumps to the next open comment.
  - `a` / `d` accept or dismiss the finding on the selected line.
  - `s` sends the review.
  - The field at the bottom adds your comment to the selected line.
  - Esc returns to the prompt.
- `/foreman-comment src/cli.ts:16 <text>` comments on any line from the prompt. If you select code in the transcript with the mouse, `/foreman-comment <text>` puts the comment on that line. In the desktop app you can right-click code and choose **Comment for review**.
- `/foreman-review send` (or **Send review**) collects the findings you accepted and all your comments. With jobdesk loaded it starts a `review-followup` job, which shows the comments and waits for your approval before fixing anything. Without jobdesk it sends them to the leader.

```sh
claude --plugin-dir mods/reviewdesk --plugin-dir mods/jobdesk
```

To reproduce the demo, apply `examples/demo-repo-change/cli.ts` in a small repo and run `/foreman-review`.

Screenshots:
4. [Agent findings on their lines](docs/screenshots/4-review-findings.png)
5. [Your own comment next to a finding](docs/screenshots/5-review-your-comment.png)
6. [Review sent as a fix job](docs/screenshots/6-review-sent.png)

## License

MIT, see [LICENSE](LICENSE).
