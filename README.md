# Agentic vulnerability remediation, tested on tfrs

A repeatable test bed for the Crow + Raven + Sysdig remediation workflow: find a
vulnerable image in Sysdig, open a fix PR, track it in a ticket, then prove the fix
did not break the app and the CVE is gone.

## Layout

| Folder | What it is |
|--------|-----------|
| `tfrs/` | The system under test: an unmodified copy of [bcgov/tfrs](https://github.com/bcgov/tfrs), dependencies intentionally old. |
| `openshift-sandbox/` | Deploys tfrs to OpenShift (klab, `c9ba43-dev`): build and deploy manifests, build-time overlay (mock auth). See its README. |
| `remediation/` | The reusable remediation tooling: config-driven regression gate (`gate/`, `verify-patch.ps1`), environment promotion (`promote.ps1`), Jira follow-up (`jira-followup.mjs`), mock Jira (`mock-jira/`), `templates/`, `examples/tfrs/`, `WORKFLOW.md`, and the app guide `APP-ONBOARDING.md`. |

The remediation side never depends on tfrs internals. Each application owns a small
`.remediation/gate.json` (plus optional probe scripts) in **its own repo**; the shared runner
reads it. To adopt the workflow for an app, see [`remediation/APP-ONBOARDING.md`](remediation/APP-ONBOARDING.md).

## The workflow

1. **Baseline:** `verify-patch.ps1 -Save` records how the app behaves before a patch.
2. **Investigate:** `/sysdig-investigate` ranks vulnerable images.
3. **Remediate:** `/sysdig-remediate <image> (ticket: TFRS-1)` analyses CVEs and safe fix versions, opens a fork PR, and files or updates a mock-Jira ticket. Every write needs your approval.
4. **Deploy:** the PR gets `pr-checks.yml` (tests and a no-push image build). Build to `c9ba43-dev` with `build.ps1` and run the gate.
5. **Gate:** `verify-patch.ps1` compares the app to the baseline. A regression blocks closing. Apps without a gate are reported as `NOT_CONFIGURED`, never as passed.
5b. **Promote:** after a human merges, `promote.ps1 -To test`, then `-To prod -ApprovedBy "<name>"`. The same image digest moves each time, the gate runs in each namespace, and a failure rolls back.
6. **Prove:** after Sysdig re-scans, a SysQL query must show the CVE gone.
7. **Close:** `jira-followup.mjs` moves the ticket to Done with the digest, gate result and re-scan evidence.

Full diagram and the command for each stage: [`remediation/WORKFLOW.md`](remediation/WORKFLOW.md).

## Set-up

Prerequisites: Windows PowerShell, `oc` (logged in to klab), `gh` (authenticated), Node.js,
and the Copilot CLI with the Sysdig MCP (`sysdig-secure-mcp`) and the skills
`sysdig-investigate` / `sysdig-remediate`.

1. **Deploy tfrs** (once): follow [`openshift-sandbox/README.md`](openshift-sandbox/README.md). There is no Route; reach the app through
   `oc port-forward svc/tfrs-frontend 18080:8080 -n c9ba43-dev`.
2. **Register the mock Jira** in `~/.copilot/mcp-config.json` (restart the CLI afterwards):
   ```json
   "mock-jira": { "type": "local", "command": "node", "args": ["<repo>/remediation/mock-jira/server.mjs"], "tools": ["*"] }
   ```
   Details: [`remediation/mock-jira/README.md`](remediation/mock-jira/README.md). View tickets with
   `node remediation\mock-jira\ui.mjs` then http://localhost:8099.
3. **Check the app is healthy** (the tfrs example config is the gate for this repo's sandbox; run from `remediation\examples\tfrs`):
   `powershell -ExecutionPolicy Bypass -File remediation\verify-patch.ps1 -Config remediation\examples\tfrs\.remediation\gate.json -Save`

## Run it

```powershell
# before patching
powershell -ExecutionPolicy Bypass -File remediation\verify-patch.ps1 -Config remediation\examples\tfrs\.remediation\gate.json -Save
# in the Copilot CLI
/sysdig-investigate
/sysdig-remediate image-registry.openshift-image-registry.svc:5000/c9ba43-dev/tfrs-backend (ticket: TFRS-1)
# after merging the PR
powershell -ExecutionPolicy Bypass -File openshift-sandbox\build.ps1 -Component backend
powershell -ExecutionPolicy Bypass -File remediation\verify-patch.ps1 -Config remediation\examples\tfrs\.remediation\gate.json -Ticket TFRS-1 -Package PyJWT -Image c9ba43-dev/tfrs-backend
```

Then ask the agent to run the re-scan check, and close the ticket with `remediation\jira-followup.mjs` (see `WORKFLOW.md`).

## Safety rules

- Scope is klab and `c9ba43-dev` only. Never act on the real `0ab226-prod` workloads in the silver cluster.
- tfrs runs with mock authentication (everyone is signed in): never add a public Route.
- Secrets live in the cluster Secret `tfrs-sandbox`, never in this repo.
