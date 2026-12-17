param(
    [ValidateSet('backend', 'frontend', 'smtp', 'all')][string]$Component = 'all',
    [string]$Namespace = 'c9ba43-dev',
    # Local experiments only: build uncommitted or unpushed changes. The build is annotated as dirty.
    [switch]$AllowDirty
)
# Builds sandbox images from the unmodified sources in ../tfrs plus openshift-sandbox/overlay.
# The repo tree itself stays identical to upstream tfrs.
# Binary builds record no git commit, so each build is annotated with the commit it was built from.
$ErrorActionPreference = 'Stop'
$repo = Split-Path $PSScriptRoot -Parent

function Get-SourceCommit {
    $commit = (git -C $repo rev-parse HEAD).Trim()
    $branch = (git -C $repo rev-parse --abbrev-ref HEAD).Trim()
    $dirty = [bool](git -C $repo status --porcelain -- tfrs openshift-sandbox remediation)
    git -C $repo fetch --quiet origin
    $pushed = [bool](git -C $repo branch -r --contains $commit)
    if (-not $AllowDirty) {
        if ($dirty) { throw "Uncommitted or untracked changes under tfrs, openshift-sandbox or remediation. Commit and push first, or pass -AllowDirty." }
        if (-not $pushed) { throw "Commit $commit is not on any origin branch. Push it first, or pass -AllowDirty." }
    }
    [pscustomobject]@{ Commit = $commit; Branch = $branch; Dirty = ($dirty -or -not $pushed) }
}

function Build($name, $source) {
    $stage = Join-Path ([IO.Path]::GetTempPath()) "tfrs-stage-$name"
    $cfg = Join-Path $repo 'remediation\examples\tfrs\.remediation\gate.json'
    node (Join-Path $repo 'remediation\build-stage.mjs') --config $cfg --component $name --out $stage --root $repo | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "build-stage failed for $name" }
    try {
        $build = (oc start-build "tfrs-$name" -n $Namespace --from-dir=$stage -o name).Trim()
        if ($LASTEXITCODE -ne 0 -or -not $build) { throw "start-build failed for $name" }
        oc annotate $build -n $Namespace --overwrite `
            "remediation.crow/source-commit=$($source.Commit)" `
            "remediation.crow/source-branch=$($source.Branch)" `
            "remediation.crow/source-dirty=$($source.Dirty.ToString().ToLower())" | Out-Null
        oc logs -f $build -n $Namespace
        $phase = ''
        for ($i = 0; $i -lt 30 -and $phase -notin 'Complete', 'Failed', 'Error', 'Cancelled'; $i++) {
            $phase = oc get $build -n $Namespace -o jsonpath='{.status.phase}'
            if ($phase -notin 'Complete', 'Failed', 'Error', 'Cancelled') { Start-Sleep -Seconds 2 }
        }
        $digest = oc get $build -n $Namespace -o jsonpath='{.status.output.to.imageDigest}'
        if ($phase -ne 'Complete') { throw "$build ended in phase $phase" }
        Write-Output "$build $digest from $($source.Commit) ($($source.Branch))$(if ($source.Dirty) { ' DIRTY' })"
    } finally {
        Remove-Item $stage -Recurse -Force -ErrorAction SilentlyContinue
    }
}

$source = Get-SourceCommit
if ($Component -in 'backend', 'all') { Build 'backend' $source }
if ($Component -in 'frontend', 'all') { Build 'frontend' $source }
if ($Component -in 'smtp', 'all') { Build 'smtp' $source }
