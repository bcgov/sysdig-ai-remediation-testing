#!/usr/bin/env node
// Read-only Jira-style web UI + REST GET endpoints: node ui.mjs -> http://localhost:8099
import http from 'node:http';
import { STATUSES, SITE, load, searchJql, JqlError } from './store.mjs';
const safeMsg = (e) => (e instanceof JqlError ? e.message : 'The query could not be processed.');

const port = Number(process.env.MOCK_JIRA_PORT || 8099);
const esc = (s = '') => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const PCOL = { Highest: '#d04437', High: '#f15c75', Medium: '#f6a623', Low: '#2a8735', Lowest: '#57a55a' };
const SCOL = { new: '#42526e', indeterminate: '#0052cc', done: '#00875a' };
const when = (t) => (t ? esc(t.replace('T', ' ').replace(/\.\d+/, '')) : '-');

function wiki(text = '') {
  const out = []; let rows = [];
  const flush = () => { if (rows.length) { out.push(`<table>${rows.join('')}</table>`); rows = []; } };
  const inline = (s) => esc(s)
    .replace(/\{noformat\}([\s\S]*?)\{noformat\}/g, '<code>$1</code>')
    .replace(/\{\{([^}]+)\}\}/g, '<code>$1</code>')
    .replace(/\*([^*\s][^*]*?)\*/g, '<b>$1</b>')
    .replace(/_([^_\s][^_]*?)_/g, '<i>$1</i>')
    .replace(/\[([^|\]]+)\|(https?:[^\]]+)\]/g, '<a href="$2">$1</a>');
  for (const line of (text || '').split('\n')) {
    if (/^\|\|/.test(line)) { rows.push('<tr>' + line.replace(/\|$/, '').split('||').filter(Boolean).map((c) => `<th>${inline(c)}</th>`).join('') + '</tr>'); continue; }
    if (/^\|/.test(line)) { rows.push('<tr>' + line.replace(/^\||\|$/g, '').split('|').map((c) => `<td>${inline(c)}</td>`).join('') + '</tr>'); continue; }
    flush();
    const h = /^h([1-4])\.\s*(.*)/.exec(line);
    if (h) out.push(`<h${Number(h[1]) + 2}>${inline(h[2])}</h${Number(h[1]) + 2}>`);
    else if (/^[*-]\s/.test(line)) out.push(`<div class="li">• ${inline(line.slice(2))}</div>`);
    else if (line.trim() === '----') out.push('<hr>');
    else if (line.trim()) out.push(`<p>${inline(line)}</p>`);
  }
  flush();
  return out.join('\n');
}

const avatar = (u) => (u ? `<span class="av" title="${esc(u.emailAddress)}">${esc(u.displayName.split(' ').map((w) => w[0]).join('').slice(0, 2).toUpperCase())}</span>${esc(u.displayName)}` : '<span class="meta">Unassigned</span>');
const pri = (p) => `<span class="pri" style="color:${PCOL[p.name] || '#666'}">▲ ${esc(p.name)}</span>`;
const stat = (s) => `<span class="lozenge" style="background:${SCOL[s.statusCategory.key]}">${esc(s.name)}</span>`;

const page = (title, body, q = '') => `<!doctype html><html><head><meta charset="utf-8"><title>${esc(title)}</title>
<meta http-equiv="refresh" content="10"><style>
body{font:14px -apple-system,Segoe UI,sans-serif;margin:0;background:#fff;color:#172b4d}
nav{background:#0747a6;color:#fff;padding:8px 20px;display:flex;gap:18px;align-items:center}
nav a{color:#fff;text-decoration:none;font-weight:500}nav .logo{font-weight:700}
nav form{margin-left:auto}nav input{width:420px;padding:5px 8px;border-radius:3px;border:0}
main{padding:20px 28px}h1{font-size:24px;margin:6px 0}.meta,.key{color:#6b778c}.key{font-size:12px}
.board{display:flex;gap:10px;align-items:flex-start}.col{background:#f4f5f7;border-radius:3px;flex:1;padding:8px;min-height:240px}
.col h4{font-size:11px;color:#5e6c84;margin:4px}.card{background:#fff;border-radius:3px;padding:8px;margin:6px 0;box-shadow:0 1px 1px #091e4240}
.card a{color:#172b4d;text-decoration:none}.lozenge{color:#fff;border-radius:3px;padding:2px 6px;font-size:11px;font-weight:700;text-transform:uppercase}
.av{display:inline-block;background:#0052cc;color:#fff;border-radius:50%;width:22px;height:22px;line-height:22px;text-align:center;font-size:10px;margin-right:6px}
.issue{display:flex;gap:32px}.left{flex:1;min-width:0}.right{width:300px;border:1px solid #dfe1e6;border-radius:3px;padding:12px;align-self:flex-start}
.right dt{font-size:11px;color:#6b778c;font-weight:700;margin-top:10px;text-transform:uppercase}.right dd{margin:2px 0}
table{border-collapse:collapse;margin:8px 0;width:100%}th,td{border:1px solid #c1c7d0;padding:4px 8px;text-align:left;vertical-align:top}th{background:#f4f5f7}
code{background:#f4f5f7;padding:1px 4px;word-break:break-all}.li{margin:3px 0}.label{background:#dfe1e6;border-radius:3px;padding:1px 6px;font-size:12px;margin-right:4px}
.cm{border-top:1px solid #dfe1e6;padding:8px 0}.tabs a{margin-right:14px;color:#0052cc;text-decoration:none}
.list td a{color:#0052cc;text-decoration:none}
</style></head><body><nav><a class="logo" href="/">Jira (mock)</a><a href="/">Board</a><a href="/issues">Issues</a>
<form action="/issues"><input name="jql" value="${esc(q)}" placeholder='JQL e.g. project = TFRS AND status != Done ORDER BY updated DESC'></form></nav><main>${body}</main></body></html>`;

