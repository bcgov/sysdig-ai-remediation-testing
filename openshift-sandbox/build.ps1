param(
    [ValidateSet('backend', 'frontend', 'smtp', 'all')][string]$Component = 'all',
    [string]$Namespace = 'c9ba43-dev'
)
# Builds sandbox images from the unmodified sources in ../tfrs plus openshift-sandbox/overlay.
# The repo tree itself stays identical to upstream tfrs.
$ErrorActionPreference = 'Stop'
$root = Join-Path (Split-Path $PSScriptRoot -Parent) 'tfrs'
$overlay = Join-Path $PSScriptRoot 'overlay'

function Build($name, $src) {
    $stage = Join-Path ([IO.Path]::GetTempPath()) "tfrs-stage-$name"
    if (Test-Path $stage) { Remove-Item $stage -Recurse -Force }
    Copy-Item (Join-Path $root $src) $stage -Recurse
    $ov = Join-Path $overlay $src
    if (Test-Path $ov) { Copy-Item (Join-Path $ov '*') $stage -Recurse -Force }
    oc start-build "tfrs-$name" -n $Namespace --from-dir=$stage --follow
    Remove-Item $stage -Recurse -Force
}

if ($Component -in 'backend', 'all') { Build 'backend' 'backend' }
if ($Component -in 'frontend', 'all') { Build 'frontend' 'frontend' }
if ($Component -in 'smtp', 'all') { Build 'smtp' 'smtplogger' }
