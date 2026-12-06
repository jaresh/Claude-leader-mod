# TODO: a leader that keeps learning

Today the system learns when you run a retro. It reviews finished jobs and proposes workflow changes, rules for workers and the leader, new tools and auto-gates, and you accept each one. Each project also has a knowledge file written at onboarding. The items below would let it keep improving with less of your time.

## The rule over all of them: don't put the models in a box

Self-improvement must not turn into a growing pile of orders. A worker boxed in by rules stops thinking openly: it follows the letter of a lesson where the task needs something else, and stops trying approaches nobody wrote down. So:

- **Knowledge over instructions.** Prefer facts about a project (what is where, which command works, what broke last time) to rules about how to work. Facts widen what a model can do; rules narrow it.
- **Advice, not orders.** Lessons reach workers and the leader as experience, with their judgement first. A worker that finds a lesson doesn't fit says so and does what the task needs. *(Done: the prompts say this, and the retro is told to keep rules few.)*
- **Every rule earns its place, and can lose it.** Each needs a repeated, costly mistake in the records behind it. Dropping a rule that no longer helps is as good a proposal as adding one. *(Done: retros can propose removing a rule.)*
- **No rule forbids an approach outright,** and none restates good practice the model already knows.
- **Keep a budget.** A few lessons per kind and project, at most. More should push out the weakest, not pile up.
- **Leave room to explore.** Some jobs should run without the lessons, or with a different model, so the system keeps finding out whether they still help (see 4 and 5).
- **The owner decides.** Nothing learned applies until you accept it. Scheduled retros (8) only prepare proposals.

## Learn more from every job

1. **Knowledge that grows.** Each worker ends with a short note on what it learned about the project: a pitfall, where something lives, a command that works. These pile up as proposed edits to `knowledge.md`, which you accept in the next retro. *(Done: workers add a `<knowledge-note>`; retros propose facts for a Learned section of at most 15, which survives the prompt cut.)*
2. **Knowledge that notices it is stale.** Remember the commit the knowledge was written against. When the project has moved on a lot since (many commits, or its core files changed), propose a short refresh job. *(Done: a file or folder it names changed, or 50 commits; `/project refresh <name>`.)*
3. **Real outcome signals.** Besides gates, rounds and cancellations, a retro should see:
   - whether you merged the job's branch, and how soon;
   - whether CI passed on its PR;
   - whether it was reverted or reworked soon after.

   "Merged with no follow-up" is the best evidence of what works. *(Done: read from git and gh for 30 days after a job ends.)*

## Tune itself from data

4. **Models and runners chosen by results.** Track cost, rounds and outcome per project, job kind, phase, model and runner, so a retro can propose, for example, "Haiku is enough for Reproduce on billing: same acceptance at a fifth of the cost". Optionally run small trials, such as one job in five on the cheaper model, so the evidence keeps coming.
5. **Rules that earn their place.** Record when each lesson was added and compare jobs before and after it. Propose dropping lessons that made no difference, and occasionally run a job without them to check.
6. **Lessons promoted across projects.** When the same lesson shows up in two or three projects, propose it at the leader level, for every project.
7. **Your own words become rules, sparingly.** Notes you add at gates repeat ("also update docs", "add tests"). When one keeps coming back, propose it as a standing lesson for that project, under the budget above.

## Turn what works into tools and playbooks

10. **Procedures that settle become tools or playbooks, run on a cheaper model.** Retros already turn single repeated commands into tools. Jobs also settle into repeated sequences: "bump the version, update the changelog, run the tests, open a draft PR", or "reproduce a flaky test: run it 20 times, collect the failures, bisect". These become:
    - **a tool,** when the steps are mechanical: one shell or http tool that does them all, with the job's inputs as parameters;
    - **a playbook,** when they still need judgement: a short recipe (the steps, the commands, what to check after each) saved with the project and offered to workers on jobs it fits. It can also be its own job kind, its phases following the steps.

    Once a playbook has worked a few times (merged, no rework, see 3), its phases can run one model tier down. The thinking was done once, and the steps are known. If it fails or gets sent back, the job goes back up a tier, and the playbook goes to the next retro to be fixed or dropped.

    By the rule above, a playbook is offered, not imposed. A worker may follow it, adapt it, or say why this task needs something else. It sits next to the model's own judgement, never in place of it. *(Done: retros propose playbooks; `job_start` takes `playbook`; 3 successes in a row run its Claude jobs a tier down and without a plan approval, and a send-back or failure brings them back up.)*

## Run it without being asked

8. **Retros on a schedule.** Run one when a project has N finished jobs in the queue, or at digest time, so the proposals wait for you in the morning. Nothing applies without your accept. *(Done: `retro: { after, atDigest }` in the config; off when absent.)*
9. **Toolbox upkeep.** Flag tools that fail often for a fix, and tools nobody uses for removal, next to the new-tool proposals retros already make.

## Proposed next

3, 1, 2 and 8: real outcome signals, knowledge that grows and stays fresh, and retros that run themselves. Together they close the loop without more of your time. Then 10, 4 and 5: proven procedures on cheaper models, choices made from results, and rules kept honest. Item 10 needs the outcome signals of 3 to know what "worked" means.
