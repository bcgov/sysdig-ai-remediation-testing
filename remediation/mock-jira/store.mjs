// Shared mock-Jira core: stores issues in the Jira Cloud REST v2 shape, plus JQL evaluation.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));
export const STORE = process.env.MOCK_JIRA_STORE || path.join(DIR, 'tickets.json');
export const DEFAULT_PROJECT = process.env.MOCK_JIRA_PROJECT || 'TFRS';
export const SITE = process.env.MOCK_JIRA_SITE || 'https://mock-jira.atlassian.net';

export const STATUSES = {
  'To Do': { id: '10000', category: { id: 2, key: 'new', name: 'To Do', colorName: 'blue-gray' } },
  'In Progress': { id: '3', category: { id: 4, key: 'indeterminate', name: 'In Progress', colorName: 'yellow' } },
  'In Review': { id: '10001', category: { id: 4, key: 'indeterminate', name: 'In Progress', colorName: 'yellow' } },
  Done: { id: '10002', category: { id: 3, key: 'done', name: 'Done', colorName: 'green' } },
};
export const PRIORITIES = { Highest: '1', High: '2', Medium: '3', Low: '4', Lowest: '5' };
const PRIORITY_ALIAS = { critical: 'Highest', blocker: 'Highest', major: 'High', minor: 'Low', trivial: 'Lowest' };
export const ISSUE_TYPES = { Task: '10002', Bug: '10004', Story: '10001', Epic: '10000', 'Sub-task': '10003' };
export const PROJECT_NAMES = { TFRS: 'Transportation Fuels Reporting System' };

