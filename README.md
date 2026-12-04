# Claude-leader-mod

Claude Code mods (plugins with a hooks module) for working through one **lead session**: it delegates typed jobs to workers (Claude subagents or GitHub Copilot CLI), tracks them live on an animated dashboard beside the chat, and stops at the gates you answer (plan approval, review). A second mod runs agent code reviews with comments on individual lines.

This is a proof of concept. Screenshots are from real CLI sessions; personal details are hidden in them.

## jobdesk mod

`mods/jobdesk` is a Claude Code mod (a plugin with a hooks module). Inside one lead session it gives you:

- **Jobs pane** docked next to the chat, an animated dashboard that redraws 4 times a second while jobs run:
  - The header and a session card show the leader's model, a context bar, the estimated cost and rate-limit bars.
  - A card for each job that needs you pulses amber.
  - A card for each running job shows its phase pipeline (`✓ Plan ─ ⠇ Implement ─ ◦ Verify ─ ◇ Review ─ ○ Complete`) with a spinner, plus the worker's latest note.
  - A timeline lane per job is coloured by phase, with amber stretches for time spent waiting on you.
  - A session log lists starts, phase moves, gates, your answers, blocked tool calls and worker notes.

  See `docs/screenshots/deck-running.gif`.
- **Inbox for your input.** Jobs waiting on a plan approval, a review or a question appear at the top of the pane with **Approve**, **Cancel job** and a *Request changes / answer* field. A row above the prompt says how many jobs need you. You also get a toast and a notification.
- **Leader tools:**
  - `job_start` starts a job.
  - `job_status` lists the jobs.
  - `job_answer` relays a decision you stated in the chat, for example "approve the plan for job 1".
- **Workers:**
  - Each job runs as a background `jobdesk:worker` subagent.
  - It reports progress with `job_progress`.
  - It stops at each gate with a `<job-input type="…">` block.
  - After you answer, the mod forks the same worker, so it keeps its context. If the fork can't start, it starts a fresh worker with a summary of the earlier runs.
- **Enforced in hooks, not prompts:**
  - Read-only phases can't Edit or Write.
  - Workers can't `git push`, `gh pr` or `gh api`.
  - Cancelled jobs are refused any further tool calls.
- **Commands:** `/jobs` opens the pane. `/job <kind> <task>` starts a job without asking the leader.

### Copilot CLI jobs

The leader can also hand a job to GitHub Copilot CLI: `job_start` with `runner: "copilot"` (and optionally `model`), or `/job copilot <kind> <task>`. The dashboard tracks it like any other job, marked `⌁ COPILOT · <model>` with a `═` lane.

- jobdesk starts Copilot as a child process (`hooks/copilot.ts` builds the command line). The worker prints `JOB-PHASE: <phase> · <note>` lines, which drive the live status, and ends with the same `<job-input>` / `<job-done>` blocks as a Claude worker.
- After you answer a gate, the Copilot session is resumed if its output named a session id. Otherwise a fresh run starts with a summary of the earlier runs.
- Cancelling kills the process.
- **Not enforced by hooks:** Copilot's own tool calls don't pass through Claude Code, so read-only phases and "no push" rely on Copilot's permission flags (`--deny-tool write`, `--deny-tool 'shell(git push)'`, …), not on jobdesk's tool guard.
- **Unverified:** the Copilot flags were written from its documentation and have not been run against a real Copilot CLI. Check them with `copilot --help` before relying on them.
- Settings: `copilotCommand` (default `copilot`; e.g. `gh copilot --`) and `copilotModel` (default `claude-sonnet-4.5`).
- `tools/fake-copilot` is a stand-in that prints the protocol without doing any work, for trying the flow without Copilot installed. Point `copilotCommand` at it.

### Job kinds

| Kind | Phases (⏸ = waits for you) |
|---|---|
| implementation | Plan ⏸ → Implement → Verify → Review ⏸ → Complete |
| investigation | Plan ⏸ → Reproduce → Analyse → Findings ⏸ → Conclusion (all read-only) |
| review-followup | Intake ⏸ → Fix → Verify → Reply ⏸ → Done |

Kinds are data (`KINDS` in `mods/jobdesk/hooks/register.tsx`). To add one, add an entry there.

### Run it

```sh
claude --plugin-dir mods/jobdesk
```

Then ask: "Delegate an investigation job: find out what this repo is for." Answer the gates in the Jobs pane, or just tell the leader ("approve job 1").

### Check it

```sh
claude plugin validate mods/jobdesk
claude plugin test mods/jobdesk
```

### Screenshots (a real CLI session)

These were captured with `tools/cli_screenshot.py`, which runs `claude` in a pseudo-terminal. The font used there lacks the ⏸ glyph, so it shows as a box. A real terminal draws it correctly.

1. [Plan gate waiting for approval](docs/screenshots/1-plan-gate.png)
2. [After approval: findings waiting for review](docs/screenshots/2-review-gate.png)
3. [Job done](docs/screenshots/3-done.png)

## reviewdesk mod

`mods/reviewdesk` runs a code review with an agent, with comments on individual lines.

- `/reviewdesk [base]` loads `git diff <base>` (default `HEAD`) into a **Review** pane and starts a read-only `reviewdesk:reviewer` agent. Its findings (`bug` / `warning` / `nit`) appear in boxes under the lines they refer to. The leader can start the same review with the `review_start` tool ("review my changes").
- `/reviewdesk open` gives the pane the keyboard:
  - `j` / `k` move to the next or previous line.
  - `n` jumps to the next open comment.
  - `a` / `d` accept or dismiss the finding on the selected line.
  - `s` sends the review.
  - The field at the bottom adds your comment to the selected line.
  - Esc returns to the prompt.
- `/comment src/cli.ts:16 <text>` comments on any line from the prompt. If you select code in the transcript with the mouse, `/comment <text>` puts the comment on that line. In the desktop app you can right-click code and choose **Comment for review**.
- `/reviewdesk send` (or **Send review**) collects the findings you accepted and all your comments. With jobdesk loaded it starts a `review-followup` job, which shows the comments and waits for your approval before fixing anything. Without jobdesk it sends them to the leader.

```sh
claude --plugin-dir mods/reviewdesk --plugin-dir mods/jobdesk
```

To reproduce the demo, apply `examples/demo-repo-change/cli.ts` in a small repo and run `/reviewdesk`.

Screenshots:
4. [Agent findings on their lines](docs/screenshots/4-review-findings.png)
5. [Your own comment next to a finding](docs/screenshots/5-review-your-comment.png)
6. [Review sent as a fix job](docs/screenshots/6-review-sent.png)

## License

MIT, see [LICENSE](LICENSE).
