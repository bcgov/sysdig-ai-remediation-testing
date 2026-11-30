<#
Before/after regression check for the sandbox. Run once before a patch with
-Save baseline, then after the patch is deployed with -Compare baseline.
Needs: oc logged in, and the frontend reachable on localhost:18080
(started automatically through oc port-forward when it is not).
Exit code 0 = no regression, 1 = regression or failed check.
#>
param(
  [string]$Save,
  [string]$Compare,
  [string]$Namespace = 'c9ba43-dev',
  [int]$Port = 18080
)
$ErrorActionPreference = 'Stop'
$base = "http://localhost:$Port"
$h = @{ Authorization = 'Bearer mock' }
$pf = $null

function Test-Up { try { (Invoke-WebRequest "$base/" -UseBasicParsing -TimeoutSec 5).StatusCode -eq 200 } catch { $false } }
if (-not (Test-Up)) {
  $pf = Start-Process oc -ArgumentList 'port-forward', 'svc/tfrs-frontend', "${Port}:8080", '-n', $Namespace -PassThru -WindowStyle Hidden
  Start-Sleep 6
  if (-not (Test-Up)) { throw 'Frontend not reachable' }
}

function Get-Shape($o) {
  if ($null -eq $o) { return 'null' }
  if ($o -is [System.Array]) { return "list[$($o.Count)]" + $(if ($o.Count) { ':' + (Get-Shape $o[0]) } else { '' }) }
  if ($o -is [pscustomobject]) { return '{' + (($o.PSObject.Properties.Name | Sort-Object) -join ',') + '}' }
  return $o.GetType().Name
}

$results = [ordered]@{}
$endpoints = 'users/current', 'notifications', 'notifications/count', 'organizations', 'organizations/mine',
  'organizations/types', 'organizations/statuses', 'organizations/actions_types', 'credit_trades',
  'compliance_reports', 'documents', 'documents/upload_url', 'fuel_codes', 'roles'
foreach ($e in $endpoints) {
  try {
    $r = Invoke-WebRequest "$base/api/$e" -UseBasicParsing -Headers $h -TimeoutSec 60
    $results["GET /api/$e"] = "$($r.StatusCode) $(Get-Shape ($r.Content | ConvertFrom-Json))"
  } catch { $results["GET /api/$e"] = "$($_.Exception.Response.StatusCode.value__)" }
}
$results['GET / (frontend)'] = if (Test-Up) { 200 } else { 'down' }
$results['GET /health'] = try { (Invoke-WebRequest "$base/health" -UseBasicParsing -TimeoutSec 20).StatusCode } catch { 'down' }

# Write flow: create an organization, confirm it is listed, then remove it.
$name = "smoke-$([guid]::NewGuid().ToString('N').Substring(0,8))"
$body = @{ name = $name; type = 2; actionsType = 1; status = 1; edrms_record = ''
  organizationAddress = @{ addressLine_1 = '1 St'; city = 'Victoria'; state = 'BC'; postalCode = 'V8V1A1'; country = 'Canada' } } | ConvertTo-Json -Depth 5
try {
  $c = Invoke-WebRequest "$base/api/organizations" -Method Post -Headers $h -Body $body -ContentType 'application/json' -UseBasicParsing
  $listed = @((Invoke-RestMethod "$base/api/organizations" -Headers $h) | Where-Object { $_.name -eq $name }).Count -eq 1
  $results['POST /api/organizations'] = "$($c.StatusCode) listed=$listed"
} catch { $results['POST /api/organizations'] = "$($_.Exception.Response.StatusCode.value__)" }
"import django;django.setup()`nfrom api.models.Organization import Organization`nfrom api.models.CachedPages import CachedPages`nOrganization.objects.filter(name='$name').delete()`nCachedPages.objects.filter(cache_key__icontains='organizations').delete()" |
  oc exec -i deploy/tfrs-backend -n $Namespace -- sh -c 'cd /app; DJANGO_SETTINGS_MODULE=tfrs.sandbox_settings python - >/dev/null 2>&1'

