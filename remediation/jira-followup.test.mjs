import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { buildFollowup, makeClient, applyFollowup } from './jira-followup.mjs';

const gate = { package: 'PyJWT', deployedImage: 'img@sha256:abc', regressionGate: 'PASSED', checkedAt: 'now' };

function fakeJira(status = 'In Review') {
  const calls = []; const comments = [];
  const srv = http.createServer((req, res) => {
    let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => {
      calls.push(`${req.method} ${req.url}`);
      const send = (o) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(o)); };
      if (req.method === 'GET' && req.url.startsWith('/rest/api/2/issue/T-1?')) return send({ fields: { status: { name: status }, comment: { comments } } });
      if (req.url.endsWith('/comment')) { comments.push(JSON.parse(b)); return send({}); }
      if (req.method === 'GET') return send({ transitions: [{ id: '31', name: 'Done', to: { name: 'Done' } }] });
      res.statusCode = 204; res.end();
    });
  });
  return new Promise((r) => srv.listen(0, () => r({ srv, calls, base: `http://127.0.0.1:${srv.address().port}` })));
}

test('resolves only when gate passed and re-scan clean', async () => {
  assert.equal(buildFollowup(gate, { rescan: 'clean' }).resolve, true);
  assert.equal(buildFollowup(gate, { rescan: 'pending' }).resolve, false);
  assert.equal(buildFollowup({ ...gate, regressionGate: 'FAILED' }, { rescan: 'clean' }).resolve, false);
});

test('evidence for another ticket or stale evidence is rejected and never closes', () => {
  const fresh = { ...gate, ticket: 'T-1', checkedAt: new Date().toISOString() };
  assert.equal(buildFollowup(fresh, { ticket: 'T-1', rescan: 'clean' }).resolve, true);
  const other = buildFollowup(fresh, { ticket: 'T-2', rescan: 'clean', force: true });
  assert.equal(other.resolve, false);
  assert.equal(other.passed, false);
  const old = { ...fresh, checkedAt: new Date(Date.now() - 48 * 3600000).toISOString() };
  assert.equal(buildFollowup(old, { ticket: 'T-1', rescan: 'clean' }).resolve, false);
  assert.equal(buildFollowup(old, { ticket: 'T-1', rescan: 'clean', maxAgeHours: '72' }).resolve, true);
});

test('no gate configured never auto-resolves', async () => {
  const g = { regressionGate: 'NOT_CONFIGURED' };
  const plan = buildFollowup(g, { rescan: 'clean' });
  assert.equal(plan.resolve, false);
  assert.match(plan.comment, /NOT CONFIGURED/);
});

test('comments, transitions, and is idempotent', async () => {
  const { srv, calls, base } = await fakeJira();
  const client = makeClient({ JIRA_BASE_URL: base, JIRA_PAT: 'x' });
  const o = { rescan: 'clean', transition: 'Done' };
  const plan = buildFollowup(gate, o);
  const first = await applyFollowup(client, 'T-1', plan, o);
  assert.equal(first.commented, true);
  assert.equal(first.transitioned, 'In Review -> Done');
  const second = await applyFollowup(client, 'T-1', plan, o);
  assert.equal(second.commented, false);
  srv.close();
  assert.ok(calls.some((c) => c === 'POST /rest/api/2/issue/T-1/transitions'));
});

test('no transition when re-scan pending', async () => {
  const { srv, calls, base } = await fakeJira();
  const o = { rescan: 'pending', transition: 'Done' };
  const r = await applyFollowup(makeClient({ JIRA_BASE_URL: base, JIRA_PAT: 'x' }), 'T-1', buildFollowup(gate, o), o);
  srv.close();
  assert.equal(r.transitioned, null);
  assert.ok(!calls.some((c) => c.includes('/transitions')));
});
