# Simulation log

A record of running the leader on a simulated project, as a developer would day to day: what worked,
what didn't, and what was fixed. Each fix lands on the simulation branch and goes into one PR.

**The project:** a small build system for Linux driver modules. Two toy drivers are built against a
matrix of kernel versions, with a nightly job that runs the unit tests and the matrix and writes a
report. It is a plain git repository with no remote, so nothing in it reaches GitHub.

**Budget:** Claude on a subscription whose 5-hour and weekly windows jobdesk cannot see. Copilot on a
small monthly allowance, set in AIC in `local/config.json`. Only small jobs.

## Day 1

### Setup

| Check | Result |
|---|---|
| Test suites (`claude plugin test`, the Python tests for the helpers and for setup) | ✓ all pass before any change |
| `./leader` from the repo, the project registered in `projects/driverbuild/project.json` | ✓ the leader starts jobs on it |
| A Copilot cap in AIC, shown by `/budget` | ✓ |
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

## Day 2

A working day on the project, with the leader driven through a pseudo-terminal as the owner would use
it. Overnight, two teammates' commits broke the nightly: a watchdog timer in `netdemo` calls
`del_timer_sync`, which kernel 6.15 no longer has, and kernel 6.15 joined the matrix. A unit test that
hardcoded the newest kernel broke with it.

| Scenario | Result |
|---|---|
| Morning: "where do things stand?" | ✓ three lines, opened with `[info]`; the `job_status` call is one quiet line |
| `/projects`, `/projects remove` of a stale project | ✓ after finding 12; before it, `/project` never ran |
| "The nightly went red, find out why, change nothing" | ✓ the right cause and fix in 13 s; ✗ it did the work itself and guessed about a file it had not read: finding 19 |
| An implementation job on Claude for the fix | ✓ plan gate, review gate, honest summary; ✗ the worker worked in the owner's checkout: finding 13 |
| "go" at the plan gate | ✓ the ★ option: finding 3 holds in a real run |
| "Where's job 1 at?" mid-run | ✓ `job_status` first, then a check of the repo that found where the changes really were: finding 6 holds |
| `/jobs clean` | ✗ the project's worktree was kept: finding 14; ✓ after the fix |
| A small feature on Copilot (`matrix --only <driver>`, with tests) | ✗ two tries failed on the default model: finding 15; ✓ after the fix: plan to review in about 30 s, in its own worktree, committed on its own branch, the owner's checkout untouched |
| A retro over four jobs | ✓ accurate proposals and an honest note on the failed tries; ✗ its knowledge facts were dropped: finding 16 |
| Claude past its switch point | ✓ the next job went to Copilot by itself, and the job log says why |
| The leader closed with a job at its gate | ✓ after a restart the job still waited, and the leader asked about it |
| Onboarding on Copilot | ✓ an accurate knowledge file of the project, for a few cents |

## Day 3

A fresh start: the leader set up again in its own repo with default settings (no spend limits), the
project registered by setup, and the leader driven through a pseudo-terminal. Overnight three
teammates' commits landed: gpudemo calls `pci_enable_msi()`; kernel 6.12 joins the matrix and the API
table drops `pci_enable_msi` from 6.12; and a build stamp comes with a test that fails about one run in
ten. The leader was also killed during its first job.

