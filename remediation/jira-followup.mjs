#!/usr/bin/env node
// Posts the post-patch "resolve" follow-up to a real Jira ticket (Cloud or Data Center, REST v2).
// Reads remediation/gate-result.json (written by verify-patch.ps1). Safe by default: it only
// moves the ticket to Done when the regression gate PASSED and Sysdig re-scan is confirmed clean.
//
// Env: JIRA_BASE_URL (https://yoursite.atlassian.net), and either
//      JIRA_EMAIL + JIRA_API_TOKEN (Cloud basic auth) or JIRA_PAT (Data Center bearer token).
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const MARKER = 'crow-remediation-followup';

export function parseArgs(argv) {
  const o = { stage: 'resolved', transition: 'Done', rescan: 'not-checked', gate: path.join(process.cwd(), '.remediation', 'gate-result.json') };
  const flags = new Set(['dry-run', 'force']);
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i].replace(/^--/, '');
    if (flags.has(k)) o[k === 'dry-run' ? 'dryRun' : k] = true;
    else o[k] = argv[++i];
  }
  return o;
}

export function buildStageNote(o) {
  if (!o.pr) throw new Error('--pr is required for --stage opened|merged.');
  const opened = o.stage === 'opened';
  const lines = [
    `h3. Remediation PR ${opened ? 'opened' : 'merged'}`,
    `* Pull request: ${o.pr}`,
    o.commit ? `* Merge commit: ${o.commit}` : null,
    o.cve ? `* CVE: ${o.cve}` : null,
    '',
    opened ? 'Awaiting review. Moving to In Review.' : 'Merged. Rebuild and deploy, then run verify-patch.ps1 and the Sysdig re-scan before closing.',
    '',
    `{color:#97a0af}[${MARKER}:${o.stage}:${o.pr}]{color}`,
  ];
  return { comment: lines.filter((l) => l !== null).join('\n'), resolve: false, passed: false, moveTo: opened ? 'In Review' : null };
}

// Evidence must belong to this ticket and be recent; checked whenever the caller names a ticket.
export function evidenceProblems(gate, o, now = Date.now()) {
  if (!o.ticket) return [];
  const problems = [];
  if (gate.ticket !== o.ticket) problems.push(`gate result is for ticket ${gate.ticket || '(none)'}, not ${o.ticket}`);
  const maxH = Number(o.maxAgeHours || o['max-age-hours'] || 24);
  const age = (now - Date.parse(gate.checkedAt)) / 3600000;
  if (!(age >= -0.1 && age <= maxH)) problems.push(`gate result is stale or undated (checkedAt ${gate.checkedAt}, max ${maxH}h)`);
  return problems;
}

export function buildFollowup(gate, o) {
  const problems = evidenceProblems(gate, o);
  if (problems.length) {
    return {
      comment: [
        'h3. Remediation follow-up: evidence rejected',
        ...problems.map((p) => `* ${p}`),
        '',
        'Not closing. Re-run the gate with --ticket for this ticket and try again.',
        '',
        `{color:#97a0af}[${MARKER}:rejected:${o.ticket}:${gate.checkedAt}]{color}`,
      ].join('\n'),
      resolve: false, passed: false,
    };
  }
  if (gate.regressionGate === 'NOT_CONFIGURED') {
    const clean = o.rescan === 'clean';
    return {
      comment: [
        `h3. Remediation follow-up: ${clean ? 'CVE fix confirmed, app behaviour NOT tested' : 'patched, awaiting verification'}`,
        o.pr ? `* Pull request: ${o.pr}` : null,
        o.commit ? `* Merge commit: ${o.commit}` : null,
        `* Regression gate: *NOT CONFIGURED* for this app, so behaviour was not automatically tested`,
        `* Sysdig re-scan: *${o.rescan}*`,
        '',
        'Closing requires a human to confirm the app still works (use --force after manual verification).',
        '',
        `{color:#97a0af}[${MARKER}:not-configured:${o.rescan}:${o.pr || ''}]{color}`,
      ].filter((l) => l !== null).join('\n'),
      resolve: false, passed: o.rescan === 'clean',
    };
  }
  const passed = gate.regressionGate === 'PASSED';
  const rescan = o.rescan;
  const resolve = passed && rescan === 'clean';
  const lines = [
    `h3. Remediation follow-up: ${resolve ? 'RESOLVED' : passed ? 'patched, awaiting verification' : 'patch FAILED regression gate'}`,
    `* Package: ${gate.package}${o.cve ? ` (${o.cve})` : ''}`,
    o.pr ? `* Pull request: ${o.pr}` : null,
    o.commit ? `* Merge commit: ${o.commit}` : null,
    `* Deployed image: {{${gate.deployedImage}}}`,
    `* Regression gate: *${gate.regressionGate}* (${gate.checkedAt})`,
    `* Sysdig re-scan: *${rescan}*`,
    '',
    resolve
      ? 'The deployed image no longer reports the CVE and the app matches its pre-patch behaviour. Closing.'
      : !passed
        ? 'Do not close. Roll back to the previous image digest or fix forward, then re-run the gate.'
        : 'Gate passed. Ticket stays open until Sysdig re-scan confirms the CVE is gone.',
    '',
    `{color:#97a0af}[${MARKER}:${gate.deployedImage}:${rescan}]{color}`,
  ];
  return { comment: lines.filter((l) => l !== null).join('\n'), resolve, passed };
}

