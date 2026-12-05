# Simulation log

A record of running the leader on a simulated project, as a developer would day to day: what worked,
what didn't, and what was fixed. Each fix lands on the simulation branch and goes into one PR.

**The project:** a small build system for Linux driver modules. Two toy drivers are built against a
matrix of six kernel versions, with a nightly job that runs the unit tests and the matrix and writes
a report. It is a plain git repository with no remote, so nothing in it reaches GitHub.

**Budget:** Claude on a subscription with unknown daily and 5-hour limits. Copilot on a free plan,
capped at 2,000 AIC a month (`"copilot": { "monthly": 20, "creditUsd": 0.01 }`). Only small jobs.

## Day 1

### Setup

| Check | Result |
|---|---|
| Test suites (`claude plugin test`, the Python tests for the helpers and for setup) | ✓ all pass before any change |
| `./leader` from the repo, the project registered in `projects/driverbuild/project.json` | ✓ the leader starts jobs on it |
| A Copilot cap in AIC, shown by `/budget` (`9 of 2,000 AIC`) | ✓ |
| A dev session's copy of the mods under `~/.claude/dev-mods` | ✗ it was an older build than the repo, so its tools tested old code. Fixed by working only through `./leader`, which loads the repo's mods. |

### Smoke test: one read-only investigation on Copilot

The job: run the unit tests and the build matrix and report the result. Read only.

| Step | Result |
|---|---|
| A model Copilot doesn't offer (`claude-haiku-4.5`) | ✓ the job failed at once, and the leader asked which model to retry on, with options |
| A retry on `auto` | ✓ started, with the plan gate and the findings gate in order |
| Gates and options in the leader, `job_answer` | ✓ |
| The Copilot worker running commands | ✗ every shell call failed: see finding 1 |
| The job's result | ✗ the job reached its gates and then "done" with results that no command produced: see finding 2 |

### Smoke test 2, after the owner enabled envfs

| Step | Result |
|---|---|
| `/jobdesk doctor` | ✓ `/bin/bash: Copilot workers can run commands`, every Copilot flag in its help |
| The job on Copilot (`auto`) | ✓ ran both commands for real; the findings quote the matrix's `SKIP` lines |
| Copilot's toolbox bridge | ✓ connected in 75 ms (Copilot logs this at ERROR level, which is only its wording) |
| The leader at the findings gate, told to ask | ✓ it asked "Which option do you want?" instead of choosing |
| The leader's own account of the job | ✗ once it said job #3 was still running, with a stale "starting copilot…" note, while the status line had it waiting at its findings gate: see finding 6 |

## Findings

