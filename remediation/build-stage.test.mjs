import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { stageBuild } from './build-stage.mjs';

function repo(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stage-'));
  for (const [f, c] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    fs.writeFileSync(path.join(root, f), c);
  }
  return root;
}
const out = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'out-')), 'stage');

test('overlay supplies the Dockerfile and CI strips the internal registry prefix', () => {
  const root = repo({
    'app/main.py': 'x',
    'ov/Dockerfile-Openshift': 'FROM reg.internal/proxy/python:3.9\n',
  });
  const cfg = { build: { backend: { context: 'app', overlay: 'ov', dockerfile: 'Dockerfile-Openshift', ci: { stripFromPrefix: 'reg.internal/proxy/' } } } };
  const df = stageBuild(cfg, 'backend', out(), root, { ci: true });
  assert.equal(fs.readFileSync(df, 'utf8'), 'FROM python:3.9\n');
  assert.ok(fs.existsSync(path.join(path.dirname(df), 'main.py')));
  const local = stageBuild(cfg, 'backend', out(), root);
  assert.match(fs.readFileSync(local, 'utf8'), /reg\.internal/);
});

test('missing Dockerfile or build section fails with a clear message', () => {
  const root = repo({ 'app/main.py': 'x' });
  assert.throws(() => stageBuild({ build: { backend: { context: 'app', dockerfile: 'Dockerfile' } } }, 'backend', out(), root), /dockerfile "Dockerfile" not found/);
  assert.throws(() => stageBuild({}, 'backend', out(), root), /no build\.backend/);
});
