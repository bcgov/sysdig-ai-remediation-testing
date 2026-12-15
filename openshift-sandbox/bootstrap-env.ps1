<#
One-time bootstrap of the sandbox into c9ba43-test or c9ba43-prod (klab). Internal only: no Routes, mock auth.
Creates fresh random secrets (never copied from dev, never printed), copies the current dev images into the
target image streams, and applies tfrs-sandbox.yaml with the namespace swapped.
  .\bootstrap-env.ps1 -Namespace c9ba43-test
#>
param([Parameter(Mandatory)][ValidateSet('c9ba43-test', 'c9ba43-prod')][string]$Namespace)
$ErrorActionPreference = 'Stop'
if ((oc whoami --show-server) -notmatch '^https://api\.klab\.devops\.gov\.bc\.ca(:\d+)?/?$') { throw 'Not logged in to klab.' }
$src = 'c9ba43-dev'

function Rand { -join ((48..57) + (65..90) + (97..122) | Get-Random -Count 32 | ForEach-Object { [char]$_ }) }
if (-not (oc get secret tfrs-sandbox -n $Namespace -o name --ignore-not-found)) {
  oc create secret generic tfrs-sandbox -n $Namespace `
    "--from-literal=db-password=$(Rand)" "--from-literal=redis-password=$(Rand)" "--from-literal=rabbit-password=$(Rand)" `
    "--from-literal=minio-access=$(Rand)" "--from-literal=minio-secret=$(Rand)" "--from-literal=django-secret=$(Rand)"
}
foreach ($i in 'tfrs-backend', 'tfrs-frontend', 'tfrs-smtp') {
  oc tag "$src/${i}:latest" "$Namespace/${i}:latest" --reference-policy=local
}

# Frontend runtime config (non-secret) lives in a ConfigMap that is not part of the manifest.
$tmp = Join-Path ([IO.Path]::GetTempPath()) "features-$Namespace.js"
oc get cm tfrs-frontend-config -n $src -o 'jsonpath={.data.features\.js}' | Set-Content $tmp -NoNewline
oc create configmap tfrs-frontend-config -n $Namespace "--from-file=features.js=$tmp" --dry-run=client -o yaml | oc apply -n $Namespace -f -
Remove-Item $tmp

# Pods must reach each other; the namespace has no default allow rule.
@"
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: {name: allow-same-namespace}
spec:
  podSelector: {}
  policyTypes: [Ingress]
  ingress:
    - from:
        - podSelector: {}
"@ | oc apply -n $Namespace -f -
$seqFix = 'load_ops_data api/fixtures/development/dockerized.py && python manage.py shell -c "import io;from django.db import connection;from django.core.management import call_command;o=io.StringIO();call_command(\"sqlsequencereset\",\"api\",stdout=o);connection.cursor().execute(o.getvalue())" &&'
# Fixtures insert fixed IDs, so fresh databases need their id sequences advanced or the first POST collides.
(Get-Content (Join-Path $PSScriptRoot 'tfrs-sandbox.yaml') -Raw) -replace 'c9ba43-dev', $Namespace -replace [regex]::Escape('load_ops_data api/fixtures/development/dockerized.py &&'), $seqFix.Replace('$','$$') | oc apply -n $Namespace -f -