export function makeClient(env = process.env, fetchImpl = fetch) {
  const base = (env.JIRA_BASE_URL || '').replace(/\/+$/, '');
  if (!base) throw new Error('JIRA_BASE_URL is not set.');
  let auth;
  if (env.JIRA_PAT) auth = `Bearer ${env.JIRA_PAT}`;
  else if (env.JIRA_EMAIL && env.JIRA_API_TOKEN) auth = `Basic ${Buffer.from(`${env.JIRA_EMAIL}:${env.JIRA_API_TOKEN}`).toString('base64')}`;
  else throw new Error('Set JIRA_PAT, or JIRA_EMAIL and JIRA_API_TOKEN.');
  async function call(method, p, body) {
    const res = await fetchImpl(`${base}/rest/api/2${p}`, {
      method,
      headers: { Authorization: auth, Accept: 'application/json', 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`Jira ${method} ${p} -> ${res.status}: ${text.slice(0, 300)}`);
    return text ? JSON.parse(text) : {};
  }
  return { call };
}

export async function applyFollowup(client, key, plan, o) {
  const issue = await client.call('GET', `/issue/${encodeURIComponent(key)}?fields=status,comment`);
  const existing = (issue.fields.comment?.comments || []).some((c) => c.body.includes(`[${MARKER}:`) && c.body.includes(plan.comment.split(`[${MARKER}:`)[1]));
  const result = { key, status: issue.fields.status.name, commented: false, transitioned: null };
  if (!existing) { await client.call('POST', `/issue/${key}/comment`, { body: plan.comment }); result.commented = true; }
  const allowClose = plan.resolve || (o.force && plan.passed);
  const target = plan.moveTo || (allowClose ? o.transition : null);
  if (target && issue.fields.status.name.toLowerCase() !== target.toLowerCase()) {
    const { transitions } = await client.call('GET', `/issue/${key}/transitions`);
    const t = transitions.find((x) => x.name.toLowerCase() === target.toLowerCase() || x.to?.name.toLowerCase() === target.toLowerCase());
    if (!t && plan.moveTo) { result.note = `No "${target}" transition available; commented only.`; return result; }
    if (!t) throw new Error(`No "${target}" transition from ${issue.fields.status.name}. Available: ${transitions.map((x) => x.name).join(', ')}`);
    try {
      await client.call('POST', `/issue/${key}/transitions`, { transition: { id: t.id }, fields: { resolution: { name: 'Done' } } });
    } catch {
      // Some workflows have no resolution field on the transition screen.
      await client.call('POST', `/issue/${key}/transitions`, { transition: { id: t.id } });
    }
    result.transitioned = `${issue.fields.status.name} -> ${t.to?.name || t.name}`;
  }
  return result;
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  if (!o.ticket) throw new Error('Usage: node jira-followup.mjs --ticket KEY [--pr URL] [--commit SHA] [--cve ID] [--stage opened|merged|resolved] [--rescan clean|pending|not-checked] [--transition Done] [--max-age-hours 24] [--gate path] [--dry-run] [--force]');
  if (!['clean', 'pending', 'not-checked'].includes(o.rescan)) throw new Error('--rescan must be clean, pending or not-checked.');
  if (!['opened', 'merged', 'resolved'].includes(o.stage)) throw new Error('--stage must be opened, merged or resolved.');
  const plan = o.stage === 'resolved' ? buildFollowup(JSON.parse(fs.readFileSync(o.gate, 'utf8')), o) : buildStageNote(o);
  if (o.dryRun) { console.log(plan.comment); console.log(`\nWould transition to ${plan.moveTo || o.transition}: ${Boolean(plan.moveTo || plan.resolve || (o.force && plan.passed))}`); return; }
  console.log(JSON.stringify(await applyFollowup(makeClient(), o.ticket, plan, o), null, 2));
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