export const jiraTime = (d = new Date()) => {
  const p = (n, w = 2) => String(Math.abs(n)).padStart(w, '0');
  const off = -d.getTimezoneOffset();
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}${off >= 0 ? '+' : '-'}${p(Math.floor(Math.abs(off) / 60))}${p(Math.abs(off) % 60)}`;
};

const hash = (s) => [...s].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7).toString(16).padStart(8, '0');
export function user(name) {
  if (!name) return null;
  const n = typeof name === 'object' ? name.displayName || name.name || name.emailAddress : String(name);
  const h = hash(n.toLowerCase());
  const email = n.includes('@') ? n : `${n.toLowerCase().replace(/\s+/g, '.')}@example.gov.bc.ca`;
  return {
    self: `${SITE}/rest/api/2/user?accountId=${h}`,
    accountId: `5b10ac8d82e05b22cc7d${h}`,
    emailAddress: email,
    displayName: n.includes('@') ? n.split('@')[0].replace(/[._]/g, ' ') : n,
    active: true,
    timeZone: 'America/Vancouver',
    accountType: 'atlassian',
  };
}
export const CURRENT_USER = user(process.env.MOCK_JIRA_USER || 'Sung-Yu Lin');

export const load = () => (fs.existsSync(STORE) ? migrate(JSON.parse(fs.readFileSync(STORE, 'utf8'))) : { nextId: 10000, next: {}, issues: [] });
export const save = (db) => fs.writeFileSync(STORE, JSON.stringify(db, null, 2));

// Upgrade the earlier flat-format store (v0.1) in place.
function migrate(db) {
  db.nextId ??= 10000;
  db.next = typeof db.next === 'object' && db.next ? db.next : {};
  db.issues = db.issues.map((i) => {
    if (i.fields) return i;
    const [project] = i.key.split('-');
    db.next[project] = Math.max(db.next[project] || 1, Number(i.key.split('-')[1]) + 1);
    return buildIssue(db, { project, summary: i.summary, description: i.description, issue_type: i.issue_type, priority: i.priority, assignee: i.assignee, labels: i.labels }, i.key, i.created);
  });
  return db;
}

export const selfUrl = (db, i) => `${SITE}/rest/api/2/issue/${i.id}`;
export const browseUrl = (i) => `${SITE}/browse/${i.key}`;

const priorityObj = (name = 'Medium') => {
  const n = PRIORITY_ALIAS[String(name).toLowerCase()] || Object.keys(PRIORITIES).find((p) => p.toLowerCase() === String(name).toLowerCase()) || 'Medium';
  return { self: `${SITE}/rest/api/2/priority/${PRIORITIES[n]}`, iconUrl: `${SITE}/images/icons/priorities/${n.toLowerCase()}.svg`, name: n, id: PRIORITIES[n] };
};
export const statusObj = (name) => {
  const s = STATUSES[name];
  return { self: `${SITE}/rest/api/2/status/${s.id}`, description: '', name, id: s.id, statusCategory: { self: `${SITE}/rest/api/2/statuscategory/${s.category.id}`, ...s.category } };
};
const typeObj = (name = 'Task') => {
  const n = Object.keys(ISSUE_TYPES).find((t) => t.toLowerCase() === String(name).toLowerCase()) || 'Task';
  return { self: `${SITE}/rest/api/2/issuetype/${ISSUE_TYPES[n]}`, id: ISSUE_TYPES[n], name: n, subtask: n === 'Sub-task', hierarchyLevel: n === 'Epic' ? 1 : 0 };
};

export function buildIssue(db, a, forcedKey, created) {
  const project = (a.project_key || a.project || DEFAULT_PROJECT).toUpperCase();
  const num = db.next[project] || 1;
  if (!forcedKey) db.next[project] = num + 1;
  const id = String(db.nextId++);
  const key = forcedKey || `${project}-${num}`;
  const ts = created || jiraTime();
  const reporter = user(a.reporter) || CURRENT_USER;
  return {
    id, key, self: `${SITE}/rest/api/2/issue/${id}`,
    fields: {
      summary: a.summary,
      description: a.description || null,
      issuetype: typeObj(a.issue_type || a.issuetype),
      project: { self: `${SITE}/rest/api/2/project/10000`, id: '10000', key: project, name: PROJECT_NAMES[project] || `${project} project`, projectTypeKey: 'software' },
      status: statusObj('To Do'),
      priority: priorityObj(a.priority),
      resolution: null, resolutiondate: null,
      assignee: user(a.assignee), reporter, creator: reporter,
      labels: a.labels || [], components: (a.components || []).map((c, n) => ({ id: String(10000 + n), name: c })),
      fixVersions: [], versions: [], duedate: a.duedate || null, environment: a.environment || null,
      created: ts, updated: ts, lastViewed: null,
      comment: { comments: [], self: `${SITE}/rest/api/2/issue/${id}/comment`, maxResults: 0, total: 0, startAt: 0 },
      worklog: { startAt: 0, maxResults: 20, total: 0, worklogs: [] },
      issuelinks: [], subtasks: [], attachment: [],
      watches: { self: `${SITE}/rest/api/2/issue/${key}/watchers`, watchCount: 1, isWatching: true, watchers: [reporter] },
      votes: { self: `${SITE}/rest/api/2/issue/${key}/votes`, votes: 0, hasVoted: false },
      timetracking: {},
    },
    changelog: { startAt: 0, maxResults: 0, total: 0, histories: [] },
  };
}

export function touch(i, items = []) {
  const ts = jiraTime();
  i.fields.updated = ts;
  if (items.length) {
    i.changelog.histories.push({ id: String(Date.now() % 1e9), author: CURRENT_USER, created: ts, items });
    i.changelog.total = i.changelog.histories.length;
    i.changelog.maxResults = i.changelog.total;
  }
}

export function find(db, key) {
  const i = db.issues.find((x) => x.key.toLowerCase() === String(key).toLowerCase() || x.id === String(key));
  if (!i) throw new Error(`Issue does not exist or you do not have permission to see it: ${key}`);
  return i;
}

// ---- JQL ----
export class JqlError extends Error {}

// Linear-time scanner: quoted strings, two-char operators, punctuation, bare words.
function tokenize(q) {
  const toks = [];
  const n = q.length;
  let i = 0;
  const isWordEnd = (c) => /[\s()=~<>,!"']/.test(c);
  while (i < n) {
    const c = q[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < n && q[j] !== c) j += q[j] === '\\' ? 2 : 1;
      if (j < n) { toks.push(q.slice(i, j + 1)); i = j + 1; } else break; // unterminated quote: ignore the rest
      continue;
    }
    const two = q.slice(i, i + 2);
    if (['!=', '!~', '>=', '<='].includes(two)) { toks.push(two); i += 2; continue; }
    if ('()=~<>,'.includes(c)) { toks.push(c); i++; continue; }
    if (c === '!') { i++; continue; }
    let j = i;
    while (j < n && !isWordEnd(q[j])) j++;
    toks.push(q.slice(i, j)); i = j;
  }
  return toks;
}
const unq = (t) => (/^["']/.test(t) ? t.slice(1, -1).replace(/\\(.)/g, '$1') : t);

function fieldValue(i, f) {
  const x = i.fields;
  switch (f.toLowerCase()) {
    case 'project': return [x.project.key, x.project.name];
    case 'key': case 'issuekey': return [i.key];
    case 'id': return [i.id];
    case 'status': return [x.status.name];
    case 'statuscategory': return [x.status.statusCategory.name, x.status.statusCategory.key];
    case 'priority': return [x.priority.name];
    case 'issuetype': case 'type': return [x.issuetype.name];
    case 'assignee': return x.assignee ? [x.assignee.displayName, x.assignee.emailAddress, x.assignee.accountId] : [];
    case 'reporter': case 'creator': return [x.reporter.displayName, x.reporter.emailAddress, x.reporter.accountId];
    case 'labels': case 'label': return x.labels;
    case 'component': case 'components': return x.components.map((c) => c.name);
    case 'resolution': return x.resolution ? [x.resolution.name] : [];
    case 'summary': return [x.summary];
    case 'description': return x.description ? [x.description] : [];
    case 'environment': return x.environment ? [x.environment] : [];
    case 'comment': return x.comment.comments.map((c) => c.body);
    case 'created': case 'updated': case 'resolutiondate': case 'duedate': return x[f.toLowerCase()] ? [x[f.toLowerCase()]] : [];
    case 'text': return [i.key, x.summary, x.description || '', x.environment || '', ...x.comment.comments.map((c) => c.body)];
    default: throw new JqlError(`Field '${f}' does not exist or you do not have permission to view it.`);
  }
}

function parseDate(v) {
  if (/^-?\d+[mhdw]$/i.test(v)) {
    const n = parseInt(v, 10); const u = v.slice(-1).toLowerCase();
    return Date.now() + n * { m: 6e4, h: 36e5, d: 864e5, w: 6048e5 }[u];
  }
  const t = Date.parse(v.replace(/([+-]\d{2})(\d{2})$/, '$1:$2'));
  return Number.isNaN(t) ? null : t;
}

export function parseJql(jql = '') {
  const toks = tokenize(jql);
  let p = 0;
  const peek = () => toks[p];
  const kw = (w) => peek() && peek().toLowerCase() === w;
  const orderAt = () => kw('order') && toks[p + 1]?.toLowerCase() === 'by';

  function orExpr() { let l = andExpr(); while (kw('or')) { p++; const r = andExpr(); const a = l; l = (i) => a(i) || r(i); } return l; }
  function andExpr() { let l = notExpr(); while (kw('and')) { p++; const r = notExpr(); const a = l; l = (i) => a(i) && r(i); } return l; }
  function notExpr() { if (kw('not')) { p++; const e = notExpr(); return (i) => !e(i); } return primary(); }
  function primary() {
    if (peek() === '(') { p++; const e = orExpr(); if (peek() !== ')') throw new JqlError("Error in the JQL Query: expecting ')'"); p++; return e; }
    const field = unq(toks[p++] || '');
    if (!field) throw new JqlError('Error in the JQL Query: unexpected end of query');
    let op = toks[p++]?.toLowerCase();
    if (op === 'not') op = `not ${toks[p++]?.toLowerCase()}`;
    if (op === 'is') { const neg = kw('not'); if (neg) p++; p++; /* EMPTY|NULL */ return (i) => (fieldValue(i, field).length === 0) !== neg; }
    let vals;
    if (op === 'in' || op === 'not in') {
      p++; vals = [];
      while (peek() !== ')') { if (peek() === ',') { p++; continue; } if (p >= toks.length) throw new JqlError("Error in the JQL Query: expecting ')'"); vals.push(unq(toks[p++])); }
      p++;
    } else vals = [unq(toks[p++] ?? '')];
    const lc = (s) => String(s).toLowerCase();
    return (i) => {
      const fv = fieldValue(i, field);
      const hit = (v) => fv.some((x) => lc(x) === lc(v));
      switch (op) {
        case '=': return hit(vals[0]);
        case '!=': return !hit(vals[0]);
        case 'in': return vals.some(hit);
        case 'not in': return !vals.some(hit);
        case '~': return fv.some((x) => lc(x).includes(lc(vals[0].replace(/[*?]/g, ''))));
        case '!~': return !fv.some((x) => lc(x).includes(lc(vals[0])));
        case '>': case '<': case '>=': case '<=': {
          const want = parseDate(vals[0]); const have = fv[0] && parseDate(fv[0]);
          if (want == null || have == null) return false;
          return { '>': have > want, '<': have < want, '>=': have >= want, '<=': have <= want }[op];
        }
        default: throw new JqlError(`Error in the JQL Query: unsupported operator '${op}'`);
      }
    };
  }

  const pred = toks.length && !orderAt() ? orExpr() : () => true;
  const order = [];
  if (orderAt()) {
    p += 2;
    while (p < toks.length) {
      const f = unq(toks[p++]); let dir = 'asc';
      if (kw('asc') || kw('desc')) dir = toks[p++].toLowerCase();
      order.push([f, dir]);
      if (peek() === ',') p++;
    }
  }
  if (p < toks.length && !order.length) throw new JqlError(`Error in the JQL Query: unexpected '${toks[p]}'`);
  return { pred, order };
}

export function searchJql(db, jql, max = 50, start = 0) {
  const { pred, order } = parseJql(jql);
  let hits = db.issues.filter(pred);
  const [[f, dir] = []] = order;
  if (f) hits = hits.sort((a, b) => String(fieldValue(a, f)[0] ?? '').localeCompare(String(fieldValue(b, f)[0] ?? '')) * (dir === 'desc' ? -1 : 1));
  else hits = hits.sort((a, b) => b.fields.updated.localeCompare(a.fields.updated));
  return { total: hits.length, startAt: start, maxResults: max, issues: hits.slice(start, start + max) };
}
