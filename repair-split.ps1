# 修復拆分後的進銷存、人資設定（拆分服務.bat 第一版的錯：.env 的 PORT、APPS 等設定被併成一行註解，服務起不來）
#   只改 <原資料夾>-erp、<原資料夾>-hr 的 .env，再重新啟動 JakerERP、JakerHR；專案系統和總機不動
#   用法：對「修復拆分服務.bat」按右鍵 →「以系統管理員身分執行」
$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $Root
function Say($t) { Write-Host ''; Write-Host "== $t" -ForegroundColor Cyan }
function Fail($t) { Write-Host ''; Write-Host "!! $t" -ForegroundColor Red; Read-Host '按 Enter 結束'; exit 1 }
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) { Fail '請對「修復拆分服務.bat」按右鍵，選「以系統管理員身分執行」。' }
function Get-Val($lines, $key) { $l = $lines | Where-Object { $_ -match "^\s*$key\s*=" } | Select-Object -First 1; if ($l) { ($l -split '=', 2)[1].Trim() } else { '' } }
$RootEnv = @(Get-Content (Join-Path $Root '.env') -Encoding UTF8)
$Routes = Get-Val $RootEnv 'GATEWAY_ROUTES'
if (-not $Routes) { Fail '這個資料夾沒有拆分過（.env 沒有 GATEWAY_ROUTES），不用修復。' }
$DataDir = Get-Val $RootEnv 'DATA_DIR'; if (-not $DataDir) { $DataDir = 'data' }
if (-not [IO.Path]::IsPathRooted($DataDir)) { $DataDir = [IO.Path]::GetFullPath((Join-Path $Root $DataDir)) }
$DriveDir = Get-Val $RootEnv 'DRIVE_DIR'
if (-not $DriveDir) { $DriveDir = Join-Path $DataDir 'drive' } elseif (-not [IO.Path]::IsPathRooted($DriveDir)) { $DriveDir = [IO.Path]::GetFullPath((Join-Path $Root $DriveDir)) }
$Names = @{ erp = '進銷存'; hr = '人資' }
$Tasks = @{ erp = 'JakerERP'; hr = 'JakerHR' }
$Ports = @{}
foreach ($x in ($Routes -split '[,\s]+')) { if ($x -match '^([a-z]+)=(\d+)$') { $Ports[$Matches[1]] = $Matches[2] } }

$todo = @()
foreach ($k in @('erp', 'hr')) {
  $dir = "$Root-$k"
  if (-not $Ports.ContainsKey($k) -or -not (Test-Path (Join-Path $dir '.env'))) { continue }
  $old = @(Get-Content (Join-Path $dir '.env') -Encoding UTF8)
  $keep = @($old | Where-Object { $_ -notmatch '^\s*#\s*拆分服務' -and $_ -notmatch '^\s*(PORT|APPS|HOST|SERVICE_NAME|DRIVE_DIR|GATEWAY_PORT|GATEWAY_ROUTES)\s*=' })
  $new = $keep
  $new += ('# 拆分服務：這個資料夾只跑' + $Names[$k] + '系統（' + $Tasks[$k] + '）')
  $new += ('PORT=' + $Ports[$k])
  $new += ('APPS=' + $k)
  $new += 'HOST=127.0.0.1'
  $new += ('SERVICE_NAME=' + $Tasks[$k])
  $new += ('DRIVE_DIR=' + $DriveDir)
  if ($k -eq 'erp' -and -not (Get-Val $keep 'ERP_DRIVE_DIR')) { $new += ('ERP_DRIVE_DIR=' + (Join-Path $DataDir 'erp-drive')) }
  $todo += [pscustomobject]@{ k = $k; dir = $dir; lines = $new }
}
if (-not $todo.Count) { Fail ('找不到需要修復的資料夾（' + $Root + '-erp、' + $Root + '-hr）。請把畫面拍給 Claude。') }

Say '1/2 修正設定'
foreach ($t in $todo) {
  $f = Join-Path $t.dir '.env'
  Copy-Item $f ($f + '.bad') -Force
  [IO.File]::WriteAllLines($f, [string[]]$t.lines, (New-Object Text.UTF8Encoding $false))
  & icacls $f /inheritance:r /grant:r '*S-1-5-32-544:F' '*S-1-5-18:F' | Out-Null
  & icacls ($f + '.bad') /inheritance:r /grant:r '*S-1-5-32-544:F' '*S-1-5-18:F' | Out-Null
  Write-Host ($Names[$t.k] + '：PORT=' + (Get-Val $t.lines 'PORT') + '　APPS=' + (Get-Val $t.lines 'APPS'))
}

Say '2/2 重新啟動'
$bad = @()
foreach ($t in $todo) {
  $task = $Tasks[$t.k]
  Stop-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue
  $me = (Join-Path $t.dir 'src\server.js').ToLower()
  Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { ([string]$_.CommandLine).ToLower().Contains($me) } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Seconds 2
  Start-ScheduledTask -TaskName $task
  $ok = $false
  for ($i = 0; $i -lt 40; $i++) {
    Start-Sleep -Seconds 2
    try { $r = Invoke-RestMethod ('http://127.0.0.1:' + $Ports[$t.k] + '/healthz') -TimeoutSec 3; if ($r.ok -and ($r.apps -contains $t.k)) { $ok = $true; break } } catch {}
  }
  if ($ok) { Write-Host ($Names[$t.k] + '：正常') -ForegroundColor Green } else { $bad += $Names[$t.k]; Write-Host ($Names[$t.k] + '：沒有啟動') -ForegroundColor Red }
}
if ($bad.Count) { Fail ('還是沒有啟動：' + ($bad -join '、') + '。請把該資料夾 data\logs\server.log 最後幾行拍給 Claude；要先恢復使用可以執行「還原單一服務.bat」。') }
Write-Host ''
Write-Host '修復完成，進銷存、人資都正常運作了。' -ForegroundColor Green
Read-Host '按 Enter 結束'
