# Agentic remediation workflow (tfrs sandbox, klab `c9ba43-*`)

Scope: klab / `c9ba43-dev`, `-test`, `-prod` only. Never act on `0ab226-prod` (silver cluster).
Every write (PR, ticket, Sysdig job, promotion) needs an explicit human yes. The one exception is `jira-pr-followup.yml`, which reacts to a human opening or merging a PR.

## Flow

```mermaid
flowchart TD
    A["0. Setup (once per session)<br/>oc login · port-forward 18080"] --> B
    B["1. Baseline<br/>verify-patch.ps1 -Save"] --> C
    C["2. Investigate<br/>/sysdig-investigate<br/>rank images, pick tfrs-backend"] --> D
    D["3. Remediate<br/>/sysdig-remediate &lt;image&gt; (ticket: TFRS-n)<br/>dedup · chain analysis · diff · PR + Jira ticket"] --> E
    E{"Human reviews<br/>and merges PR?"}
    E -- no --> X["Ticket stays To Do / In Review"]
    E -- yes --> F["4. Rebuild and deploy<br/>build.ps1 -Component backend"]
    F --> G["5. Regression gate<br/>verify-patch.ps1 (gate.mjs compare)"]
    G -- "exit 1: regression" --> H["Comment on ticket, keep open<br/>roll back to previous digest or fix forward"]
    H --> D
    G -- "exit 0: pass" --> P1["5b. Promote to test<br/>promote.ps1 -To test<br/>(source gate PASSED, same digest, baseline, gate)"]
    P1 -- "fail: auto rollback" --> H
    P1 -- pass --> P2{"Human approval<br/>for prod?"}
    P2 -- no --> X
    P2 -- yes --> P3["5c. Promote to prod<br/>promote.ps1 -To prod -ApprovedBy name"]
    P3 -- "fail: auto rollback" --> H
    P3 -- pass --> I["6. Re-scan proof<br/>wait for Sysdig scan, run printed SysQL<br/>(run_sysql): empty = CVE gone"]
    I -- "still present" --> H
    I -- "gone" --> J["7. Close<br/>jira-followup.mjs -> Done + comment<br/>(image digest, gate result, re-scan result)"]
```

Parallel CI (no cluster credentials): on every PR, `pr-checks.yml` runs the tests and a no-push image build and comments the result. Deploys always use the developer's own `oc` login.

## Who does what

| Stage | Command | Actor | Output |
|-------|---------|-------|--------|
| 0 | `oc login ...`; `oc port-forward svc/tfrs-frontend 18080:8080 -n c9ba43-dev` | You | Cluster access |
| 1 | `powershell -ExecutionPolicy Bypass -File remediation\verify-patch.ps1 -Config remediation\examples\tfrs\.remediation\gate.json -Save` | You | Pre-patch behaviour baseline |
| 2 | `/sysdig-investigate` | Agent + you | Prioritised image, handoff |
| 3 | `/sysdig-remediate <image> (ticket: TFRS-1)`, choose "PR + ticket" | Agent + you (approve diff, ticket) | PR from a branch on the app repo (no fork), ticket updated |
| 4 | Merge the PR, then `powershell -ExecutionPolicy Bypass -File openshift-sandbox\build.ps1 -Component backend` | You | New backend image deployed |
| 5 | `powershell -ExecutionPolicy Bypass -File remediation\verify-patch.ps1 -Config remediation\examples\tfrs\.remediation\gate.json -Ticket TFRS-1 -Package PyJWT` | You | PASS/FAIL, ticket comment text, image digest, SysQL |
| 5b | `powershell -ExecutionPolicy Bypass -File remediation\promote.ps1 -To test -Deployment tfrs-backend -Image tfrs-backend -Ticket TFRS-1 -Config remediation\examples\tfrs\.remediation\gate.json`, then the same with `-To prod -ApprovedBy "Name"` | You | Same digest in test, then prod; gate PASSED in each |
| 6 | Ask the agent: "run the re-scan check for TFRS-1 CVE-xxxx" (uses `run_sysql`) | Agent | Image present and CVE absent = fixed; image absent = not yet assessed |
| 7 | `node remediation\jira-followup.mjs --ticket PROJ-123 --gate remediation\examples\tfrs\.remediation\gate-result.prod.json --pr <url> --commit <sha> --cve <CVE> --rescan clean` | You | Ticket Done with evidence |

## Jira follow-up (stage 7)

`remediation\jira-followup.mjs` posts the post-patch comment (PR, merge commit, image digest, gate result, re-scan status) and moves the ticket to Done through Jira REST v2. It works on Jira Cloud and Data Center and needs no MCP. Ticket creation and the first update still come from `/sysdig-remediate` through your Jira MCP.

