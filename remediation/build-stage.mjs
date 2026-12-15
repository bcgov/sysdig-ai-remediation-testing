#!/usr/bin/env node
// Stages one component's build context from the app's .remediation/gate.json `build` section, so local
// builds (openshift-sandbox/build.ps1) and CI (pr-checks.yml) use the same context, overlay and Dockerfile.
// Usage: node build-stage.mjs --config <gate.json> --component <name> --out <dir> [--root <repo-root>] [--ci]
// Prints the staged Dockerfile path on stdout.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function stageBuild(cfg, component, out, root, { ci = false } = {}) {
  const spec = cfg.build?.[component];
  if (!spec) throw new Error(`gate.json has no build.${component}; add { "context", "dockerfile" } for it`);
  for (const k of ['context', 'dockerfile']) {
    if (!spec[k]) throw new Error(`build.${component}.${k} is required in gate.json`);
  }
  const ctx = path.resolve(root, spec.context);
  if (!fs.existsSync(ctx)) throw new Error(`build.${component}.context not found: ${spec.context}`);
  fs.rmSync(out, { recursive: true, force: true });
  fs.cpSync(ctx, out, { recursive: true });
  if (spec.overlay) {
    const ov = path.resolve(root, spec.overlay);
    if (!fs.existsSync(ov)) throw new Error(`build.${component}.overlay not found: ${spec.overlay}`);
    fs.cpSync(ov, out, { recursive: true });
  }
  const dockerfile = path.join(out, spec.dockerfile);
  if (!fs.existsSync(dockerfile)) {
    throw new Error(`build.${component}.dockerfile "${spec.dockerfile}" not found in context "${spec.context}"` +
      (spec.overlay ? ` or overlay "${spec.overlay}"` : '') + '; fix gate.json');
  }
  // Hosted runners cannot reach internal registries; CI-only base image rewrite.
  if (ci && spec.ci?.stripFromPrefix) {
    fs.writeFileSync(dockerfile, fs.readFileSync(dockerfile, 'utf8').split(spec.ci.stripFromPrefix).join(''));
  }
  return dockerfile;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const a = process.argv.slice(2);
  const get = (n) => { const i = a.indexOf(n); return i >= 0 ? a[i + 1] : undefined; };
  try {
    const cfgPath = get('--config');
    const component = get('--component');
    const out = get('--out');
    if (!cfgPath || !component || !out) throw new Error('usage: --config <gate.json> --component <name> --out <dir> [--root <dir>] [--ci]');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    process.stdout.write(stageBuild(cfg, component, path.resolve(out), path.resolve(get('--root') || '.'), { ci: a.includes('--ci') }) + '\n');
  } catch (e) {
    console.error(`build-stage: ${e.message}`);
    process.exit(1);
  }
}
