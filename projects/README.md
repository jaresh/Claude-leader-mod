# Projects

The leader works on any project on disk; what it knows about each is kept here,
one folder per project, and never committed (this folder is ignored by git, but
for this file):

```
projects/<name>/
  project.json    where the project is, and its facts: language, test/build/lint commands, default branch, a summary
  knowledge.md    what every worker on it reads first: written by its onboarding job, accepted by you, yours to edit
  workflows.json  what retros on its jobs learned: its own job kinds, lessons for its workers, auto-gates
  tools.json      its own toolbox tools, offered as tb_<name>_<tool> to the leader and its workers
```

Add a project with `./setup.sh --project <path>`, `/project add <path>` in the leader, or
by asking the leader. A scan fills in project.json; an onboarding job (read-only) studies
the code and drafts knowledge.md, which you accept at its gate. `/project` lists them.

project.json remembers the commit knowledge.md was written against. At start and every
six hours, the leader asks git how far the project has moved since. When a file or folder
the knowledge names has changed, or after 50 commits, the project shows as stale, with
`/project refresh <name>`. That command starts a read-only job that checks the file against
the code and drafts an update for you to accept. Nothing starts by itself.