```powershell
# Cloud: JIRA_BASE_URL + JIRA_EMAIL + JIRA_API_TOKEN.  Data Center: JIRA_BASE_URL + JIRA_PAT
$env:JIRA_BASE_URL = 'https://yoursite.atlassian.net'
$g = 'remediation\examples\tfrs\.remediation\gate-result.prod.json'
node remediation\jira-followup.mjs --ticket PROJ-123 --gate $g --pr <pr-url> --commit <sha> --cve CVE-xxxx --rescan clean --dry-run   # preview
node remediation\jira-followup.mjs --ticket PROJ-123 --gate $g --pr <pr-url> --commit <sha> --cve CVE-xxxx --rescan clean            # post
```

- Evidence is bound to the ticket: the gate result must have been produced with `--ticket PROJ-123` (`verify-patch.ps1 -Ticket`, `promote.ps1 -Ticket`) and be less than 24 hours old (`--max-age-hours N` to change). Otherwise the script comments "evidence rejected" and never closes, even with `--force`.
- `--stage opened|merged|resolved` (default `resolved`). `opened` comments the PR link and moves the ticket to In Review; `merged` comments the merge commit and a reminder to run the gate and re-scan. Both need only `--pr`.
- `.github\workflows\jira-pr-followup.yml` runs `opened` and `merged` automatically on PR events. It finds the ticket key in the PR title, body or branch name, and stays inactive until the repo variable `JIRA_BASE_URL` and the secrets `JIRA_EMAIL` + `JIRA_API_TOKEN` (or `JIRA_PAT`) are set. It needs a Jira reachable from GitHub runners.
- `--rescan` is `clean`, `pending` or `not-checked` (default). The ticket moves to Done only when the gate PASSED and `--rescan clean`; otherwise it only comments. A failed gate always leaves it open with a "do not close" comment.
- `--transition <name>` overrides the target status (default `Done`); `--force` closes on a passed gate without a clean re-scan.
- Re-running is safe: a comment with the same image digest and re-scan status is not posted twice.
- Tests: `node --test remediation\jira-followup.test.mjs` (uses a fake Jira server; not yet run against a live site).

## Rules the gate enforces

- Done requires both: gate PASSED (stage 5) and CVE absent after re-scan (stage 6).
- A gate FAIL never closes the ticket; the comment records the deployed digest so rollback is exact.
- The gate compares response shapes, not row counts, so seed data changes are not regressions. Add `assert` entries in `gate.json` for values that must hold.
- The gate config lives in each app's repo; see `APP-ONBOARDING.md`.

## Promotion: PR to dev, merge to test, approved prod (hybrid)

GitHub Actions never holds cluster credentials. `.github/workflows/pr-checks.yml` runs the tooling tests and a no-push image build, and comments next steps. Deploys use your own `oc login` (VPN) and the OpenShift MCP:

```
PR opened  -> build.ps1 (c9ba43-dev) -> verify-patch.ps1      # gate-result.dev.json
merged     -> promote.ps1 -To test  -Deployment tfrs-backend -Image tfrs-backend -Ticket KEY
approved   -> promote.ps1 -To prod  -Deployment tfrs-backend -Image tfrs-backend -Ticket KEY -ApprovedBy "Name"
then       -> Sysdig re-scan -> jira-followup.mjs --stage resolved --rescan clean
```

`promote.ps1` moves the same image digest (no rebuild), refuses anything but `c9ba43-dev/-test/-prod` on the klab API host, requires a PASSED source-stage result whose recorded image matches the digest and which is running in the target deployment's own pods, requires `-ApprovedBy` for prod, saves a fresh baseline of the destination before deploying (`baseline.test.json`, `baseline.prod.json`), verifies the image update and rollout, and reverts to the previous image if either or the gate fails (it errors loudly if the rollback itself does not complete). `GATE_NAMESPACE` may only select another dev/test/prod stage of the configured app. One-time setup per environment: `openshift-sandbox\bootstrap-env.ps1 -Namespace c9ba43-test` (and `-prod`) creates random secrets, copies the images, the frontend ConfigMap and an allow-same-namespace NetworkPolicy, and applies the manifest with a DB sequence reset. Test/prod databases are ephemeral like dev: after restarting `tfrs-db`, restart `tfrs-backend` too. Verified end to end on klab: dev gate, then test, then prod, all PASSED. Prod is a sandbox "prod": no Route and mock auth, same as dev. Push the fix branch to the upstream repo (not a fork) so `pr-checks.yml` can comment; `/sysdig-remediate` forks by default, so tell it to branch directly on the repo and open the PR with `gh pr create`.

## Remediate any application with an agent (start here)

