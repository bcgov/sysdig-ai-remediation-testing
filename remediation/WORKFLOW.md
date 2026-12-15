# Agentic remediation workflow (tfrs sandbox, klab `c9ba43-dev`)

Scope: klab / `c9ba43-dev` only. Never act on `0ab226-prod` (silver cluster).
Every write (PR, ticket, Sysdig job) needs an explicit human yes.

## Flow

```mermaid
flowchart TD
    A["0. Setup (once per session)<br/>oc login · port-forward 18080 · node ui.mjs (optional)"] --> B
    B["1. Baseline<br/>verify-patch.ps1 -Save"] --> C
    C["2. Investigate<br/>/sysdig-investigate<br/>rank images, pick tfrs-backend"] --> D
    D["3. Remediate<br/>/sysdig-remediate &lt;image&gt; (ticket: TFRS-n)<br/>dedup · chain analysis · diff · PR + mock-jira ticket"] --> E
    E{"Human reviews<br/>and merges PR?"}
    E -- no --> X["Ticket stays To Do / In Review"]
    E -- yes --> F["4. Rebuild and deploy<br/>build.ps1 -Component backend"]
    F --> G["5. Regression gate<br/>verify-patch.ps1 (gate.mjs compare)"]
    G -- "exit 1: regression" --> H["Comment on ticket, keep open<br/>roll back to previous digest or fix forward"]
    H --> D
    G -- "exit 0: pass" --> I["6. Re-scan proof<br/>wait for Sysdig scan, run printed SysQL<br/>(run_sysql): empty = CVE gone"]
    I -- "still present" --> H
    I -- "gone" --> J["7. Close<br/>mock-jira transition_issue -> Done + comment<br/>(image digest, gate result, re-scan result)"]
```

## Who does what

| Stage | Command | Actor | Output |
|-------|---------|-------|--------|
| 0 | `oc login ...`; `oc port-forward svc/tfrs-frontend 18080:8080 -n c9ba43-dev`; `node remediation\mock-jira\ui.mjs` | You | Cluster access, ticket UI at http://localhost:8099 |
| 1 | `powershell -ExecutionPolicy Bypass -File remediation\verify-patch.ps1 -Config remediation\examples\tfrs\.remediation\gate.json -Save` | You | Pre-patch behaviour baseline |
| 2 | `/sysdig-investigate` | Agent + you | Prioritised image, handoff |
| 3 | `/sysdig-remediate <image> (ticket: TFRS-1)`, choose "PR + ticket", say "use mock-jira" if asked | Agent + you (approve diff, ticket) | Fork PR, ticket updated |
| 4 | Merge the PR, then `powershell -ExecutionPolicy Bypass -File openshift-sandbox\build.ps1 -Component backend` | You | New backend image deployed |
| 5 | `powershell -ExecutionPolicy Bypass -File remediation\verify-patch.ps1 -Config remediation\examples\tfrs\.remediation\gate.json -Ticket TFRS-1 -Package PyJWT` | You | PASS/FAIL, ticket comment text, image digest, SysQL |
| 6 | Ask the agent: "run the re-scan check for TFRS-1 CVE-xxxx" (uses `run_sysql`) | Agent | Empty result = fixed |
| 7 | `node remediation\jira-followup.mjs --ticket PROJ-123 --gate <app>\.remediation\gate-result.json --pr <url> --commit <sha> --cve <CVE> --rescan clean` (real Jira), or ask the agent to use mock-jira `add_comment` / `transition_issue` | Agent + you | Ticket Done with evidence |

## Real Jira: resolve follow-up (stage 7 without MCP)

`remediation\jira-followup.mjs` posts the post-patch comment (PR, merge commit, image digest, gate result, re-scan status) and moves the ticket to Done through Jira REST v2. It works on Jira Cloud and Data Center and needs no MCP. Ticket creation and the first update still come from `/sysdig-remediate` as before.

```powershell
# Cloud: JIRA_BASE_URL + JIRA_EMAIL + JIRA_API_TOKEN.  Data Center: JIRA_BASE_URL + JIRA_PAT
$env:JIRA_BASE_URL = 'https://yoursite.atlassian.net'
node remediation\jira-followup.mjs --ticket PROJ-123 --pr <pr-url> --commit <sha> --cve CVE-xxxx --rescan clean --dry-run   # preview
node remediation\jira-followup.mjs --ticket PROJ-123 --pr <pr-url> --commit <sha> --cve CVE-xxxx --rescan clean            # post
```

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

`promote.ps1` moves the same image digest (no rebuild), refuses anything but `c9ba43-dev/-test/-prod` on klab, requires a PASSED source-stage result for the digest actually running there, requires `-ApprovedBy` for prod, saves a fresh baseline of the destination before deploying (`baseline.test.json`, `baseline.prod.json`), and reverts to the previous image if rollout or gate fails. One-time setup per environment: `openshift-sandbox\bootstrap-env.ps1 -Namespace c9ba43-test` (and `-prod`) creates random secrets, copies the images, the frontend ConfigMap and an allow-same-namespace NetworkPolicy, and applies the manifest with a DB sequence reset. Test/prod databases are ephemeral like dev: after restarting `tfrs-db`, restart `tfrs-backend` too. Verified end to end on klab: dev gate, then test, then prod, all PASSED. Prod is a sandbox "prod": no Route and mock auth, same as dev. Push the fix branch to the upstream repo (not a fork) so `pr-checks.yml` can comment; `/sysdig-remediate` forks by default, so decline the fork or open the PR with `gh pr create`.

## Not automated yet

Stages 5 to 7 are commands you run or ask the agent to run. `/sysdig-remediate` closes the Sysdig job when the work is filed, not when the fix is verified. A wrapper skill (for example `/crow-remediation-verify`) could chain stages 5 to 7.
