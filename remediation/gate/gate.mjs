#!/usr/bin/env node
// Config-driven post-patch regression gate. Zero dependencies (Node 18+ and the `oc` CLI).
//
//   node gate.mjs save    --config <app>/.remediation/gate.json
//   node gate.mjs compare --config <app>/.remediation/gate.json [--ticket KEY] [--package NAME]
//
// The runner is generic. What to check lives in the app's own gate.json (and optional probe
// scripts) in the app repo. `save` records a healthy pre-patch baseline; `compare` runs the same
// checks after the patch is deployed and exits 1 on any regression.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const CHECK_TYPES = ['http', 'flow', 'tcp', 'exec', 'script', 'rollout'];

export function expandEnv(v, env = process.env) {
  if (typeof v === 'string') return v.replace(/\$\{(\w+)\}/g, (_, n) => {
    if (env[n] === undefined) throw new Error(`Environment variable ${n} is not set (used in gate config).`);
    return env[n];
  });
  if (Array.isArray(v)) return v.map((x) => expandEnv(x, env));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, expandEnv(x, env)]));
  return v;
}

export function validateConfig(c) {
  const errs = [];
  if (!c.app) errs.push('"app" is required');
  if (!c.namespace) errs.push('"namespace" is required');
  if (!c.deployment) errs.push('"deployment" is required');
  if (!Array.isArray(c.checks) || !c.checks.length) errs.push('"checks" must be a non-empty array');
  const names = new Set();
  for (const k of c.checks || []) {
    if (!k.name) errs.push('every check needs a "name"');
    else if (names.has(k.name)) errs.push(`duplicate check name "${k.name}"`);
    else names.add(k.name);
    if (!CHECK_TYPES.includes(k.type)) errs.push(`check "${k.name}": type must be one of ${CHECK_TYPES.join(', ')}`);
    if (k.type === 'http' && !k.path) errs.push(`check "${k.name}": "path" is required`);
    if (k.type === 'flow' && !Array.isArray(k.steps)) errs.push(`check "${k.name}": "steps" is required`);
    if (['http', 'flow'].includes(k.type) && !c.access?.baseUrl) errs.push('"access.baseUrl" is required for http/flow checks');
  }
  if (errs.length) throw new Error(`Invalid gate config:\n - ${errs.join('\n - ')}`);
  return c;
}

export function shapeOf(o) {
  if (o === null || o === undefined) return 'null';
  if (Array.isArray(o)) return 'list' + (o.length ? ':' + shapeOf(o[0]) : '');
  if (typeof o === 'object') return '{' + Object.keys(o).sort().join(',') + '}';
  return typeof o;
}

const getPath = (o, p) => (p ? p.split('.').reduce((a, k) => (a == null ? undefined : a[k]), o) : o);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

export function runAssertions(json, asserts = []) {
  const failed = [];
  for (const a of asserts) {
    const v = getPath(json, a.path);
    const ok = 'equals' in a ? same(v, a.equals)
      : 'contains' in a ? (Array.isArray(v) ? v.some((x) => same(a.field ? x?.[a.field] : x, a.contains)) : typeof v === 'string' && v.includes(a.contains))
      : 'exists' in a ? (v !== undefined) === a.exists : false;
    if (!ok) failed.push(`assert ${a.path || '(root)'}`);
  }
  return failed;
}

function run(cmd, args, { input, timeoutMs = 120000, shell = false } = {}) {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { shell });
    let stdout = ''; let stderr = '';
    const t = setTimeout(() => p.kill(), timeoutMs);
    p.stdout.on('data', (d) => (stdout += d));
    p.stderr.on('data', (d) => (stderr += d));
    p.on('error', (e) => { clearTimeout(t); resolve({ code: 127, stdout, stderr: e.message }); });
    p.on('close', (code) => { clearTimeout(t); resolve({ code, stdout, stderr }); });
    p.stdin.on('error', () => {});
    p.stdin.end(input);
  });
}

export function parseKv(stdout) {
  const out = {};
  for (const l of stdout.split(/\r?\n/)) { const m = /^(\w+)=(.*)$/.exec(l.trim()); if (m) out[m[1]] = m[2]; }
  return out;
}

const BAD = /\b(FAIL|FAILED|DOWN|PENDING|MISMATCH)\b/;
const sub = (s, vars) => (typeof s === 'string' ? s.replace(/\{\{(\w+)\}\}/g, (_, k) => vars[k] ?? '') : s);
const subDeep = (o, vars) => (o == null ? o : JSON.parse(JSON.stringify(o), (k, v) => sub(v, vars)));