You own an application running on OpenShift and want a Copilot agent to find its vulnerable images, fix one, and roll the fix out safely. **You do not need any files from this repo in your application.** The agent uses three things you already have: the Sysdig MCP, OpenShift access, and `gh`. You approve every change.

### What you need

| Need | Check |
|------|-------|
| Sysdig MCP connected (and the `sysdig-investigate`, `sysdig-remediate` skills) | the agent says "Sysdig MCP: connected" |
| OpenShift access: the OpenShift MCP or `oc login` | `oc whoami --show-server` |
| GitHub access with write on your app repo | `gh auth status` |

Open Copilot CLI **in your app's repo folder**, then paste the prompts below in order. Fill in only the namespace(s) and repo in the first prompt; the agent works out the rest.

### How it works

| # | Stage | Agent does | You do |
|---|-------|------------|--------|
| 1 | Find | Lists your running images with Critical/High findings, recommends one | Pick the image |
| 2 | Fix | Finds the safe version, opens a PR | Review the diff, say yes, merge |
| 3 | Roll out | Moves the new image through dev, test, prod and checks each step | Approve each environment |
| 4 | Confirm | Re-checks Sysdig to prove the CVE is gone | Close your ticket |

The agent never merges, never approves prod, and asks before every write.

### Prompt 1: find what to fix

```
Help me remediate vulnerabilities in my application. My app runs in OpenShift namespace(s)
<namespace(s)> and the source repo is <owner/repo> (this folder). Use only these namespaces and this repo.
Ask me before any write (branch, commit, PR, ticket, deploy).

Use /sysdig-investigate, scoped to images running in my namespace(s). List the images with Critical/High
findings, application packages first. For each give the package, the CVE count and the fixed version.
Recommend ONE image and ONE package to fix first and say why. Do not create anything yet.
```

### Prompt 2: fix it (opens a PR)

```
Use /sysdig-remediate for the image I picked: <image>. Deliverable: PR only (or PR + ticket <KEY>).
I own <owner/repo>, so create the branch directly on it (no fork) and open the PR against its default branch.
Fix only <package> (<CVE ids>); list everything else as out of scope.
Tell me if the target version is "unassessed". Show me the full diff and PR body and wait for my yes.
When the PR opens, give me the rollback commands.
```

Review the diff and PR checks, then **merge it yourself**.

### Prompt 3: roll it out

Your team may already deploy on merge (GitHub Actions, Jenkins, Tekton, Argo CD). The agent checks first and only deploys by hand if nothing does.

```
PR <number> is merged. Roll out the fix, one environment at a time, starting with <namespace>-dev.
1. Find how this app is built and deployed (CI workflow, BuildConfig, GitOps). If a pipeline does it,
   watch it instead of deploying by hand. Report the new image digest.
2. Before changing an environment, record its current image digest and give me the one-line rollback.
3. Deploy the SAME digest (never rebuild per environment). If the Deployment has an
   image.openshift.io/triggers annotation, set triggers to manual first and resume the rollout after.
4. Check: rollout complete, pods Ready, no restarts, no new errors in the logs compared with before,
   and the patched package version inside the running pod.
5. If any check fails, roll back to the recorded digest and tell me why. Otherwise stop and ask me
   before the next environment.
```

Then, once per environment:

```
Dev looks good. I approve promoting the same digest to <namespace>-test. Do steps 2 to 5 there.
```

```
Test looks good. I approve promoting to <namespace>-prod. Approved by: <your name>. Do steps 2 to 5 there.
```

### Prompt 4: confirm in Sysdig

```
Use /sysdig-sysql to check whether Sysdig has scanned the new digest <digest>.
If the image is not there yet, say "not yet assessed" and tell me when to re-check. Do NOT call it clean.
When it is there, list its remaining non-OS Critical/High findings and confirm <CVE ids> are gone.
Then give me a short summary for my ticket: PR link, digest, environments, and the re-scan result.
```

Close your ticket only after this shows the CVEs gone.

### Optional: stronger checks with the regression gate

Prompt 3's checks are generic. If you want a behavioural before/after comparison of your own app (APIs, database, email, uploads), add the gate from this repo. This is optional and not needed for a first run.

```
Add the regression gate from https://github.com/bcgov/sysdig-ai-remediation-testing (remediation/ folder:
gate, verify-patch.ps1, promote.ps1, templates/gate.json) to my app by following
remediation/APP-ONBOARDING.md. Create .remediation/gate.json for my app, show it to me, and prove the
gate can both pass and fail before we rely on it. promote.ps1 currently allows only c9ba43-* klab
namespaces; ask me before changing its allow-list.
```

### Rules the agent follows

