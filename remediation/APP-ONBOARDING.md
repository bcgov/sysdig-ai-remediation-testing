# Onboarding an application to the remediation gate

The remediation workflow is run by each application's own developers, so the gate configuration lives **in the application's repository**. The runner (`remediation/gate/gate.mjs`) is generic and shared; it never changes per app. What changes is a small config and, optionally, probe scripts that the app team owns, reviews and versions with their code.

## What goes where

| Piece | Where | Owner |
|---|---|---|
| Runner `gate.mjs`, `verify-patch.ps1`, `jira-followup.mjs` | This repo (clone it, or copy `remediation/` into a shared tools location) | Remediation workflow maintainers |
| `.remediation/gate.json` | App repo | App team |
| `.remediation/*.py` / `*.mjs` probe scripts (optional) | App repo | App team |
| `.remediation/baseline.json`, `gate-result.json` | App repo, **gitignored** (generated) | Generated |

Add to the app's `.gitignore`:

```
.remediation/baseline.json
.remediation/gate-result.json
```

## One-time setup (per app)

1. Copy `remediation/templates/gate.json` to `<app-repo>\.remediation\gate.json`.
2. Fill in `app`, `namespace`, `deployment`, and `access` (how to reach the app: an `oc port-forward` target, or a base URL). Keep secrets out of the file: use `${ENV_NAME}` and set the variable in your shell.
3. Add checks (below). Start small, with 5 to 10 checks that cover the app's critical paths.
4. Prove it is stable: run `save` on the healthy, unpatched app, then run `compare` twice. Both must pass.
5. Prove it can fail: break something on purpose in a dev namespace (for example `oc scale deploy/<dependency> --replicas=0`) and confirm `compare` reports a regression. Restore it afterwards. A gate that cannot fail is worthless.
6. Fill in the `build` section: per component, the `context` folder, the `dockerfile` name (relative to the context, or to the optional `overlay` copied on top), and `ci.stripFromPrefix` if the Dockerfile's base image comes from an internal registry that hosted runners cannot reach. The Dockerfile name is not always `Dockerfile` (tfrs uses `Dockerfile-Openshift`), so never guess it. `remediation/build-stage.mjs` reads this section, and both local builds and the PR check use it. It fails fast and names the field to fix if a path is wrong.
7. Open a throwaway PR and confirm the PR check is green before using the app for a real remediation. A workflow that has never run is untested.
8. Commit `.remediation/gate.json` and probes.

A worked example is in `remediation/examples/tfrs/.remediation/`.

## Check types

| Type | Use it for | Notes |
|---|---|---|
| `http` | An API endpoint or page | Compares status and response **shape** (field names and types, not row counts). Add `assert` entries for values you know must hold: `{"path":"a.b","equals":1}`, `{"path":"items","contains":"x","field":"name"}`, `{"path":"x","exists":true}`. Set `"shape": false` for non-JSON pages. |
| `flow` | A write path | Ordered `steps` (create, then read back). `{{unique}}` is a fresh value per run. `cleanup` runs in the deployment's pod even if a step fails. |
| `tcp` | A dependency (database, cache, queue, storage) | Checked from inside the app's pod, so it uses the same network path as the app. |
| `exec` | Anything runnable in the pod | For example the app's own test suite or a management command. Pass means exit code 0 (or `expectExit`) and optional `expectMatch` regex. This is the strongest signal when the app has tests. |
| `script` | App-specific probes too awkward for config | Your script prints `key=value` lines; each becomes a checked result. Runs in the pod by default (script is piped to `command`), or on your machine with `"runIn": "local"`. A value containing `FAIL`, `DOWN`, `PENDING` or `MISMATCH` is a failure. |
| `rollout` | Deployment is fully ready | Run it first. |

## Choosing good checks

Cover, in this order:
1. **The deployment is healthy** (`rollout`, health endpoint).
2. **Critical user flows**: the 3 to 5 things the app exists to do. Prefer a real read and a real write.
3. **Dependencies the patch could break**: database, cache, queue, object storage, email, auth.
4. **The app's own tests**, if it has them, through `exec`.
5. **A few value assertions** on known data, so a response with the right shape but wrong content fails.

Patches that upgrade a library should have a check that exercises that library. For example, a JWT library upgrade needs an authenticated request.

## Limits (state these to reviewers)

- The gate only catches what it probes. Passing means "the probed behaviour is unchanged", not "nothing broke".
- Shape comparison does not detect wrong values unless you add `assert` entries.
- Apps without an HTTP surface (batch jobs, workers) need `exec` or `script` checks.
- Passing the gate does not show the CVE is fixed. Only the Sysdig re-scan does. Closing requires both.
- If an app has no gate, `verify-patch.ps1` records `NOT_CONFIGURED` and the Jira comment says behaviour was not tested; the workflow never auto-closes such a ticket.

## Running it (from the app repo root)

```powershell
$R = '<path-to>\remediation'
powershell -File $R\verify-patch.ps1 -Save                              # before patching, healthy app
# ... patch, merge, rebuild, deploy ...
powershell -File $R\verify-patch.ps1 -Ticket PROJ-123 -Package PyJWT -Image <image-name>
# then the Sysdig re-scan, then:
node $R\jira-followup.mjs --ticket PROJ-123 --pr <url> --commit <sha> --cve <CVE-ID> --rescan clean
```

`verify-patch.ps1` exits 0 on PASSED, 1 on a regression, 3 when no gate is configured.

## Promoting through environments

If the app has dev, test and prod namespaces, `remediation\promote.ps1` moves one image digest dev to test to prod, running the gate in each (a fresh per-environment baseline is saved first, and the previous image is restored on failure). Prod needs `-ApprovedBy`. `promote.ps1` currently allows only the `c9ba43-*` klab namespaces; adapt its `$base` and host check for another app. Deploys run from a developer's machine with their own `oc` login; CI holds no cluster credentials. See `WORKFLOW.md`.