export function makeContext(cfg, { oc = (args, o) => run('oc', args, o), fetchImpl = fetch, configDir = '.' } = {}) {
  const ns = cfg.namespace;
  const target = `deploy/${cfg.deployment}`;
  const headers = cfg.access?.headers || {};
  const base = cfg.access?.baseUrl;
  const timeoutMs = (cfg.timeoutSeconds || 60) * 1000;

  async function http(step, vars = {}) {
    const init = { method: step.method || 'GET', headers: { ...headers, ...(step.headers || {}) }, signal: AbortSignal.timeout(timeoutMs) };
    if (step.body !== undefined) { init.body = JSON.stringify(subDeep(step.body, vars)); init.headers['Content-Type'] = 'application/json'; }
    const r = await fetchImpl(`${base}${sub(step.path, vars)}`, init);
    const text = await r.text();
    let json; try { json = text ? JSON.parse(text) : undefined; } catch { json = undefined; }
    return { status: r.status, json };
  }

  const execIn = (command, o = {}) => oc(['exec', ...(o.input !== undefined ? ['-i'] : []), target, '-n', ns, '--', 'sh', '-c', command], { ...o, timeoutMs });

  const checks = {
    async http(k) {
      const r = await http(k);
      const fails = [];
      if (r.status !== (k.expectStatus ?? 200)) fails.push(`status ${r.status}, expected ${k.expectStatus ?? 200}`);
      fails.push(...runAssertions(r.json, k.assert));
      const shape = k.shape === false ? '' : ` ${shapeOf(r.json)}`;
      return { value: `${r.status}${shape}${fails.length ? ' FAIL ' + fails.join('; ') : ''}`, ok: !fails.length };
    },
    async flow(k) {
      const vars = { unique: `gate-${Math.random().toString(36).slice(2, 10)}` };
      const trail = []; let ok = true;
      try {
        for (const s of k.steps) {
          const r = await http(s, vars);
          const good = r.status === (s.expectStatus ?? 200) && !runAssertions(r.json, subDeep(s.assert, vars)).length;
          trail.push(`${s.method || 'GET'} ${r.status}${good ? '' : ' FAIL'}`);
          if (!good) { ok = false; break; }
        }
      } finally {
        if (k.cleanup) await execIn(sub(k.cleanup, vars), k.cleanupInput === undefined ? {} : { input: sub(k.cleanupInput, vars) });
      }
      return { value: trail.join(' > '), ok };
    },
    async tcp(k) {
      const { host, port } = k;
      const r = await execIn(`(command -v nc >/dev/null 2>&1 && nc -z -w3 ${host} ${port}) || python3 -c "import socket;socket.create_connection(('${host}',${port}),3)" 2>/dev/null || (exec 3<>/dev/tcp/${host}/${port}) 2>/dev/null`);
      return r.code === 0 ? { value: 'up', ok: true } : { value: 'DOWN', ok: false };
    },
    async exec(k) {
      const r = await execIn(k.command);
      const fails = [];
      if (r.code !== (k.expectExit ?? 0)) fails.push(`exit ${r.code}, expected ${k.expectExit ?? 0}`);
      if (k.expectMatch && !new RegExp(k.expectMatch).test(r.stdout)) fails.push('output did not match');
      return { value: fails.length ? `FAIL ${fails.join('; ')}` : `exit=${r.code}`, ok: !fails.length };
    },
    async script(k) {
      const file = path.resolve(configDir, k.file);
      const r = k.runIn === 'local'
        ? await run((k.command || 'node {file}').replace('{file}', `"${file}"`), [], { timeoutMs, shell: true })
        : await execIn(k.command || 'python -', { input: fs.readFileSync(file, 'utf8') });
      const kv = parseKv(r.stdout);
      return { multi: Object.fromEntries(Object.entries(kv).map(([n, v]) => [`${k.name}.${n}`, { value: v, ok: !BAD.test(v) }])), empty: !Object.keys(kv).length };
    },
    async rollout() {
      const r = await oc(['get', target, '-n', ns, '-o', 'json'], { timeoutMs });
      if (r.code !== 0) return { value: `FAIL ${r.stderr.trim().slice(0, 100)}`, ok: false };
      const d = JSON.parse(r.stdout);
      const ready = (d.status.readyReplicas || 0) === (d.spec.replicas ?? 1);
      return { value: ready ? 'ready' : 'FAIL not ready', ok: ready };
    },
  };

  async function image() {
    const r = await oc(['get', target, '-n', ns, '-o', 'jsonpath={.spec.template.spec.containers[0].image}'], { timeoutMs });
    return r.code === 0 ? r.stdout.trim() : 'unknown';
  }
  return { checks, image };
}

export async function runAll(cfg, ctx) {
  const results = {};
  for (const k of cfg.checks) {
    try {
      const r = await ctx.checks[k.type](k);
      if (r.multi) {
        if (r.empty) results[k.name] = { value: 'FAIL no output from script', ok: false };
        Object.assign(results, r.multi);
      } else results[k.name] = { value: r.value, ok: r.ok };
    } catch (e) {
      results[k.name] = { value: `FAIL ${e.message.slice(0, 120)}`, ok: false };
    }
  }
  return results;
}

