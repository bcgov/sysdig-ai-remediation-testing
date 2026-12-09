<#
Post-patch gate. Runs smoke.ps1 -Compare against the saved baseline, records the
deployed backend image digest, and prints (1) a ready-to-paste ticket comment and
(2) the SysQL query that proves the CVE is gone after Sysdig re-scans.
Exit code 0 = regression gate passed, 1 = regression (do NOT move the ticket to Done).
The ticket comment and the re-scan check are done through the mock-jira and Sysdig
MCP tools (for example by /sysdig-remediate), not by this script.
#>
param(
  [Parameter(Mandatory)][string]$Baseline,
  [string]$Ticket = 'TFRS-1',
  [string]$Package = 'PyJWT',
  [string]$Namespace = 'c9ba43-dev',
  [string]$Out
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not $Out) { $Out = Join-Path $root 'gate-result.json' }
$digest = oc get deploy/tfrs-backend -n $Namespace -o jsonpath='{.spec.template.spec.containers[0].image}'
$smoke = & powershell -ExecutionPolicy Bypass -File (Join-Path $root '..\openshift-sandbox\smoke.ps1') -Compare $Baseline 2>&1 | Out-String
$passed = $LASTEXITCODE -eq 0
$result = [ordered]@{
  ticket = $Ticket; package = $Package; namespace = $Namespace; deployedImage = $digest
  regressionGate = $(if ($passed) { 'PASSED' } else { 'FAILED' }); checkedAt = (Get-Date).ToString('o')
}
$result | ConvertTo-Json | Set-Content $Out

$comment = if ($passed) {
@"
Regression gate PASSED for $Package patch.
Deployed image: $digest
smoke.ps1 matched the pre-patch baseline (API shapes, write flow, Django check, migrations, MinIO upload, SMTP send, Celery broker publish).
Next: confirm in Sysdig that the CVE is gone after re-scan, then move to Done.
"@
} else {
@"
Regression gate FAILED after $Package patch. Do not close.
Deployed image: $digest
$((($smoke -split "`r?`n") | Where-Object { $_ -match 'REGRESSION|FAIL|DOWN|PENDING|down|not reachable' }) -join "`n")
Roll back to the previous image digest or fix forward.
"@
}
"----- smoke output -----"; $smoke
"----- ticket comment (add_comment on $Ticket) -----"; $comment
if ($passed) {
  "----- Sysdig re-scan check (run_sysql); empty result = package no longer vulnerable -----"
  "MATCH Image AFFECTED_BY Vulnerability WHERE Image.imageReference CONTAINS 'c9ba43-dev/tfrs-backend' AND Vulnerability.severity IN ['Critical','High'] AND Vulnerability.name CONTAINS '<CVE-ID>' RETURN DISTINCT Image, Vulnerability;"
  "Result saved: $Out"
} else { exit 1 }

