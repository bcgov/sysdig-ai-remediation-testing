#!/usr/bin/env node
// Mock Jira MCP server (stdio, no dependencies). Demo only: data lives in tickets.json next to this file.
// Tool names mirror the Raven jira MCP; responses use the Jira Cloud REST v2 shape.
import readline from 'node:readline';
import {
  CURRENT_USER, STATUSES, SITE, buildIssue, browseUrl, find, jiraTime, load, save, searchJql, statusObj, touch, user,
} from './store.mjs';

const str = { type: 'string' };
const strArr = { type: 'array', items: str };
const num = { type: 'number' };
const full = (i) => ({ ...i, browse_url: browseUrl(i) });
const TRANSITIONS = Object.keys(STATUSES).map((name) => ({ id: String(STATUSES[name].id === '10000' ? 11 : STATUSES[name].id === '3' ? 21 : STATUSES[name].id === '10001' ? 31 : 41), name, to: name }));

const tools = {
  create_issue: {
    description: 'Create an issue. Returns {id, key, self} like Jira REST, plus browse_url.',
    schema: { project_key: str, project: str, summary: str, description: str, issue_type: str, priority: str, assignee: str, reporter: str, labels: strArr, components: strArr, duedate: str, environment: str },
    required: ['summary'],
    run(db, a) {
      const i = buildIssue(db, a);
      db.issues.push(i);
      return { id: i.id, key: i.key, self: i.self, browse_url: browseUrl(i) };
    },
  },
  read_issue: {
    description: 'Read an issue by key or id (full fields, changelog).',
    schema: { issue_key: str },
    required: ['issue_key'],
    run: (db, a) => full(find(db, a.issue_key)),
  },
  search_issues: {
    description: 'Search with JQL: project/status/statusCategory/priority/assignee/labels/issuetype/created/updated, text ~ "x", AND/OR/NOT, parentheses, IN, IS EMPTY, ORDER BY.',
    schema: { jql: str, max_results: num, maxResults: num, start_at: num },
    required: [],
    run(db, a) {
      const r = searchJql(db, a.jql, a.max_results || a.maxResults || 50, a.start_at || 0);
      return { ...r, issues: r.issues.map(full) };
    },
  },
  update_issue: {
    description: 'Update summary, description, priority, assignee, labels, components, duedate or environment.',
    schema: { issue_key: str, summary: str, description: str, priority: str, assignee: str, labels: strArr, components: strArr, duedate: str, environment: str },
    required: ['issue_key'],
    run(db, a) {
      const i = find(db, a.issue_key);
      const items = [];
      const set = (field, to, fromS, toS) => { items.push({ field, fieldtype: 'jira', fromString: fromS ?? null, toString: toS ?? null }); i.fields[field] = to; };
      if (a.summary !== undefined) set('summary', a.summary, i.fields.summary, a.summary);
      if (a.description !== undefined) set('description', a.description, i.fields.description, a.description);
      if (a.priority !== undefined) { const p = buildIssue({ next: {}, nextId: 0 }, { summary: '', priority: a.priority }).fields.priority; set('priority', p, i.fields.priority.name, p.name); }
      if (a.assignee !== undefined) { const u = user(a.assignee); set('assignee', u, i.fields.assignee?.displayName, u?.displayName); }
      if (a.labels !== undefined) set('labels', a.labels, i.fields.labels.join(' '), a.labels.join(' '));
      if (a.components !== undefined) set('components', a.components.map((c, n) => ({ id: String(10000 + n), name: c })), '', a.components.join(' '));
      if (a.duedate !== undefined) set('duedate', a.duedate, i.fields.duedate, a.duedate);
      if (a.environment !== undefined) set('environment', a.environment, i.fields.environment, a.environment);
      touch(i, items);
      return full(i);
    },
  },
  get_transitions: {
    description: 'List available workflow transitions for an issue.',
    schema: { issue_key: str },
    required: ['issue_key'],
    run(db, a) {
      const i = find(db, a.issue_key);
      return { transitions: TRANSITIONS.filter((t) => t.to !== i.fields.status.name).map((t) => ({ id: t.id, name: t.name, to: statusObj(t.to), hasScreen: false })) };
    },
  },
  transition_issue: {
    description: `Transition an issue by status name or transition id. Statuses: ${Object.keys(STATUSES).join(', ')}.`,
    schema: { issue_key: str, status: str, transition: str, transition_id: str, comment: str },
    required: ['issue_key'],
    run(db, a) {
      const i = find(db, a.issue_key);
      const want = String(a.status || a.transition || a.transition_id || '').toLowerCase();
      const t = TRANSITIONS.find((x) => x.id === want || x.name.toLowerCase() === want);
      if (!t) throw new Error(`Transition "${want}" is not valid. Valid: ${TRANSITIONS.map((x) => `${x.name} (${x.id})`).join(', ')}`);
      if (t.to === i.fields.status.name) throw new Error(`Issue is already in status ${t.to}`);
      const from = i.fields.status.name;
      const items = [{ field: 'status', fieldtype: 'jira', from: i.fields.status.id, fromString: from, to: STATUSES[t.to].id, toString: t.to }];
      i.fields.status = statusObj(t.to);
      if (t.to === 'Done') {
        i.fields.resolution = { self: `${SITE}/rest/api/2/resolution/10000`, id: '10000', name: 'Done', description: 'Work has been completed.' };
        i.fields.resolutiondate = jiraTime();
        items.push({ field: 'resolution', fieldtype: 'jira', fromString: null, toString: 'Done' });
      } else if (i.fields.resolution) { i.fields.resolution = null; i.fields.resolutiondate = null; }
      touch(i, items);
      if (a.comment) addComment(i, a.comment);
      return { ...full(i), transitioned: `${from} -> ${t.to}` };
    },
  },
  add_comment: {
    description: 'Add a comment to an issue.',
    schema: { issue_key: str, body: str },
    required: ['issue_key', 'body'],
    run(db, a) { const i = find(db, a.issue_key); return addComment(i, a.body); },
  },
  list_comments: {
    description: 'List comments on an issue.',
    schema: { issue_key: str },
    required: ['issue_key'],
    run: (db, a) => find(db, a.issue_key).fields.comment,
  },
  link_issues: {
    description: 'Link two issues (default type Relates; also Blocks, Duplicate, Cloners).',
    schema: { issue_key: str, target_key: str, link_type: str },
    required: ['issue_key', 'target_key'],
    run(db, a) {
      const i = find(db, a.issue_key); const t = find(db, a.target_key);
      const type = a.link_type || 'Relates';
      const lt = { name: type, inward: `is ${type.toLowerCase()} by`, outward: type.toLowerCase() };
      const stub = (x) => ({ id: x.id, key: x.key, self: x.self, fields: { summary: x.fields.summary, status: x.fields.status, priority: x.fields.priority, issuetype: x.fields.issuetype } });
      const id = String(Date.now() % 1e8);
      i.fields.issuelinks.push({ id, type: lt, outwardIssue: stub(t) });
      t.fields.issuelinks.push({ id, type: lt, inwardIssue: stub(i) });
      touch(i); touch(t);
      return full(i);
    },
  },
  add_watcher: {
    description: 'Add a watcher.',
    schema: { issue_key: str, user: str },
    required: ['issue_key', 'user'],
    run(db, a) { const i = find(db, a.issue_key); const w = i.fields.watches; w.watchers.push(user(a.user)); w.watchCount = w.watchers.length; return w; },
  },
  list_watchers: {
    description: 'List watchers.',
    schema: { issue_key: str },
    required: ['issue_key'],
    run: (db, a) => find(db, a.issue_key).fields.watches,
  },
  add_worklog: {
    description: 'Log work on an issue.',
    schema: { issue_key: str, time_spent: str, comment: str },
    required: ['issue_key', 'time_spent'],
    run(db, a) {
      const i = find(db, a.issue_key); const w = i.fields.worklog;
      const ts = jiraTime();
      const wl = { id: String(10000 + w.total), author: CURRENT_USER, comment: a.comment || '', created: ts, updated: ts, started: ts, timeSpent: a.time_spent };
      w.worklogs.push(wl); w.total = w.worklogs.length; touch(i);
      return wl;
    },
  },
  list_worklogs: {
    description: 'List worklogs.',
    schema: { issue_key: str },
    required: ['issue_key'],
    run: (db, a) => find(db, a.issue_key).fields.worklog,
  },
  search_users: {
    description: 'Look up users seen in the mock instance.',
    schema: { query: str },
    required: [],
    run(db, a) {
      const seen = new Map([[CURRENT_USER.accountId, CURRENT_USER]]);
      db.issues.forEach((i) => [i.fields.assignee, i.fields.reporter].filter(Boolean).forEach((u) => seen.set(u.accountId, u)));
      const q = (a.query || '').toLowerCase();
      return [...seen.values()].filter((u) => !q || `${u.displayName} ${u.emailAddress}`.toLowerCase().includes(q));
    },
  },
};

