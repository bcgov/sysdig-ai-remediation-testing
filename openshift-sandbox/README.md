# TFRS sandbox (c9ba43-dev)

Internal sandbox copy of [bcgov/tfrs](https://github.com/bcgov/tfrs) used to test
agentic vulnerability remediation. The upstream sources are in `tfrs/` and are
identical to upstream tfrs (dependencies intentionally left old). All sandbox
changes live in `openshift-sandbox/overlay/` and are applied only at build time.
The remediation tooling is in `../remediation/`; see the root README.

**Mock authentication, no Routes: never expose it.** Anyone who can reach the
backend or the frontend `/api` proxy is signed in as the `analyst` user. Real
sign-in (BC Pathfinder SSO) is not possible until the SSO client registers the
sandbox redirect URI.

## Overlay (build-time only)

| File | Purpose |
|------|---------|
| `backend/tfrs/sandbox_settings.py` | Selected with `DJANGO_SETTINGS_MODULE=tfrs.sandbox_settings`. Swaps Keycloak for mock auth, makes `@never_cache` work on viewset methods (Django 4.2 returns 500 on `/api/notifications` otherwise), logs 500 tracebacks. |
| `backend/api/mock_authentication.py` | Mock authenticator (`X-Mock-User` impersonates a fixture user). |
| `backend/Dockerfile-Openshift` | Base `python:3.9.20-bookworm` (the bullseye apt repo returns 404). |
| `frontend/src/store/authenticationState.js` | Fake Keycloak object when `tfrs_config.mock_auth` is true. |
| `frontend/nginx.conf` | Proxies `/api/` and `/health` to `tfrs-backend:8080`. |
| `features.sandbox.js` | Runtime config (`api_base: '/api'`, `mock_auth: true`), mounted from ConfigMap `tfrs-frontend-config`. |

MinIO uses `bitnamilegacy/minio` (the artifactory mirror has no `minio/minio`).
Upstream `.github/` workflows were not copied.

## Patch testing

See `../remediation/WORKFLOW.md` for the full remediation and verification flow.

## Deploy

```powershell
oc project c9ba43-dev
# One-time secret (random values; never commit):
oc create secret generic tfrs-sandbox `
  --from-literal=db-password=<random> --from-literal=redis-password=<random> `
  --from-literal=rabbit-password=<random> --from-literal=minio-access=<random> `
  --from-literal=minio-secret=<random> --from-literal=django-secret=<random>

oc apply -f openshift-sandbox/builds.yaml
oc create configmap tfrs-frontend-config `
  --from-file=features.js=openshift-sandbox/overlay/features.sandbox.js
powershell -ExecutionPolicy Bypass -File openshift-sandbox/build.ps1 -Component all
oc apply -f openshift-sandbox/tfrs-sandbox.yaml
```

Rebuild one component with `build.ps1 -Component backend|frontend|smtp`, then
`oc rollout restart deploy/tfrs-<component>`. Data volumes are `emptyDir`, so
data resets on pod restart (fixture users and organizations are reloaded).

`build.ps1` uploads the local checkout (a binary build), so OpenShift records no
git commit. The script refuses to build with uncommitted or unpushed changes and
annotates each build with `remediation.crow/source-commit`, `-source-branch` and
`-source-dirty`. Trace a running digest back to its commit with
`oc get builds -n <ns> -o custom-columns=BUILD:.metadata.name,DIGEST:.status.output.to.imageDigest,COMMIT:.metadata.annotations.remediation\.crow/source-commit`.
Use `-AllowDirty` only for local experiments; the build is then marked dirty.

## Verify a patch did not break the app

Use the shared gate with the tfrs example config; see `..\remediation\APP-ONBOARDING.md`.

```powershell
# Before the patch is deployed:
powershell -ExecutionPolicy Bypass -File remediation/verify-patch.ps1 -Config remediation/examples/tfrs/.remediation/gate.json -Save
# After the patched image is deployed:
powershell -ExecutionPolicy Bypass -File remediation/verify-patch.ps1 -Config remediation/examples/tfrs/.remediation/gate.json -Ticket TFRS-1
```

The older `smoke.ps1` was removed; the gate above reproduces all of its checks (verified on klab).

## Test and prod environments

`bootstrap-env.ps1 -Namespace c9ba43-test` (and `c9ba43-prod`) is the one-time setup: random secrets, images copied from dev, the frontend ConfigMap, an allow-same-namespace NetworkPolicy, and the manifest applied with a DB sequence reset. Both stay internal-only (no Route, mock auth). Promote with `..\remediation\promote.ps1`; see the promotion section of `..\remediation\WORKFLOW.md`.

## View it

```powershell
oc port-forward svc/tfrs-frontend 18080:8080 -n c9ba43-dev
```

Open <http://localhost:18080>.

## Known upstream behaviour

- Real SSO login does not work in the sandbox.
- Home page notifications failed on Django 4.2 upstream; fixed by the overlay only.
