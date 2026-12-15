<#
Post-patch gate wrapper. Run from the root of the app repo being patched.
Runs the config-driven regression gate (gate\gate.mjs) against .remediation\gate.json, then prints
the follow-up commands. Exit 0 = PASSED, 1 = regression, 3 = no gate configured for this app.

  powershell -File <path-to>\remediation\verify-patch.ps1 -Ticket PROJ-123 -Package PyJWT
  powershell -File <path-to>\remediation\verify-patch.ps1 -Save      # before patching, on the healthy app

If no gate is configured the script says so and writes a NOT_CONFIGURED result, so the ticket
comment never implies the app was behaviour-tested.
#>
param(
  [string]$Config = (Join-Path (Get-Location) '.remediation\gate.json'),
  [string]$Ticket,
  [string]$Package,
  [string]$Image,
  [switch]$Save
)
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$gate = Join-Path $here 'gate\gate.mjs'
$dir = Split-Path -Parent $Config

if (-not (Test-Path $Config)) {
  if ($Save) { throw "No gate config at $Config. See remediation\APP-ONBOARDING.md." }
  New-Item -ItemType Directory -Force $dir | Out-Null
  @{ app = (Split-Path -Leaf (Get-Location)); ticket = $Ticket; package = $Package; regressionGate = 'NOT_CONFIGURED'
     checkedAt = (Get-Date).ToString('o'); regressions = @() } | ConvertTo-Json | Set-Content (Join-Path $dir 'gate-result.json')
  "No gate configured ($Config). Behaviour was NOT tested; only the Sysdig re-scan can confirm the CVE fix."
  "To add one: remediation\APP-ONBOARDING.md"
  exit 3
}

if ($Save) { node $gate save --config $Config; exit $LASTEXITCODE }

$extra = @()
if ($Ticket) { $extra += '--ticket', $Ticket }
if ($Package) { $extra += '--package', $Package }
node $gate compare --config $Config @extra
$code = $LASTEXITCODE
if ($code -ne 0) { "`nDo NOT close the ticket. Roll back to the previous image digest or fix forward."; exit 1 }

$ref = if ($Image) { $Image } else { '<image-name>' }
"`nNext 1: Sysdig re-scan check (run_sysql). An empty result means the package is no longer vulnerable:"
"MATCH Image AFFECTED_BY Vulnerability WHERE Image.imageReference CONTAINS '$ref' AND Vulnerability.severity IN ['Critical','High'] AND Vulnerability.name CONTAINS '<CVE-ID>' RETURN DISTINCT Image, Vulnerability;"
"Next 2: node <path-to>\remediation\jira-followup.mjs --ticket $(if ($Ticket) { $Ticket } else { '<KEY>' }) --gate $(Join-Path $dir 'gate-result.json') --pr <url> --commit <sha> --cve <CVE-ID> --rescan clean"
exit 0