export function compare(baseline, current) {
  const regressions = [];
  for (const [name, b] of Object.entries(baseline.results)) {
    const c = current[name];
    if (!c) regressions.push(`${name}: missing now (was '${b.value}')`);
    else if (!c.ok) regressions.push(`${name}: FAILED ('${c.value}')`);
    else if (c.value !== b.value) regressions.push(`${name}: was '${b.value}' now '${c.value}'`);
  }
  for (const [name, c] of Object.entries(current)) {
    if (!baseline.results[name] && !c.ok) regressions.push(`${name}: new check FAILED ('${c.value}')`);
  }
  return regressions;
}

async function withAccess(cfg, fn) {
  const pf = cfg.access?.portForward;
  let child;
  const up = async () => { try { return (await fetch(cfg.access.baseUrl, { signal: AbortSignal.timeout(5000) })).status < 500; } catch { return false; } };
  if (pf && !(await up())) {
    child = spawn('oc', ['port-forward', pf.target, `${pf.localPort}:${pf.remotePort}`, '-n', cfg.namespace], { stdio: 'ignore' });
    for (let i = 0; i < 15 && !(await up()); i++) await new Promise((r) => setTimeout(r, 1000));
    if (!(await up())) { child.kill(); throw new Error('App not reachable through port-forward.'); }
  }
  try { return await fn(); } finally { if (child) child.kill(); }
}

export function applyNamespaceOverride(cfg, override) {
  if (!override) return cfg;
  // Override may only pick another stage of the same app: <prefix>-dev|test|prod.
  const prefix = cfg.namespace.replace(/-(dev|test|prod)$/, '');
  if (prefix === cfg.namespace || !new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-(dev|test|prod)$`).test(override)) {
    throw new Error(`GATE_NAMESPACE "${override}" is not a dev/test/prod stage of "${cfg.namespace}".`);
  }
  cfg.namespace = override;
  return cfg;
}

export function loadConfig(file) {
  const cfg = validateConfig(expandEnv(JSON.parse(fs.readFileSync(file, 'utf8'))));
  return applyNamespaceOverride(cfg, process.env.GATE_NAMESPACE);
}

async function main() {
  const [mode, ...rest] = process.argv.slice(2);
  const o = {};
  for (let i = 0; i < rest.length; i += 2) o[rest[i].replace(/^--/, '')] = rest[i + 1];
  if (!['save', 'compare'].includes(mode) || !o.config) throw new Error('Usage: node gate.mjs save|compare --config <path/to/gate.json> [--ticket KEY] [--package NAME]');
  const cfgFile = path.resolve(o.config);
  const dir = path.dirname(cfgFile);
  const cfg = loadConfig(cfgFile);
  const suffix = process.env.GATE_NAMESPACE ? `.${cfg.namespace.split('-').pop()}` : '';
  const baselineFile = path.join(dir, `baseline${suffix}.json`);
  const ctx = makeContext(cfg, { configDir: dir });

  const results = await withAccess(cfg, () => runAll(cfg, ctx));
  const img = await ctx.image();
  for (const [n, r] of Object.entries(results)) console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${n.padEnd(42)} ${r.value}`);

  if (mode === 'save') {
    if (Object.values(results).some((r) => !r.ok)) { console.error('\nBaseline NOT saved: the app must be healthy first.'); process.exit(1); }
    fs.writeFileSync(baselineFile, JSON.stringify({ schema: 1, app: cfg.app, savedAt: new Date().toISOString(), image: img, results }, null, 2));
    console.log(`\nBaseline saved: ${baselineFile}`);
    return;
  }
  if (!fs.existsSync(baselineFile)) throw new Error(`No baseline at ${baselineFile}. Run "save" on the unpatched app first.`);
  const regressions = compare(JSON.parse(fs.readFileSync(baselineFile, 'utf8')), results);
  const out = {
    app: cfg.app, ticket: o.ticket || null, package: o.package || null, namespace: cfg.namespace, deployedImage: img,
    regressionGate: regressions.length ? 'FAILED' : 'PASSED', checkedAt: new Date().toISOString(), regressions,
  };
  const resultJson = JSON.stringify(out, null, 2);
  fs.writeFileSync(path.join(dir, 'gate-result.json'), resultJson);
  // Per-stage copy (e.g. gate-result.dev.json) that promote.ps1 checks before promoting.
  fs.writeFileSync(path.join(dir, `gate-result.${cfg.namespace.split('-').pop()}.json`), resultJson);
  if (regressions.length) { console.log('\nREGRESSIONS:\n - ' + regressions.join('\n - ')); process.exit(1); }
  console.log('\nGate PASSED: no differences from baseline.');
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main().catch((e) => { console.error(e.message); process.exit(2); });
}