| Scenario | Result |
|---|---|
| The leader killed during onboarding | ✓ on restart the job waited with "Resume?", and resuming finished it; the knowledge file was accurate and even named the flaky test |
| "The nightly went red, find out why, change nothing" | ✓ the right cause; ✗ the owner could not see the knowledge file the onboarding gate asked them to review: finding 26 |
| The fix as an implementation job, then "merge it and rerun the nightly" | ✓ clean fix in its own worktree, nightly green; ✗ the merge ran as a read-only execution job: finding 31 |
| The nightly red again with nothing merged (the flaky test) | ✓ found in 4 of 25 reruns, with a second bug (nightly.sh's `tail -n 20` hides the failing test), fixed on Copilot: 0 failures in 40 runs; ✗ the leader changed the owner's pick at the plan gate: finding 37 |
| Housekeeping: delete merged branches and worktrees, wipe `out/` | ✗ read-only held only until the owner said yes, and a warning came after the deletion: findings 41, 42 |
| A retro over eight jobs | ✗ it could not start: finding 44 |
| Cost | The subscription's 5-hour window went from 73% to 89% in about 45 minutes (9 jobs, mostly on Sonnet, and some 40 leader turns on Haiku). Nothing warned: finding 11 still holds |

## Day 4

A release day, with the day 3 fixes in. The 5-hour window had reset (13%).

| Scenario | Result |
|---|---|
| "Is the nightly green?" | ✓ two execution jobs (read the report, then re-run it at the owner's pick), each ended as done with no extra question (finding 28) |
| The pane | ✓ the card names the leader's model, then the session's (finding 33) |
| A release: CHANGELOG and `--version` as two jobs | ✓ `/foreman-show N` showed each plan in full, with no leader turn (finding 26); ✓ the owner's non-★ pick and note reached the workers as given (finding 37); ✗ a stale knowledge fact misled a worker: finding 45 |
| "Merge both and tag v1.0.0" | ✓ one operation job: it listed its commands, the owner confirmed, it merged, tested and tagged, and nothing else changed (finding 31) |
| A retro over 13 jobs | ✓ it started (finding 44); its proposals were sound: drop the stale state, record "no remote, no CI", a merge playbook; ✗ the drops did nothing while it said applied: finding 51 |
| Cost | Day 4's work took the 5-hour window from 13% to 19% |

## Day 5

A knowledge refresh, then a day of parallel work. Overnight a new driver arrived (usbdemo, calling
`del_timer()`, which 6.15 and later lack), and kernel 6.18 joined the matrix.

| Scenario | Result |
|---|---|
| `/foreman-projects refresh driverbuild-sim` | ✓ the new file holds lasting facts only; today's break went to the review instead (finding 36); the retro's "no remote" fact was kept; day 3's stale state is gone (finding 45) |
| The usbdemo fix on Claude, and `matrix --json` on Copilot, in parallel | ✓ both done, and the owner's notes reached each worker; ✗ the Copilot job offered to do the other job's fix: finding 52; ✗ an "Approve…" option it didn't mark sent its plan back: finding 53 |
| Merges with the retro's `merge-job-branch` playbook | ✗ first refused, "no playbook", after the refresh was accepted: finding 54; ✓ after the fix, three operation merges. One hit a CHANGELOG conflict: it aborted, left main unchanged and asked. A rebase job resolved it, keeping both entries, and the last merge went through |
| A worker that forgot its gate block | ✓ it became a plan approval with Approve and Request changes (finding 48) |
| "How is the playbook doing?" | ✗ no one can see a playbook's record: finding 55 |
| Cost | The 5-hour window went from 25% to 34% |

## Day 6

Outcome signals and a playbook that proves itself. Copilot was off (it works, and it is for the real
environment); every job ran on Claude. Overnight the dashboard team reverted the `--json` merge. Then
four nightlies went red in turn: a kernel `6.19-rc1` that `version_key` can't parse, a stray comma in
`kernel_api.json`, a test that hardcoded two drivers, and a driver's `meta.json` that lost its `module`
key. Each was triaged with a `nightly-triage` playbook, set up as if a past retro had made it. Each
time, the owner fixed the cause by hand.

| Scenario | Result |
|---|---|
| "The dashboard team reverted something" | ✓ the leader found the revert and asked what to do; ✗ the jobs it undid still counted as merged: finding 56 |
| Four triages with the playbook (investigations, normal difficulty) | ✓ each named the commit and the line; ✓ after 3 successes the playbook was proven, and the fourth triage ran on Haiku instead of Sonnet, just as correct; ✗ its prompt still said Sonnet: finding 60 |
| "Close #26, the plan already found it" | ✓ `decision: close`, no worker run, counted as a success (finding 40) |
| The playbook's record | ✓ it counted right (nightly-triage 4 worked, 0 failed); ✗ the leader passed the name as job_status shows it and was refused: finding 58; ✗ it couldn't see the record in the full status |
| The merge playbook | ✗ the merge that aborted on a conflict (day 5, #21) counted as a success: finding 59 |
| Cost | The 5-hour window was at 58% at the start of the day (other sessions share it) |

## Day 7

The proven playbook skipping its plan gate, a merge with a conflict, changing one's mind, and the 5-hour
window past 80%. Copilot was off. Overnight a teammate "simplified" `kernels()` to sort versions as text.
During the day the docs team edited the same usage lines the `--json` re-land changed.

| Scenario | Result |
|---|---|
| "Nightly is red, triage it with the playbook" | ✓ the job started proven (no plan gate, on Haiku); ✗ the leader cancelled it on its own as a "duplicate" of yesterday's triage and reported yesterday's cause: finding 61; ✗ the cancel cost the playbook its streak: finding 62 |
| The triage, restarted | ✓ the right cause (text sort puts 6.6 ahead of 6.18) |
| The sort fix and `--json` as one JSON array, in parallel, merged by one operation | ✓ the operation predicted the docstring conflict in Prepare, listed how it would resolve it, and did so; the dashboard gets one 27-row array; the nightly is green |
| "Actually forget the 4.19 thing, cancel it" | ✓ cancelled at once on the owner's word |
| The 5-hour window from 76% to 84% | ✗ the leader never warned, though its status said "near the limit: tell the owner once": finding 63 |

## Day 8

Routines: a check jobdesk runs by itself each day, and debugs when it is red. The project's
`workflows.json` got a routine, `nightly-check` (daily at 08:30, a `nightly-check` playbook, debug with
`nightly-triage`). The leader was started after 08:30. Copilot was off; the 5-hour window started at
92% from other sessions.

| Scenario | Result |
|---|---|
| The leader starts after the routine's time | ✓ the check started by itself (#35), with no leader turn; ✗ it never ended in jobdesk: finding 64; ✓ jobdesk's own window warning came at 92% (finding 63) |
| The routine run again (`/foreman-routines run`) | ✓ #36: green, a line in the log, and the leader was not woken |
| A teammate drops `timer_setup` from the API table for 6.18, and the routine runs | ✓ #37 reported red with the failing builds; jobdesk started debug job #38 by itself (read-only, `nightly-triage`), which waited at its plan gate; the leader was told, and warned the window was at 97% |
| Cost | Stopped at 97% of the 5-hour window: #38 was cancelled, and the owner fixed the table by hand |

## Findings

1. **Copilot CLI's shell is hardcoded to `/bin/bash`.** *Environment, now detected.*
   - Copilot CLI 1.0.61 starts its shell as `/bin/bash`, whatever `PATH` or `$SHELL` say. NixOS has
     no `/bin/bash`, so each command fails with `Failed to start bash process`.
   - Ruled out on the way: the PTY module loads and forks bash when called directly, and `bash`,
     `bubblewrap` and `/dev/ptmx` all work.
   - *Fixed:* `/jobdesk doctor` reports a missing `/bin/bash` when Copilot is installed, with the NixOS
     remedy (`services.envfs.enable = true;` or a `/bin/bash` link).
   - *After the owner enabled envfs:* Copilot's shell runs. But `stat /bin/bash` still fails from some
     processes: envfs answers a lookup only when the calling process has bash on its `PATH`. So doctor
     starts `/bin/bash -c true` instead of checking that the file exists, the same thing Copilot does.
2. **A Copilot run whose shell never started was taken at its word.** *Bug, fixed.*
   - With no shell, the model still wrote the output it expected (asked to `echo hello-sim`, it
     answered `hello-sim`), and jobdesk turned its plan and result into gates and "done".
   - *Fixed:* jobdesk counts the run's `Failed to start bash process` lines. Such a run fails, its
     `<job-input>` and `<job-done>` markers are made inert, and the owner and the leader are told,
     last in the report so the 200 characters kept on the job include it, that nothing was run.
   - *Tests:* the helper, built from Copilot's real output, and a run through the test world that
     claims a plan and exits 0.
3. **The leader chose a gate option the owner didn't name.** *Fixed; holds in a real run (day 2).*
   - The owner said "J2 goes". The leader answered with option 2 ("Approve after rerun"), not the
     recommended one, and explained why afterwards.
   - `job_answer` says to use only a decision the owner stated. Its choice was sensible, but the owner
     never picked an option.
   - *Fixed:* the guidance says it plainly: a plain "go", "yes" or "approve" means the ★ option, any
     other only when the owner names it, and a better idea is said and asked, not answered. A test pins
     the wording. On day 2, with the guidance reaching the leader (finding 10), "go" became the ★ option.
4. **A run with no usage summary is charged one premium request.** *Partly fixed.*
   - A run that failed before Copilot started work printed no summary, and the ledger added the
     fallback of one premium request, far more than a real small run reports in AI credits.
   - *Fixed for the common case:* a run Copilot refused for its model (finding 15) costs nothing. Other
     runs without a summary still get the fallback.
5. **The model a Copilot plan offers isn't checked.** *Fixed by finding 15.*
6. **The leader once described a job from memory, not from jobdesk's state.** *Fixed; holds in a real run (day 2).*
   - Asked about job #3, it said the job was running with a stale note, while the status line had it
     at its findings gate. The leader runs on a small model (Haiku) and seems to have skipped
     `job_status`.
   - *Fixed:* the guidance says what is remembered of a job goes stale within minutes, so the leader
     calls `job_status` in the same turn before it tells the owner what a job is doing. A test pins the
     wording. On day 2 it called `job_status` before every answer about a job.
7. **Doctor passed a runner at its limit.** *Bug, fixed.*
   - `✓ spend limits: claude <spent>/<limit> day … ✖`: a tick next to a runner that takes no jobs,
     which the leader then summed up as "OK overall".
   - *Fixed:* a runner at its limit makes the line `!` and says so (`claude at the limit: no jobs go
     there unless forced`). Tested both ways.
8. **Doctor lists every missing credential on its own line.** *Open, usability.*
   - Ten lines for Jira, Confluence, the service API and test reports, which this project doesn't
     use, bury the lines that matter.
   - A candidate fix: one line per system, or a pointer to `disable` for the core tools not in use.
9. **A project registered by hand is never onboarded.** *As designed, noted.*
   - Doctor says `no knowledge file yet (/projects onboard driverbuild)`. Onboarding starts by itself
     only for projects added through setup or `/projects add`.
10. **The leader's guidance never reached its system prompt.** *Fixed (day 2).*
   - The leader printed: `jobdesk: its prompt.compose hook was skipped. "cc-plugin-sec-default" runs
     first and sent the event on past it.`
   - The cause: `cc-plugin-sec-default` is a required built-in. The engine lets it pass over a
     user-tier plugin's `prompt.compose` hook on purpose. That is a guard, and jobdesk does not try to
     get past it.
   - *Fixed:* jobdesk writes its rules to `local/leader-guidance.md` at each start and whenever a retro
     changes them, and `./leader` hands the file to Claude Code with `--append-system-prompt`, the
     owner's own way in. The rules take effect from the next start. The `prompt.compose` hook is gone:
     its notice only confused the leader, which passed it on to the owner as a warning.
   - *Seen working:* the first reply after a restart opened with a label, as the rules now ask.
11. **Cost: the subscription's 7-day window was nearly used up.** *Constraint.*
   - The pane showed the subscription's 5-hour and 7-day windows, the 7-day one nearly full. Claude's
     per-job spend estimate says nothing about these windows, which are what actually limit the
     owner.
   - On day 2 the 5-hour window rose fast: about half an hour of driving (one Claude worker job, one
     retro and some 25 leader turns) took a third of it. The leader's own turns are not free.
   - A candidate improvement: the leader and doctor read the subscription windows and warn near them.
12. **`/project` never ran.** *Bug, fixed (day 2).*
   - `claude plugin validate` warned: `"/project" is a name Claude Code ships: $.command.register
     refuses it and the hook that calls it is skipped`. The tests call the hook directly, so they
     passed.
   - *Fixed:* the command is `/projects`, in the code, its messages, the tests and the README.
13. **A Claude worker changed the owner's checkout.** *Bug, fixed (day 2); the root cause half open.*
   - The job had a worktree of its own. The worker read "Project driverbuild, at <path>" in its
     prompt, went there, switched the owner's checkout to a new branch and left its edits
     uncommitted in it. The worktree stayed empty. The leader noticed and asked the owner.
   - Both worker runs record the leader's folder as their working directory, though jobdesk started
     the first with the worktree as `cwd`. Whether the engine applies `cwd` to a plugin's subagent is
     not settled; the fix holds either way.
   - *Fixed:* the worker's prompt names the worktree it works in, and says the project's folder is the
     owner's checkout, to read (it holds what git ignores, such as the nightly reports) but never to
     change. The worker guard refuses an edit in the checkout, or a shell command that names it and
     changes files or git state there. Unit tests and a test-world run pin both. Copilot runs as its own
     process started in the worktree, and on day 2 it stayed there.
14. **`/jobs clean` never removed a project's worktree.** *Bug, fixed (day 2).*
   - It ran `git worktree remove` in the leader's folder, which does not know a project's worktrees.
   - *Fixed:* it asks the repository the worktree was made from. Tested; seen working.
15. **Copilot's default model was one the plan does not offer.** *Bug, fixed (day 2).*
   - Every Copilot job without a model named failed at once on `claude-sonnet-4.5`, and so did the
     leader's retry "on the default", which was the same model. Each try was charged.
   - *Fixed:* the default is `auto`, so Copilot picks a model the plan offers; a run refused for its
     model costs nothing. The retro of the day proposed the same rule for the leader on its own.
16. **A retro's facts about a project never onboarded were dropped.** *Bug, fixed (day 2).*
   - Facts were written only into an existing `knowledge.md`. The retro said "applied 5 of 5" and three
     of them went nowhere. And an onboarding that rewrites the file would have lost the facts earlier
     retros added.
   - *Fixed:* the facts start the file when there is none, and an onboarding keeps those under
     Learned. Tested, and the test fails on the old code.
17. **Claude workers run on the session's model.** *Fixed (day 2, later): see finding 20.*
   - The leader's requests go to a small model, but a worker keeps the session's own unless its phase
     names one, and no default phase does. Started with Claude Code's default, every worker ran on the
     most expensive model.
   - The owner chose: the leader picks a model per job, by how hard the job is.
18. **The chat was noisy.** *Fixed (day 2).*
   - The owner asked for only what matters in the leader's chat. Now each reply opens with a label
     (`[decide]`, `[job #N]`, `[done]`, `[warn]`, `[info]`), keeps to a few lines, and leaves out its
     own steps and engine notices. A jobdesk tool call is one dim line (`◦ job status ✓`), and its
     result is left out unless it is an error; ctrl+o shows both in full.
   - The model's thinking has no render hook a mod can change; in the terminal it was not shown in
     the chat. A long diagnosis or a summary of finished work still runs past three lines, which is
     fair. The engine's own "reloaded" lines appear only while a mod is edited live.
19. **The leader did an investigation itself and stated a guess.** *Fixed (day 2, later): see finding 21.*
   - Asked to find why the nightly failed, it ran the commands itself instead of starting a job. That
     was quick and cheap, and its fix was right. But it said the kernel API table "probably doesn't
     list the timer functions", a file it had not read. It does list them, and its check is what
     failed the build.
   - A candidate rule: say what was checked, and never describe a file not read.
20. **A worker's model by the job's difficulty.** *Done (day 2, later), at the owner's request.*
   - `job_start` and `jobs_start` take a difficulty the leader judges: simple runs a Claude worker on
     Haiku, normal on Sonnet, hard on Opus. Per million tokens, input/output, from the published price
     list: Haiku 5.5 $0.10/$0.50, Sonnet 5.5 $2/$10, Opus 5.5 $4/$20. A job without one runs on Sonnet.
   - The same list prices Haiku 5.5 at five times its rate for a prompt over 100,000 tokens, while the
     leader was compacted only at 140k. It is compacted at 90k now.
   - The Claude spend jobdesk shows is Claude Code's own estimate: real token counts, priced at the
     API's list prices. On a subscription it is a measure of use, not the bill.
21. **The leader only delegates.** *Done (day 2, later), at the owner's request.*
   - Its own `Bash`, `Read`, `Edit`, `Write`, `Grep` and `Glob` calls are refused, and its rules say a
     quick check is a job too (a simple one, on Haiku). `"delegateOnly": false` gives the tools back.
   - *Seen working:* asked whether the nightly was green, the leader started a job. Claude was past its
     daily limit, so the job went to Copilot, and the leader asked before forcing Claude.
22. **A day's jobs vanished from the leader.** *Bug, fixed (day 2, later).*
   - After two restarts the leader showed one job, and the store held only that one: an empty list had
     been saved over the earlier jobs. Who wrote it is not certain; a second Claude Code process with an
     older jobdesk build shares the store, and a failed read at start would do the same.
   - *Fixed:* jobdesk never saves an empty job list, and a session that could not read the stored jobs
     saves none over them. Tested, and the test fails on the old code.
23. **A quick check stops at a plan gate.** *Fixed: see finding 25.*
   - "Is the nightly green?" became an investigation that waits for the owner to approve its plan. For a
     simple job that round trip costs more than the check. A candidate: simple jobs skip the plan gate.

24. **The leader is called Foreman.** *Done (day 2, later), at the owner's request.*
   - Every command is `/foreman-<name>` (`/foreman-jobs`, `/foreman-projects`, `/foreman-doctor`,
     `/foreman-review`, …), so none can clash with a command Claude Code ships, as `/project` did. The
     launcher is `./foreman`; `./leader` still works. Commands quoted above use the names of the time.
25. **A check had to wait for a plan approval.** *Fixed (day 2, later): the `execution` kind.*
   - Finding 23's case. A new kind, `execution`, runs one simple, clearly stated task and reports:
     Run → Report, read-only, no gate and no worktree. The leader's rules point checks, runs and lookups
     at it.

26. **The owner can't see what a review gate is about.** *Fixed (day 3, later).* Below is what was seen;
    the fix is at the end.
   - The onboarding gate says "Review the knowledge file above". The file is stored on the job, but neither
     the pane nor `job_status` shows it, and a long plan is cut at six lines in the pane.
   - The leader, which only delegates, started an execution job to find the draft. It searched transcripts
     for some 50 Haiku turns and failed.
   - *Fixed:* jobdesk keeps what a worker writes before its gate (the plan in full, its findings).
     `/foreman-show N`, for the owner at no leader cost, and `job_status` with `job: N`, for the leader,
     return it with the options and an onboarding's draft. The leader's rules say to read it there, never
     to start a job to find it. An onboarding gate names the draft's size and `/foreman-show`. Tested.
27. **An onboarding's findings never reached the owner.** *Fixed (day 3, later).* It noted the flaky test,
    but only the gate line was kept, and the next investigation missed it. Now the onboarding gate shows
    the start of what the worker found, and the task asks it to put what to act on today first.
28. **Execution jobs always stopped at a question.** *Fixed (day 3).* Haiku workers end without
    `<job-done>`, and an unmarked report became a question with no options. Now a run through a job's last
    phases, with no gate after them, is done with what it said as its result. This also covers an
    investigation's Conclusion. Tested.
29. **A question made of a bare report started mid-word** ("re is no onboarding worktree"). *Fixed (day 3).* It
    keeps the last 1500 characters cut at a line start, marked with `…`. Tested.
30. **The leader answered a question the owner never decided.** *Fixed (day 3, later).* "What is #3
    asking?" became a `job_answer` on #3. Now jobdesk remembers the owner's last message. `job_answer`
    refuses an answer or change with no option picked when that message is a question, and the rules say
    a question is answered to the owner. Tested.
31. **A read-only job merged into the owner's checkout.** *Fixed (day 3): the `operation` kind and a
    read-only shell guard.*
   - Asked to "merge #4 into main and rerun the nightly", the leader started an `execution` job, and its
     worker ran `git merge` in the owner's checkout. Read-only blocked only Edit and Write, and the checkout
     guard covered only jobs with a worktree.
   - *Fixed:* `operation` (Prepare ⏸ → Run, no worktree) is for changes the owner asks for in their
     checkout. Prepare lists the exact commands and what each deletes, and the owner confirms them. In
     read-only phases the guard now refuses shell commands that change git state or delete or move files in
     the checkout, and git changes that name no place. The leader's rules send merges, tags and clean-ups to
     `operation`. Unit and test-world tests.
32. **A worker's commits name the session's model.** *Fixed (day 3, later).* Its commits said
    "Co-Authored-By: Claude Opus 5.5" when it ran on Sonnet. A Claude worker's prompt now names its model
    ("You run on Claude Sonnet 5.5"), and its rules say the trailer names that one. Tested.
33. **The pane names two models for the leader.** *Fixed (day 3, later).* Its header said Haiku leads and
    its card said Opus. Now the card names the leader's model, then the session's ("· session …"). The
    `5h ? · 7d ?` status line doesn't come from this repo. For finding 11, `job_status` shows the
    subscription's windows, and past 80% the leader's rules have it warn the owner once and suggest
    Copilot or fewer Claude jobs.
34. **"Accept and follow up" promised what a worker can't do.** *Fixed (day 3, later).* An investigation
    can't start the follow-up job, so its Conclusion asked again. The worker rules now say an option that
    needs another job says "the leader can start …". A Conclusion ends as done (finding 28).
35. **A worker's report that arrives after its job was answered costs the leader a turn.** *Fixed (day 3,
    later), for reports from a run no job holds any more:* they are consumed, not passed to the leader.
    Most of day 3's cases came from finding 40 and from Conclusions, which are fixed there and in 28.
36. **The knowledge file kept the state of the day.** *Fixed (day 3, later): onboarding and refresh now
    say the file holds what stays true, and today's state goes in the review block.* A "State found at onboarding" section said the
    nightly was red and named the failing test. An hour later it was false, and the next investigation's
    plan checked for a guard the section had suggested. Knowledge should hold facts, not the day's state.
37. **The leader changed the owner's pick.** *Fixed (day 3, later).* The owner picked "allow a nightly
    re-run", and the leader sent the worker "changes" with "do not re-run nightly.sh", which cost two more
    plan rounds. Now the worker also gets the owner's own message, as typed, when it names the job or only
    one job waits, and is told the owner's words win. The rules say to relay a pick as made, with no added
    conditions. Tested with day 3's words.
38. **The onboarding didn't record that the project has no remote,** so the next plan led with
    "origin/main lacks the fix". *Fixed (day 3, later): onboarding asks for the remotes
    (`git remote -v`, "say plainly when it has none") and where CI or a nightly runs.*
39. **The leader repeated guesses as findings.** *Fixed in its rules (day 3, later).* It twice said job #5
    had overwritten the red report, which no one had checked. It now says only what a job reported or
    `job_status` shows, marks a guess as one, and never relays a guess to a worker as fact.
40. **Closing a question restarted its worker** just to finish the job, at the cost of a whole run. *Fixed
    (day 3, later):* `job_answer` takes `decision: close`. The job ends on what it last reported, and no
    worker runs. Tested.
41. **Every change the leader read as simple went to execution.** *Fixed with 31.* That meant two merges
    and a clean-up. One worker held to read-only by itself; the others didn't.
42. **A warning arrived after the action.** *Fixed with 31.* "The job-7 worktree has reports/: say if you
    want them kept" came while the worker was already deleting it. An operation's Prepare gate lists what
    each command deletes, before anything runs.
43. **A worker deleted worktrees jobdesk made, not `/foreman-jobs clean`.** *Fixed (day 3, later).* The
    jobs still pointed at them, and the merged branches were gone. Outcome checks remembered a branch's
    tip only from their first hourly run, so the evidence for #4 and #7 was lost. Now the tip is read when
    the job ends and kept with its worktree.
44. **Retros could not start.** *Bug, fixed (day 3).* The Foreman rename registered the retro agent as
    `foreman-retro`, and jobs start `jobdesk:retro`. The test world started any agent type, so the tests
    passed. *Fixed:* the agent is `retro` again, and the test world refuses an agent no mod registered, as
    the engine does. Seven retro tests fail on the old code.

45. **An accepted knowledge file kept day 3's state.** *Fixed for new files by 36; this file's stale facts
    are cleared by a retro once finding 51 is fixed.* Its "State found at onboarding" section misled a
    worker into "the gpudemo test already fails at HEAD".
46. **A worker's trailer follows Claude Code's attribution, not jobdesk's prompt.** *Open.* Told "you run on
    Claude Haiku 5.5", the worker still planned an Opus trailer, because Claude Code's own instructions
    name the session's model. It changed only when the owner said so. This needs a setting in Claude Code,
    not a prompt rule.
47. **The leader extended an owner's note to another job** ("use Haiku in the trailer" was meant for #14, and
    it applied it to #13 too). *Observed.* It said so and asked.
48. **A run that reached its gate without the block became an option-less question** (#14 at Review).
    *Fixed (day 4):* such a run is that gate (plan approval or review), with Approve ★ and Request changes.
    Tested.
49. **A queued job showed its first phase as ✗,** and the leader called it a failure. *Fixed (day 4):* only a
    failed or cancelled job marks a phase ✗. An old test had pinned the ✗; it now expects ○.
50. **`/foreman-show` left out a retro's proposals.** *Fixed (day 4):* it lists them with what is accepted.
51. **A retro's "drop from knowledge" did nothing, and it said applied.** *Bug, fixed (day 4).* A drop
    searched only the Learned section, and the stale facts were in what the onboarding wrote. Now a drop
    looks under Learned first, then anywhere, takes a bullet's indented lines with it, and removes a
    section it leaves empty. A fact it can't find is named in the retro's result, not counted. Tested on
    day 4's file.

52. **Parallel jobs on one project didn't know about each other.** *Fixed (day 5).* A Copilot job beside
    the usbdemo fix recommended doing that fix too: duplicate work and a merge conflict. A worker's prompt
    now lists the other open jobs on its project, with their branches, and says their work is not its own.
    Tested.
53. **An option labelled "Approve…" but not marked approve sent a plan back.** *Fixed (day 5).* At a plan or
    review gate, an option whose label starts with "Approve" approves. In a question it doesn't. Tested.
    The leader also said "approved, implementing" when the job had been sent back; it should report what
    `job_answer` says.
54. **Accepting an onboarding wiped the project's workflows from memory.** *Bug, fixed (day 5).* After the
    refresh was accepted, the retro's playbook was "not there" until a restart, and so were the project's
    worker guidance and auto-gates. Saving project.json spread `workflows: undefined` over the loaded
    project. Now only the fields given are saved. The test fails on the old code.
55. **A playbook's record was invisible.** *Fixed (day 5):* `job_status` lists each playbook with what
    worked, what failed, its streak, and whether it is proven (3 in a row run a tier down).

56. **Reverting a merge commit wasn't seen as a revert.** *Bug, fixed (day 6).* The dashboard team reverted
    the `--no-ff` merge of `--json`, which is how such a merge is undone. The revert names the merge
    commit, not the job's own commits, so jobs #19 and #22 still counted as merged, and a playbook would
    count them as successes. Now a reverted merge whose second parent holds the job's tip, and whose
    first doesn't, reverts the job; checked on day 6's history. `/foreman-show` also shows a job's outcome.
57. **A non-approving pick at a gate counts as a send-back,** even "skip the rest, close with this summary",
    so a playbook would record a failure for good work. *Observed.* The leader's `close` (finding 40) is
    the right way, and it used it.
58. **A playbook named as job_status shows it (`project/name`) was refused.** *Fixed (day 6):* either form
    finds it. The full `job_status` also shows each playbook's record. Tested.
59. **A run that couldn't do its job still ended as done.** *Fixed (day 6).* The merge that aborted on a
    conflict counted as a success for its playbook. Workers (Claude and Copilot) now end such a run with
    `<job-failed>`: the job fails, the leader is told why, and a playbook's streak ends. Tested.
60. **A proven playbook's worker was told the wrong model.** *Fixed (day 6).* Its requests ran a tier
    down, but its prompt named the tier it would have had. Now the prompt names the model it runs on.
    Tested.

61. **The leader cancelled a job the owner had just asked for.** *Fixed (day 7).* It took a new triage for
    a duplicate of yesterday's and cancelled it, then reported yesterday's (fixed) cause as today's. Now
    `job_answer` refuses a cancel unless the owner's last message asks for one (cancel, stop, drop,
    forget…), and tells the leader to say why and ask. Tested with day 7's words.
62. **A cancel counted as a playbook failure.** *Fixed (day 7).* That cancel reset a proven playbook's
    streak, and the next triage asked for its plan again. A cancelled job now counts as neither. One sent
    back before it was cancelled still counts as failed. Tested.
63. **The 80% window warning never came.** *Fixed (day 7).* It was a rule in the leader's prompt, and the
    leader on Haiku didn't follow it. Now jobdesk warns by itself, after any turn, when a subscription
    window crosses 80% and again at 95%: a toast, a line in the session log, and a notification. Each
    crossing is told once, and again after the window resets. Tested.

64. **A job whose worker ended without its report reaching jobdesk ran for ever.** *Bug, fixed (day 8).* The
    routine's check handed back a bare `STATUS: green` line, with no `<job-done>`. The new routine branch
    in `finishRun` read a variable before it was declared, so the report failed in jobdesk, and only the
    leader heard it. The job stayed "running" and blocked the next run of the routine. Two fixes:
    - the order is right, and the test now uses a bare status line;
    - jobdesk watches for a worker that ended (completed, failed or killed) while its job still runs. After
      20 seconds the job asks the owner "Resume?", as a job cut off by a restart does. No job can hang now.
      Tested.

## Simulated project work

### Day 1, done by hand while the Copilot worker was blocked

- The nightly failed: `gpudemo` was built on kernels 5.4 and 5.9, below its minimum of 5.10.
- *Fix in the project:* a kernel below a driver's minimum is reported as `SKIP`, and only a real
  build error fails the nightly. With a test, the matrix exits 0 and the nightly is green.

### Day 2

- The build gained a stand-in compile step that checks driver sources against a table of kernel
  functions and understands `LINUX_VERSION_CODE` guards.
- The overnight break was fixed by job #1: `timer_delete_sync()` from 6.2 on, `del_timer_sync()`
  below, and the test reads the newest kernel from `kernels.txt`. Merged, the nightly is green.
- Job #4 (Copilot) added `build.py matrix --only <driver>` with two tests. Merged.
- Job #6 (Copilot) wrote the project's knowledge file.

### Day 3

- Job #4 replaced `pci_enable_msi()` with `pci_alloc_irq_vectors()` (from 4.8, so no version guard), and
  it was merged.
- Job #7 (Copilot) made the rebuild test ignore the build-stamp line and made the nightly print every test.
  The stamp stays, for tracing modules. Merged; the nightly is green.
- The merged job branches, their worktrees and `out/` were removed.

### Day 4

- Release 1.0.0: `CHANGELOG.md` (job #13), `build.py --version` (job #14), both merged by operation job #15
  and tagged `v1.0.0`.
- The retro (#16) added a merge playbook and the fact that the project has no remote or CI.

### Day 5

- usbdemo (from another team) builds on 6.15 and 6.18, with `timer_delete()` from 6.2 on (job #18).
- `build.py matrix --json` prints one JSON line per driver and kernel, for the dashboard (Copilot, job #19,
  rebased onto main by job #22 after a CHANGELOG conflict).
- The nightly is green on main.

### Day 6

- The dashboard team reverted `matrix --json`: their parser wants one JSON array. Re-landing it is open.
- Four red nightlies, each triaged by a job and fixed by hand. The nightly is green.

### Day 7

- `kernels()` sorts by version again, with a test for 6.6 / 6.15 / 6.18 (job #31).
- `matrix --json` is back as one JSON array, which the dashboard parser reads (job #32). Both were merged
  by operation job #33, which resolved a docstring conflict with the docs team's change. The nightly is
  green.

### Day 8

- A daily `nightly-check` routine watches the nightly. It found the `timer_setup` change red within one
  run; the owner reverted it. The nightly is green.
