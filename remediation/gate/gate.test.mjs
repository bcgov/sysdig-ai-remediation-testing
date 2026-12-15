import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { validateConfig, expandEnv, shapeOf, runAssertions, parseKv, compare, makeContext, runAll, applyNamespaceOverride } from './gate.mjs';

const base = { app: 'a', namespace: 'ns', deployment: 'd' };

test('config validation reports problems', () => {
  assert.throws(() => validateConfig({ ...base, checks: [] }), /non-empty/);
  assert.throws(() => validateConfig({ ...base, checks: [{ name: 'x', type: 'nope' }] }), /type must be/);
  assert.throws(() => validateConfig({ ...base, checks: [{ name: 'x', type: 'http', path: '/' }] }), /baseUrl/);
  assert.throws(() => validateConfig({ ...base, checks: [{ name: 'x', type: 'tcp' }, { name: 'x', type: 'tcp' }] }), /duplicate/);
});

test('env expansion and missing env', () => {
  assert.equal(expandEnv({ a: 'Bearer ${T}' }, { T: 'z' }).a, 'Bearer z');
  assert.throws(() => expandEnv('${NOPE}', {}), /NOPE/);
});

test('shape ignores list length and values', () => {
  assert.equal(shapeOf([{ b: 1, a: 2 }, { c: 1 }]), 'list:{a,b}');
  assert.equal(shapeOf([{ b: 1, a: 2 }]), shapeOf([{ b: 9, a: 9 }, { b: 1, a: 1 }]));
});

test('assertions', () => {
  const j = { items: [{ name: 'x' }], n: 3 };
  assert.deepEqual(runAssertions(j, [{ path: 'n', equals: 3 }, { path: 'items', contains: 'x', field: 'name' }, { path: 'zz', exists: false }]), []);
  assert.equal(runAssertions(j, [{ path: 'n', equals: 4 }]).length, 1);
});

test('GATE_NAMESPACE may only select another stage of the same app', () => {
  assert.equal(applyNamespaceOverride({ namespace: 'c9ba43-dev' }, 'c9ba43-prod').namespace, 'c9ba43-prod');
  assert.equal(applyNamespaceOverride({ namespace: 'c9ba43-dev' }, undefined).namespace, 'c9ba43-dev');
  assert.throws(() => applyNamespaceOverride({ namespace: 'c9ba43-dev' }, '0ab226-prod'));
  assert.throws(() => applyNamespaceOverride({ namespace: 'c9ba43-dev' }, 'c9ba43-prod-evil'));
  assert.throws(() => applyNamespaceOverride({ namespace: 'myapp' }, 'other-dev'));
});

test('parseKv', () => assert.deepEqual(parseKv('a=1\nnoise\nb=x y\n'), { a: '1', b: 'x y' }));

test('compare flags regressions but not new healthy checks', () => {
  const b = { results: { a: { value: '200 list', ok: true }, b: { value: 'up', ok: true } } };
  assert.deepEqual(compare(b, { a: { value: '200 list', ok: true }, b: { value: 'up', ok: true }, c: { value: 'x', ok: true } }), []);
  assert.equal(compare(b, { a: { value: '200 {x}', ok: true }, b: { value: 'up', ok: true } }).length, 1);
  assert.equal(compare(b, { a: { value: '200 list', ok: true } }).length, 1);
  assert.equal(compare(b, { a: { value: '200 list', ok: true }, b: { value: 'DOWN', ok: false } }).length, 1);
  assert.equal(compare(b, { a: { value: '200 list', ok: true }, b: { value: 'up', ok: true }, c: { value: 'FAIL', ok: false } }).length, 1);
});

test('runs http, flow, tcp, script and rollout through stubs', async () => {
  const orgs = [];
  const srv = http.createServer((req, res) => {
    let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.method === 'POST') { orgs.push(JSON.parse(b)); res.statusCode = 201; return res.end('{}'); }
      res.end(JSON.stringify(req.url === '/api/orgs' ? orgs : { ok: true }));
    });
  });
  await new Promise((r) => srv.listen(0, r));
  const cfg = validateConfig({
    ...base,
    access: { baseUrl: `http://127.0.0.1:${srv.address().port}` },
    checks: [
      { name: 'h', type: 'http', path: '/x', assert: [{ path: 'ok', equals: true }] },
      { name: 'f', type: 'flow', steps: [{ method: 'POST', path: '/api/orgs', body: { name: '{{unique}}' }, expectStatus: 201 }, { path: '/api/orgs', assert: [{ path: '', contains: '{{unique}}', field: 'name' }] }], cleanup: 'echo clean' },
      { name: 't', type: 'tcp', host: 'db', port: 1 },
      { name: 'r', type: 'rollout' },
    ],
  });
  const calls = [];
  const oc = async (args) => {
    calls.push(args.join(' '));
    if (args[0] === 'get' && args.includes('json')) return { code: 0, stdout: JSON.stringify({ spec: { replicas: 1 }, status: { readyReplicas: 1 } }), stderr: '' };
    return { code: 0, stdout: '', stderr: '' };
  };
  const res = await runAll(cfg, makeContext(cfg, { oc }));
  srv.close();
  assert.deepEqual(Object.fromEntries(Object.entries(res).map(([k, v]) => [k, v.ok])), { h: true, f: true, t: true, r: true });
  assert.ok(calls.some((c) => c.includes('echo clean')));
  const down = await runAll({ ...cfg, checks: [cfg.checks[2]] }, makeContext(cfg, { oc: async () => ({ code: 1, stdout: '', stderr: '' }) }));
  assert.equal(down.t.ok, false);
});
