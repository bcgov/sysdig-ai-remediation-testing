# TFRS sandbox (c9ba43-dev)

Internal sandbox copy of [bcgov/tfrs](https://github.com/bcgov/tfrs) used to test
agentic vulnerability remediation. It is intentionally kept on old dependency
versions. It has **mock authentication** and **no Routes**: never expose it.

## Deploy

```powershell
oc project c9ba43-dev
# One-time secret (random values; never commit):
oc create secret generic tfrs-sandbox `
  --from-literal=db-password=<random> --from-literal=redis-password=<random> `
  --from-literal=rabbit-password=<random> --from-literal=minio-access=<random> `
  --from-literal=minio-secret=<random> --from-literal=django-secret=<random>

oc apply -f openshift-sandbox/builds.yaml
oc start-build tfrs-smtp     --from-dir=smtplogger
oc start-build tfrs-backend  --from-dir=backend
oc start-build tfrs-frontend --from-dir=frontend
oc apply -f openshift-sandbox/tfrs-sandbox.yaml
```

## Verify

Run from inside the cluster (`oc exec deploy/tfrs-backend -- python ...`):

- `GET /health` returns 200.
- `GET /api/users/current` with any `Authorization: Bearer x` returns the
  `analyst` fixture user (set `X-Mock-User` to impersonate another fixture user).
- db, redis, rabbit, minio and smtp services accept TCP connections.
- `tfrs-frontend:8080/` returns 200. The Keycloak login does not work here.

## Changes from upstream

- `backend/api/mock_authentication.py` and a `MOCK_AUTH_ENABLED` switch in
  `backend/tfrs/settings.py` replace Keycloak (off unless the env var is `True`).
- `backend/Dockerfile-Openshift`: base `python:3.9.20-bullseye` to
  `python:3.9.20-bookworm` (bullseye apt security repo returns 404).
- MinIO uses `bitnamilegacy/minio` (the artifactory mirror has no `minio/minio`).
- Upstream `.github/` workflows were not copied.
