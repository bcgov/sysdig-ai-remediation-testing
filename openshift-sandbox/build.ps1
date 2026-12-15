param(
    [ValidateSet('backend', 'frontend', 'smtp', 'all')][string]$Component = 'all',
    [string]$Namespace = 'c9ba43-dev'
)
# Builds sandbox images from the unmodified sources in ../tfrs plus openshift-sandbox/overlay.
# The repo tree itself stays identical to upstream tfrs.
$ErrorActionPreference = 'Stop'

function Build($name) {
    $stage = Join-Path ([IO.Path]::GetTempPath()) "tfrs-stage-$name"
    $repo = Split-Path $PSScriptRoot -Parent
    $cfg = Join-Path $repo 'remediation\examples\tfrs\.remediation\gate.json'
    node (Join-Path $repo 'remediation\build-stage.mjs') --config $cfg --component $name --out $stage --root $repo | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "build-stage failed for $name" }
    oc start-build "tfrs-$name" -n $Namespace --from-dir=$stage --follow
    Remove-Item $stage -Recurse -Force
}

if ($Component -in 'backend', 'all') { Build 'backend' }
if ($Component -in 'frontend', 'all') { Build 'frontend' }
if ($Component -in 'smtp', 'all') { Build 'smtp' }
