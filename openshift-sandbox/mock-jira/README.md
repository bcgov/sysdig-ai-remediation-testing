# Mock Jira (demo)

Dependency-free stdio MCP server that stands in for Jira so `/sysdig-remediate` can create, search and update tickets without a real Jira. No network calls. Data lives in `tickets.json` (gitignored).

Format follows Jira Cloud REST v2: numeric `id`, `key`, `self`, nested `fields` (issuetype, project, status with statusCategory, priority, resolution, user objects with accountId, labels, components, comments, worklog, issuelinks, watches, votes), `changelog.histories`, ISO timestamps with offset, and `https://mock-jira.atlassian.net/...` URLs.

Tools: `create_issue`, `read_issue`, `search_issues`, `update_issue`, `get_transitions`, `transition_issue`, `add_comment`, `list_comments`, `link_issues`, `add_watcher`, `list_watchers`, `add_worklog`, `list_worklogs`, `search_users`.

- JQL: `AND`/`OR`/`NOT`, parentheses, `= != ~ !~ > < >= <= in, not in, is [not] EMPTY`, relative dates (`-7d`), `ORDER BY`. Fields: project, key, status, statusCategory, priority, issuetype, assignee, reporter, labels, component, resolution, summary, description, text, comment, created, updated.
- Workflow: To Do, In Progress, In Review, Done. Done sets `resolution`/`resolutiondate`. Priorities are Highest..Lowest (`Critical` maps to Highest).
- Not emulated: auth, permissions, custom fields, attachments, sprints, ADF (descriptions are wiki-markup strings, as v2).

Register in `~/.copilot/mcp-config.json` under `mcpServers` (restart the CLI after code changes):

```json
"mock-jira": { "type": "local", "command": "node", "args": ["<repo>/openshift-sandbox/mock-jira/server.mjs"], "tools": ["*"] }
```

Web UI (board, issue list with a JQL box, Jira-style ticket page with details/comments/history, and `GET /rest/api/2/issue/KEY` and `/rest/api/2/search`): `node ui.mjs` then http://localhost:8099 (`MOCK_JIRA_PORT` to change).

Terminal: `node show.mjs` (table), `node show.mjs TFRS-1` (full), `node show.mjs TFRS-1 --json`.
Reset: delete `tickets.json`. Env: `MOCK_JIRA_PROJECT`, `MOCK_JIRA_SITE`, `MOCK_JIRA_USER`, `MOCK_JIRA_STORE`.
