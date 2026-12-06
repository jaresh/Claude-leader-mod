# jobdesk core toolbox

These are the core tools: the same for everyone who installs jobdesk. Each `*.json` file here covers one system and is loaded at session start. To add a core tool, add it to the right file, or add a new file for a new system, then open a pull request. `/foreman-tools reload` picks up the change without a restart.

Projects add tools of their own in `.claude/jobdesk/tools.json` or `.claude/jobdesk/tools/*.json`. Each person adds theirs in `~/.claude/jobdesk/tools.json` or `~/.claude/jobdesk/tools/*.json`. A project or personal tool with the same name as a core tool replaces it, and `/foreman-tools` shows which one won.

| File | Category | Tools |
|---|---|---|
| `github.json` | code | PRs, diffs, checks, review comments, issues (gh CLI) |
| `jira.json` | tracker | issues, JQL search, comments (Jira Cloud REST) |
| `tests.json` | tests | run the project's tests, failures from JUnit XML, a test reporting service |
| `services.json` | data | GET and search on an internal service API |
| `search.json` | search | code in the repo, the team's docs (Confluence) |

## A tool

```jsonc
{
  "name": "orders_get",            // registered as mcp__jobdesk__tb_orders_get
  "type": "http",                  // or "shell"
  "category": "data",              // code, tracker, tests, data, search, docs, or your own
  "system": "orders",
  "access": "read",                // "write" for anything that changes something outside: workers can't call it
  "description": "One order with its lines and status.",
  "params": [{ "name": "id", "description": "Order id" }],
  "request": {
    "method": "GET",
    "url": "${ORDERS_URL}/v1/orders/{id}",
    "auth": "bearer:${ORDERS_TOKEN}"
  },
  "pick": "{id, status, lines: [.lines[] | {sku, qty}]}"   // jq filter, used when jq is installed
}
```

- **shell** tools have a `run` snippet. Parameters arrive as `$1`, `$2`, … in the order of `params`.
- **http** tools have a `request`:
  - `{param}` puts in a parameter's value. It's URL-encoded in the URL (unless the parameter has `"raw": true`, for paths) and JSON-encoded in the body.
  - `${VAR}` reads a variable. `auth` is `bearer:${TOKEN}` or `basic:${USER}:${TOKEN}`.
  - A request that isn't a GET counts as `write` unless the tool sets `"access": "read"`, as a search POST would.
- **Variables:**
  - An http tool's `${VAR}` references are its `needs`. A shell tool lists them in `needs`.
  - A missing variable stops the tool with a message saying which one is missing.
  - Put plain settings (URLs, project keys, the test command) under `env` in `~/.claude/jobdesk/config.json` or a project tools file. Secrets go in the environment, never in a file.
- **Parameter safety:** parameter values are always passed as literal text. A value like `$(…)` or `${HOME}` reaches the service as typed and is never run.