- One image, one package scope per PR. Other findings go in a follow-up.
- Record the previous digest before any change in an environment.
- Healthy checks do not prove the CVE is fixed; only the Sysdig re-scan does. An image Sysdig has not seen is unassessed, not clean.
- Prod needs your explicit approval, and only a digest that already passed the previous environment.
- Stop and ask on any 403 or Unauthorized from Sysdig, Jira, GitHub or the cluster (you may need the VPN).
- `/sysdig-remediate` forks by default; the prompts tell it to branch on your repo instead. This tenant's Sysdig MCP also returns 403 for job tracking (`explore_jobs`, `track_job`, `close_job`); the agent continues without it.

### Gotchas found on the first real run (the build/CI and gate rows apply only if you use those)

| Symptom | Cause | Fix |
|---------|-------|-----|
| PR check fails at `docker build`, "no such file Dockerfile" | Dockerfile not named `Dockerfile`, or supplied by an overlay | Fill in `build` in `gate.json`; `build-stage.mjs` fails fast naming the field |
| PR check cannot pull the base image | Internal registry unreachable from hosted runners | `build.<component>.ci.stripFromPrefix` |
| Destination rolled out before the baseline, or a rollback was undone | Deployment has an `image.openshift.io/triggers` annotation on `:latest` | `promote.ps1` saves the baseline first, switches the trigger to manual and resumes the rollout; for other deploys use `oc set triggers deploy/<name> --manual` then `oc rollout resume deploy/<name>` |
| `oc set image` does nothing | Deployment is paused (`oc set triggers` pauses it) | `oc rollout resume deploy/<name> -n <ns>` |
| Gate "internal" check fails right after a deploy | App is still starting (migrations, fixtures) | Wait for readiness, then re-run; never baseline against a half-started pod |
| `promote.ps1` says the digest is not running in the source | Newer build not deployed or not gated in the source stage | Deploy and re-run the gate there first |
| Sysdig shows no image for the new digest | Scan lag (minutes to hours) | Re-query later; do not report it as clean |
| `explore_jobs`/`track_job` 403 | Tenant permission | Continue without job tracking; the PR and ticket stand on their own |

### Resetting after a demo

See the next section.

## Resetting the demo to the vulnerable version

Vulnerable baseline: `tfrs/backend/requirements.txt` with `pyjwt==2.12.0`; deployed digest `sha256:dc6579f6e905df2930ddeadf6ba79ed9dd8020e4c3b8a3f969a783318f577cee` in dev, test and prod. PR #14 (merged) is the fix; the patched digest is `sha256:321db2daaa454bb541aaf2c22bf9305209efacd4c4d50dcf8701e8ad0b9e99ab`.

1. Revert the source: `gh pr revert 14 --repo bcgov/sysdig-ai-remediation-testing` and merge the revert PR (use `git revert -m 1 <merge-sha>` for a merge commit, plain `git revert <sha>` for a squash). This restores `pyjwt==2.12.0`. Before merging, `gh pr close 14 --delete-branch` applies only if the PR is still open.
2. Redeploy the old image in each environment (`dev`, `test`, `prod`). Test and prod have their image triggers set to manual and may need `oc rollout resume` afterwards; dev may still have the trigger on, which re-applies `:latest`, so disable it first with `oc set triggers deploy/tfrs-backend --manual -n c9ba43-dev` and then `oc rollout resume deploy/tfrs-backend -n c9ba43-dev`:
   `oc set image deployment/tfrs-backend backend=image-registry.openshift-image-registry.svc:5000/c9ba43-<env>/tfrs-backend@sha256:dc6579f6e905df2930ddeadf6ba79ed9dd8020e4c3b8a3f969a783318f577cee -n c9ba43-<env>`, then `oc rollout status deployment/tfrs-backend -n c9ba43-<env>`. Confirm the container name with `oc get deploy tfrs-backend -n c9ba43-<env> -o jsonpath='{.spec.template.spec.containers[*].name}'` (it is `backend`).
   The old digest stays in each namespace's image stream only while it is retained; if it was pruned, rebuild from the reverted source with `build.ps1 -Component backend`.
3. Verify with `oc exec deploy/tfrs-backend -n c9ba43-<env> -- python -c "import jwt;print(jwt.__version__)"`: it must print 2.12.0.
4. Delete the stale `gate-result.*.json` files and re-save the dev baseline with `verify-patch.ps1 -Save`; `promote.ps1` re-saves the test and prod baselines itself.
5. Sysdig shows the PyJWT findings again for the old digest (still scanned); no re-scan is needed.

## Not automated yet

Stages 5 to 7 are commands you run or ask the agent to run. `/sysdig-remediate` closes the Sysdig job when the work is filed, not when the fix is verified. A wrapper skill (for example `/crow-remediation-verify`) could chain stages 5 to 7.