function board(db) {
  const cols = Object.keys(STATUSES).map((c) => {
    const cards = db.issues.filter((i) => i.fields.status.name === c).map((i) =>
      `<div class="card"><a href="/browse/${esc(i.key)}">${esc(i.fields.summary)}</a><br>${pri(i.fields.priority)} <span class="key">${esc(i.key)}</span> ${i.fields.assignee ? avatar(i.fields.assignee) : ''}</div>`).join('');
    return `<div class="col"><h4>${esc(c.toUpperCase())}</h4>${cards}</div>`;
  }).join('');
  return page('Board', `<h1>TFRS board</h1><div class="board">${cols}</div>`);
}

function list(db, jql) {
  let r;
  try { r = searchJql(db, jql, 100); } catch (e) { return page('Issues', `<h1>Issues</h1><p style="color:#bf2600">${esc(safeMsg(e))}</p>`, jql); }
  const rows = r.issues.map((i) => `<tr><td>${esc(i.fields.issuetype.name)}</td><td><a href="/browse/${esc(i.key)}">${esc(i.key)}</a></td><td>${esc(i.fields.summary)}</td><td>${pri(i.fields.priority)}</td><td>${stat(i.fields.status)}</td><td>${avatar(i.fields.assignee)}</td><td>${when(i.fields.updated)}</td></tr>`).join('');
  return page('Issues', `<h1>Issues <span class="meta">(${r.total})</span></h1><table class="list"><tr><th>T</th><th>Key</th><th>Summary</th><th>Priority</th><th>Status</th><th>Assignee</th><th>Updated</th></tr>${rows}</table>`, jql);
}

function detail(i) {
  const f = i.fields;
  const comments = f.comment.comments.map((c) => `<div class="cm"><b>${esc(c.author.displayName)}</b> <span class="meta">${when(c.created)}</span>${wiki(c.body)}</div>`).join('') || '<p class="meta">No comments yet.</p>';
  const history = i.changelog.histories.slice().reverse().map((h) => `<div class="cm"><b>${esc(h.author.displayName)}</b> <span class="meta">${when(h.created)}</span><br>${h.items.map((x) => `${esc(x.field)}: <s>${esc(x.fromString ?? 'None')}</s> → <b>${esc(String(x.toString ?? 'None')).slice(0, 120)}</b>`).join('<br>')}</div>`).join('') || '<p class="meta">No changes yet.</p>';
  const links = f.issuelinks.map((l) => { const o = l.outwardIssue || l.inwardIssue; return `<div>${esc(l.outwardIssue ? l.type.outward : l.type.inward)} <a href="/browse/${esc(o.key)}">${esc(o.key)}</a> ${esc(o.fields.summary)}</div>`; }).join('');
  return page(i.key, `<div class="key">${esc(f.project.name)} / ${esc(i.key)}</div><h1>${esc(f.summary)}</h1>
<div class="issue"><div class="left"><h3>Description</h3>${wiki(f.description)}${links ? `<h3>Linked issues</h3>${links}` : ''}
<h3>Activity</h3><div class="tabs"><b>Comments</b> (${f.comment.total})</div>${comments}
<h3>History</h3>${history}</div>
<dl class="right"><dt>Status</dt><dd>${stat(f.status)}</dd><dt>Resolution</dt><dd>${esc(f.resolution?.name || 'Unresolved')}</dd>
<dt>Type</dt><dd>${esc(f.issuetype.name)}</dd><dt>Priority</dt><dd>${pri(f.priority)}</dd>
<dt>Assignee</dt><dd>${avatar(f.assignee)}</dd><dt>Reporter</dt><dd>${avatar(f.reporter)}</dd>
<dt>Labels</dt><dd>${f.labels.map((l) => `<span class="label">${esc(l)}</span>`).join('') || '<span class="meta">None</span>'}</dd>
<dt>Components</dt><dd>${f.components.map((c) => esc(c.name)).join(', ') || '<span class="meta">None</span>'}</dd>
<dt>Watchers</dt><dd>${f.watches.watchCount}</dd><dt>Created</dt><dd>${when(f.created)}</dd><dt>Updated</dt><dd>${when(f.updated)}</dd>
<dt>Resolved</dt><dd>${when(f.resolutiondate)}</dd><dt>ID</dt><dd class="meta">${esc(i.id)}</dd></dl></div>`);
}

http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const db = load();
  const html = (code, body) => { res.writeHead(code, { 'content-type': 'text/html; charset=utf-8' }); res.end(body); };
  const json = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj, null, 2)); };
  const rest = /^\/rest\/api\/2\/issue\/([\w-]+)$/.exec(url.pathname);
  if (rest) {
    const i = db.issues.find((x) => x.key === rest[1] || x.id === rest[1]);
    return i ? json(200, i) : json(404, { errorMessages: ['Issue does not exist or you do not have permission to see it.'], errors: {} });
  }
  if (url.pathname === '/rest/api/2/search') {
    try { return json(200, searchJql(db, url.searchParams.get('jql') || '', 50)); } catch (e) { return json(400, { errorMessages: [safeMsg(e)], errors: {} }); }
  }
  const m = /^\/browse\/([\w-]+)/.exec(url.pathname);
  if (m) { const i = db.issues.find((x) => x.key === m[1]); return i ? html(200, detail(i)) : html(404, page('Not found', '<h1>Issue does not exist</h1>')); }
  if (url.pathname === '/issues') return html(200, list(db, url.searchParams.get('jql') || ''));
  html(200, board(db));
}).listen(port, '127.0.0.1', () => console.log(`Mock Jira UI: http://localhost:${port}  (site URLs: ${SITE})`));