function addComment(i, body) {
  const c = i.fields.comment;
  const ts = jiraTime();
  const cm = { self: `${SITE}/rest/api/2/issue/${i.id}/comment/${10000 + c.comments.length}`, id: String(10000 + c.comments.length), author: CURRENT_USER, body, updateAuthor: CURRENT_USER, created: ts, updated: ts };
  c.comments.push(cm); c.total = c.comments.length; c.maxResults = c.total;
  touch(i);
  return cm;
}

const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');

function handle(msg) {
  const { id, method, params } = msg;
  if (id === undefined) return;
  if (method === 'initialize') {
    return send({ id, result: { protocolVersion: params?.protocolVersion || '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'mock-jira', version: '0.2.0' } } });
  }
  if (method === 'ping') return send({ id, result: {} });
  if (method === 'tools/list') {
    return send({ id, result: { tools: Object.entries(tools).map(([name, t]) => ({ name, description: t.description, inputSchema: { type: 'object', properties: t.schema, required: t.required } })) } });
  }
  if (method === 'tools/call') {
    const t = tools[params?.name];
    if (!t) return send({ id, error: { code: -32602, message: `Unknown tool ${params?.name}` } });
    try {
      const db = load();
      const out = t.run(db, params.arguments || {});
      save(db);
      return send({ id, result: { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] } });
    } catch (e) {
      return send({ id, result: { isError: true, content: [{ type: 'text', text: e.message }] } });
    }
  }
  send({ id, error: { code: -32601, message: `Method not found: ${method}` } });
}

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  try { handle(JSON.parse(line)); } catch (e) { send({ id: null, error: { code: -32700, message: e.message } }); }
});
