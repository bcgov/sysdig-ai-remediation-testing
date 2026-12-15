<#
Promotes ONE already-built image digest between the c9ba43 klab namespaces and runs the gate there.
No rebuild: the exact digest that passed in the previous stage is what gets deployed.

  .\promote.ps1 -To test -Deployment tfrs-backend -Image tfrs-backend -Ticket TFRS-1
  .\promote.ps1 -To prod -Deployment tfrs-backend -Image tfrs-backend -Ticket TFRS-1 -ApprovedBy "Name"

Rules enforced here:
  * Only klab namespaces c9ba43-dev/-test/-prod. Anything else is refused (never 0ab226-prod).
  * Order is dev -> test -> prod. The source stage must have a PASSED gate-result for the SAME digest.
  * prod requires -ApprovedBy (the human who merged/approved) and a PASSED test result.
  * On a failed gate the previous digest is restored automatically.
Run from the app repo root so .remediation\gate.json resolves, with an `oc login` to klab.
#>
param(
  [Parameter(Mandatory)][ValidateSet('test', 'prod')][string]$To,
  [Parameter(Mandatory)][string]$Deployment,
  [Parameter(Mandatory)][string]$Image,
  [string]$Ticket,
  [string]$ApprovedBy,
  [string]$Config = (Join-Path (Get-Location) '.remediation\gate.json')
)
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$base = 'c9ba43'
$order = @('dev', 'test', 'prod')
$from = $order[[array]::IndexOf($order, $To) - 1]
$srcNs = "$base-$from"; $dstNs = "$base-$To"

if ($To -eq 'prod' -and -not $ApprovedBy) { throw 'prod requires -ApprovedBy <name>.' }
$server = (oc whoami --show-server) 2>&1
if ($server -notmatch '^https://api\.klab\.devops\.gov\.bc\.ca(:\d+)?/?$') { throw "Not logged in to klab: $server" }

# Source stage must have passed on exactly this digest.
$resultFile = Join-Path (Split-Path -Parent $Config) "gate-result.$from.json"
if (-not (Test-Path $resultFile)) { throw "Missing $resultFile. Run the gate against $srcNs and save its result there first." }
$res = Get-Content $resultFile -Raw | ConvertFrom-Json
if ($res.regressionGate -ne 'PASSED') { throw "$from gate is '$($res.regressionGate)', not PASSED. Not promoting." }
if ($res.namespace -ne $srcNs) { throw "Result is for namespace '$($res.namespace)', expected $srcNs." }

$digest = oc get istag "${Image}:latest" -n $srcNs -o jsonpath='{.image.metadata.name}'
if (-not $digest) { throw "No ${Image}:latest in $srcNs." }
# The digest being promoted must be the one actually running (and so gated) in the source namespace.
# Pods report either the manifest digest or the image config id, depending on how the image was pulled.
$configId = (oc get istag "${Image}:latest" -n $srcNs -o jsonpath='{.image.dockerImageMetadata.Id}') -replace '^sha256:', ''
# A gate result that recorded a digest-pinned image must name this exact digest.
if ($res.deployedImage -match '@sha256:' -and $res.deployedImage -notmatch [regex]::Escape($digest)) {
  throw "Gate result was for $($res.deployedImage), not $digest. Re-run the $from gate on this image."
}
# Only the target deployment's pods count, not every pod in the namespace.
$labels = (oc get deploy $Deployment -n $srcNs -o json | ConvertFrom-Json).spec.selector.matchLabels
$selector = ($labels.PSObject.Properties | ForEach-Object { "$($_.Name)=$($_.Value)" }) -join ','
if (-not $selector) { throw "Could not read the pod selector of $Deployment in $srcNs." }
$running = oc get pods -n $srcNs -l $selector -o jsonpath='{.items[*].status.containerStatuses[*].imageID}'
if (-not ($running -match [regex]::Escape($digest) -or ($configId -and $running -match [regex]::Escape($configId)))) {
  throw "$digest is not running in $srcNs (newer build not deployed/gated). Deploy and re-run the $from gate."
}
$prev = oc get deploy $Deployment -n $dstNs -o jsonpath='{.spec.template.spec.containers[0].image}'
if (-not $prev) { throw "$Deployment not found in $dstNs. Deploy the sandbox manifest there first (see openshift-sandbox/README.md)." }

$env:GATE_NAMESPACE = $dstNs
# The destination deployment may carry an image trigger on :latest. It would roll out on `oc tag` (before the
# baseline) and undo a rollback, and promotion pins an explicit digest anyway, so switch it off here.
oc set triggers "deploy/$Deployment" --manual -n $dstNs
if (-not $?) { throw "Could not disable the image trigger on $Deployment in $dstNs." }
# `oc set triggers` leaves a Deployment paused, which would block the rollout below.
oc rollout resume "deploy/$Deployment" -n $dstNs 2>&1 | Out-Null
# Baseline = what the destination does right now, before the new image goes in. This must run before
# `oc tag`: the destination deployment has an image trigger on :latest, so tagging rolls it out at once.
node (Join-Path $here 'gate\gate.mjs') save --config $Config
if ($LASTEXITCODE -ne 0) { throw "$dstNs is not healthy before promotion; fix it first (baseline not saved)." }

# Import the exact digest into the destination image stream, then deploy from there.
oc tag "$srcNs/${Image}@$digest" "$dstNs/${Image}:latest" --reference-policy=local
if (-not $?) { throw "Could not tag $digest into $dstNs." }
$ref = "image-registry.openshift-image-registry.svc:5000/$dstNs/${Image}@$digest"

Write-Host "Promoting $digest  $srcNs -> $dstNs (previous: $prev)"
function Restore-Previous {
  oc set image "deploy/$Deployment" "*=$prev" -n $dstNs
  oc rollout status "deploy/$Deployment" -n $dstNs --timeout=300s
  if (-not $?) { Write-Error "ROLLBACK DID NOT COMPLETE in $dstNs. Check 'oc rollout status deploy/$Deployment -n $dstNs' now." }
}
oc set image "deploy/$Deployment" "*=$ref" -n $dstNs
if (-not $?) { throw "oc set image failed in $dstNs; nothing was changed." }
$now = oc get deploy $Deployment -n $dstNs -o jsonpath='{.spec.template.spec.containers[0].image}'
if ($now -ne $ref) { throw "Deployment image is '$now', expected '$ref'. Not continuing." }
oc rollout status "deploy/$Deployment" -n $dstNs --timeout=300s
if (-not $?) { Restore-Previous; throw 'Rollout failed; reverted.' }

node (Join-Path $here 'gate\gate.mjs') compare --config $Config --ticket $Ticket
$code = $LASTEXITCODE

if ($code -ne 0) {
  Write-Warning "Gate failed in $dstNs (exit $code). Rolling back to $prev"
  Restore-Previous
  exit $code
}
Write-Host "PASSED in $dstNs. digest=$digest approvedBy=$ApprovedBy"
if ($To -eq 'prod') { Write-Host "Next: Sysdig re-scan, then jira-followup --stage resolved --rescan clean" }