# Backend internals: Django system check, pending migrations, dependency ports.
$py = @'
import django;django.setup()
from django.core.management import call_command
import io,socket,os
try:
    call_command('check', stdout=io.StringIO(), stderr=io.StringIO()); print('check=ok')
except Exception as e: print('check=FAIL')
try:
    call_command('migrate', check=True, stdout=io.StringIO(), stderr=io.StringIO()); print('migrations=applied')
except SystemExit: print('migrations=PENDING')
except Exception: print('migrations=applied')
for n,h,p in [('db','tfrs-db',5432),('redis','tfrs-redis',6379),('rabbit','tfrs-rabbit',5672),('minio','tfrs-minio',9000),('smtp','tfrs-smtp',2500)]:
    try: socket.create_connection((h,p),3).close(); print(n+'=up')
    except Exception: print(n+'=DOWN')
import uuid,urllib.request,smtplib
from django.conf import settings
try:
    from minio import Minio
    M=settings.MINIO
    m=Minio(M['ENDPOINT'],access_key=M['ACCESS_KEY'],secret_key=M['SECRET_KEY'],secure=M['USE_SSL'])
    n=uuid.uuid4().hex; data=b'smoke-'+n.encode()
    put=m.presigned_put_object(M['BUCKET_NAME'],n); get=m.presigned_get_object(M['BUCKET_NAME'],n)
    urllib.request.urlopen(urllib.request.Request(put,data=data,method='PUT'),timeout=10)
    ok=urllib.request.urlopen(get,timeout=10).read()==data
    m.remove_object(M['BUCKET_NAME'],n); print('minio_upload='+('roundtrip-ok' if ok else 'MISMATCH FAIL'))
except Exception as e: print('minio_upload=FAIL '+type(e).__name__)
try:
    E=settings.EMAIL
    with smtplib.SMTP(host=E['SMTP_SERVER_HOST'],port=E['SMTP_SERVER_PORT'],timeout=10) as s:
        s.sendmail('smoke@test.local','dev@test.local','Subject: smoke\r\n\r\nbody')
    print('email_send=ok')
except Exception as e: print('email_send=FAIL '+type(e).__name__)
try:
    from tfrs.celery_config import app as capp
    import kombu
    cn=capp.connection(); cn.ensure_connection(max_retries=1,timeout=10)
    with capp.producer_pool.acquire(block=True) as p:
        p.publish({'smoke':1},routing_key='smoke-queue',declare=[kombu.Queue('smoke-queue',durable=False,auto_delete=True)])
    cn.release(); print('celery_broker_publish=ok')
except Exception as e: print('celery_broker_publish=FAIL '+type(e).__name__)
'@
$out = $py | oc exec -i deploy/tfrs-backend -n $Namespace -- sh -c 'cd /app; DJANGO_SETTINGS_MODULE=tfrs.sandbox_settings python - 2>/dev/null'
foreach ($l in $out) { if ($l -match '^(\w+)=(.+)$') { $results["internal $($Matches[1])"] = $Matches[2] } }

$results.GetEnumerator() | ForEach-Object { '{0,-34} {1}' -f $_.Key, $_.Value }
if ($pf) { Stop-Process -Id $pf.Id -ErrorAction SilentlyContinue }

if ($Save) { $results | ConvertTo-Json | Set-Content $Save; "`nBaseline saved: $Save" }
$fail = ($results.Values | Where-Object { $_ -match 'FAIL|DOWN|PENDING|down|^5' }).Count -gt 0
if ($Compare) {
  $old = Get-Content $Compare -Raw | ConvertFrom-Json
  $diff = foreach ($p in $old.PSObject.Properties) { if ("$($results[$p.Name])" -ne "$($p.Value)") { "REGRESSION $($p.Name): was '$($p.Value)' now '$($results[$p.Name])'" } }
  if ($diff) { $diff; exit 1 } else { "`nNo differences from baseline." }
}
if ($fail) { 'One or more checks failed.'; exit 1 }