1. **Copilot CLI's shell is hardcoded to `/bin/bash`.** *Environment, now detected.*
   - Copilot CLI 1.0.61 starts its shell as `/bin/bash`, whatever `PATH` or `$SHELL` say. NixOS has
     no `/bin/bash`, so each command fails with `Failed to start bash process`.
   - Ruled out on the way: the PTY module loads and forks bash when called directly, and `bash`,
     `bubblewrap` and `/dev/ptmx` all work.
   - *Fixed:* `/jobdesk doctor` reports a missing `/bin/bash` when Copilot is installed, with the NixOS
     remedy (`services.envfs.enable = true;` or a `/bin/bash` link).
   - *After the owner enabled envfs:* Copilot's shell runs (`echo` for real, 0.14 AIC). But `stat
     /bin/bash` still fails from some processes: envfs answers a lookup only when the calling process
     has bash on its `PATH`. So doctor starts `/bin/bash -c true` instead of checking that the file
     exists, the same thing Copilot does.
2. **A Copilot run whose shell never started was taken at its word.** *Bug, fixed.*
   - With no shell, the model still wrote the output it expected (asked to `echo hello-sim`, it
     answered `hello-sim`), and jobdesk turned its plan and result into gates and "done".
   - *Fixed:* jobdesk counts the run's `Failed to start bash process` lines. Such a run fails, its
     `<job-input>` and `<job-done>` markers are made inert, and the owner and the leader are told,
     last in the report so the 200 characters kept on the job include it, that nothing was run.
   - *Tests:* the helper, built from Copilot's real output, and a run through the test world that
     claims a plan and exits 0.
3. **The leader chose a gate option the owner didn't name.** *Fixed in the guidance; to check in a run.*
   - The owner said "J2 goes". The leader answered with option 2 ("Approve after rerun"), not the
     recommended one, and explained why afterwards.
   - `job_answer` says to use only a decision the owner stated. Its choice was sensible, but the owner
     never picked an option.
   - The guidance already said to pass the owner's pick, and a small leader (Haiku) still chose.
   - *Fixed:* the guidance now says it plainly: a plain "go", "yes" or "approve" means the ★ option,
     any other only when the owner names it, and a better idea is said and asked, not answered.
     A test pins the wording.
4. **A run with no usage summary is charged one premium request ($0.04).** *Open, minor.*
   - Job #1 failed before Copilot started work and printed no summary, and the ledger added $0.04
     (4 AIC). A real run printed `AI Credits 0.17`, which is $0.0017 at $0.01 an AIC.
   - The fallback overstates small and failed runs, and it is unclear which unit the free plan's
     2,000 a month counts.
5. **The model a Copilot plan offers isn't checked.** *Open.*
   - `claude-haiku-4.5` was refused by this plan. jobdesk's default, `claude-sonnet-4.5`, is untested
     on it.
   - `/jobdesk doctor` could list the models Copilot accepts, or the leader could fall back to `auto`.

6. **The leader once described a job from memory, not from jobdesk's state.** *Fixed in the guidance; to check in a run.*
   - Asked about job #3, it said the job was running with a stale note, while the status line had it
     at its findings gate. The leader runs on a small model (Haiku) and seems to have skipped
     `job_status`.
   - *Fixed:* the guidance now says what is remembered of a job goes stale within minutes, so the
     leader calls `job_status` in the same turn before it tells the owner what a job is doing. A test
     pins the wording.
7. **Doctor passed a runner at its limit.** *Bug, fixed.*
   - `✓ spend limits: claude $117/30 day … ✖`: a tick next to a runner that takes no jobs, which the
     leader then summed up as "OK overall".
   - *Fixed:* a runner at its limit makes the line `!` and says so (`claude at the limit: no jobs go
     there unless forced`). Tested both ways.
8. **Doctor lists every missing credential on its own line.** *Open, usability.*
   - Ten lines for Jira, Confluence, the service API and test reports, which this project doesn't
     use, bury the lines that matter.
   - A candidate fix: one line per system, or a pointer to `disable` for the core tools not in use.
9. **A project registered by hand is never onboarded.** *As designed, noted.*
   - Doctor says `no knowledge file yet (/project onboard driverbuild)`. Onboarding starts by itself
     only for projects added through setup or `/project add`.

10. **The leader's guidance never reached its system prompt.** *Open, the biggest so far.*
   - The leader, run by Claude through a pseudo-terminal, printed: `jobdesk: its prompt.compose hook
     was skipped. "cc-plugin-sec-default" runs first and sent the event on past it.`
   - `cc-plugin-sec-default@builtin` is a built-in Claude Code plugin. jobdesk's hook is correct (it
     awaits `next(e)` and adds its section), but it never runs, so the leader works without its rules.
     That likely explains findings 3 and 6, and makes their guidance fixes untestable until this is
     solved.
   - Candidate fixes: find out from the engine's docs whether a plugin can run beneath a built-in's
     `prompt.compose`; failing that, give the leader its rules another way, such as a git-ignored
     `CLAUDE.local.md` that jobdesk writes and refreshes, or `--append-system-prompt` in `./leader`.
11. **Cost: the subscription's 7-day window was nearly used up.** *Constraint.*
   - The pane showed the subscription's 5-hour and 7-day windows, the 7-day one nearly full. Claude's
     per-job spend estimate says nothing about these windows, which are what actually limit the
     owner.
   - A candidate improvement: the leader and doctor read the subscription windows and warn near them.

## Simulated project work, done by hand while the Copilot worker was blocked

- The nightly failed: `gpudemo` was built on kernels 5.4 and 5.9, below its minimum of 5.10.
- *Fix in the project:* a kernel below a driver's minimum is reported as `SKIP`, and only a real
  build error fails the nightly. With a test, the matrix exits 0 and the nightly is green.
