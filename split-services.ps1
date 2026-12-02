# 公司主機：把專案、進銷存、人資拆成各自獨立的服務（只需要執行一次）
#   - 原本的資料夾 → 專案系統（服務 JakerServer，連接埠 8081）＋總機（服務 JakerGateway，佔住原本的 8080）
#   - <原資料夾>-erp → 進銷存（服務 JakerERP，8082）；<原資料夾>-hr → 人資（服務 JakerHR，8083）
#   - 各系統各自更新、各自重新啟動；一個當掉不影響其他。網址（內網、work.jaker-ai.com）都不變。
#   - 資料庫、上傳的檔案都不搬，新的服務指回原本的資料夾。
#   - 新服務沒有全部正常啟動，會自動改回原本的單一服務。
#   用法：對「拆分服務.bat」按右鍵 →「以系統管理員身分執行」
$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $Root
$env:Path = [Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User')
function Say($t) { Write-Host ''; Write-Host "== $t" -ForegroundColor Cyan }
function Fail($t) { Write-Host ''; Write-Host "!! $t" -ForegroundColor Red; Read-Host '按 Enter 結束'; exit 1 }

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) { Fail '請對「拆分服務.bat」按右鍵，選「以系統管理員身分執行」。' }
$EnvFile = Join-Path $Root '.env'
if (-not (Test-Path $EnvFile)) { Fail '找不到 .env，這台好像還沒安裝（請先執行 install.bat）。' }
if (-not (Test-Path (Join-Path $Root 'src\gateway.js'))) { Fail '程式還是舊版，請先執行 update.bat 再來。' }
$node = (Get-Command node -ErrorAction SilentlyContinue)
if (-not $node) { Fail '找不到 Node.js。' }
$node = $node.Source

$Orig = @(Get-Content $EnvFile -Encoding UTF8)
function Get-Val($lines, $key) { $l = $lines | Where-Object { $_ -match "^\s*$key\s*=" } | Select-Object -First 1; if ($l) { ($l -split '=', 2)[1].Trim() } else { '' } }
if ((Get-Val $Orig 'STORE') -eq 'file') { Fail '這台的 .env 是 STORE=file（單機版），不是公司主機。' }
if (Get-Val $Orig 'GATEWAY_ROUTES') { Fail '這台已經拆分過了（.env 裡有 GATEWAY_ROUTES）。' }
# 防呆：拆出去的資料夾（-erp、-hr）不能再拆
if ((Split-Path $Root -Leaf) -match '-(erp|hr)$' -or ((Get-Val $Orig 'SERVICE_NAME') -and (Get-Val $Orig 'SERVICE_NAME') -ne 'JakerServer')) { Fail '這是拆分出去的系統資料夾，不能在這裡執行。請到名稱後面沒有 -erp、-hr 的原本資料夾執行。' }
if (-not (Get-Val $Orig 'APPS')) { Fail '.env 裡沒有 APPS 設定，看起來不是主要資料夾，沒有做任何變更。請把畫面拍給 Claude。' }

$apps = @((Get-Val $Orig 'APPS') -split '[,\s]+' | Where-Object { $_ })
if (-not $apps.Count) { $apps = @('pm') }
if ($apps -notcontains 'pm') { Fail ('這個資料夾目前沒有開專案系統（APPS=' + ($apps -join ',') + '），這個腳本只適用公司主機的主要資料夾。') }
$GwPort = Get-Val $Orig 'PORT'; if (-not $GwPort) { $GwPort = '8080' }
$Ports = [ordered]@{ pm = 8081; erp = 8082; hr = 8083 }
$Names = @{ pm = '專案'; erp = '進銷存'; hr = '人資' }
$Tasks = @{ pm = 'JakerServer'; erp = 'JakerERP'; hr = 'JakerHR' }

# 要拆出去的系統：.env 有開的進銷存、人資；人資沒開的話詢問要不要一起開
$Others = @($apps | Where-Object { $_ -eq 'erp' -or $_ -eq 'hr' })
$HrAdmins = Get-Val $Orig 'HR_ADMINS'
if ($Others -notcontains 'hr') {
  $a = Read-Host '要一起開啟人資系統嗎？(Y/n)'
  if ($a -notmatch '^[Nn]') { $Others += 'hr' }
}
if ($Others -contains 'hr' -and -not $HrAdmins) {
  $HrAdmins = (Read-Host '人資系統的系統管理員員工編號（你自己的工號，例如 JF1140301）').Trim()
}

# 原本的資料與上傳檔案位置（新的服務指回這裡，不用搬）
$DataDir = Get-Val $Orig 'DATA_DIR'; if (-not $DataDir) { $DataDir = 'data' }
if (-not [IO.Path]::IsPathRooted($DataDir)) { $DataDir = [IO.Path]::GetFullPath((Join-Path $Root $DataDir)) }
$DriveDir = Get-Val $Orig 'DRIVE_DIR'
if (-not $DriveDir) { $DriveDir = Join-Path $DataDir 'drive' } elseif (-not [IO.Path]::IsPathRooted($DriveDir)) { $DriveDir = [IO.Path]::GetFullPath((Join-Path $Root $DriveDir)) }
$ErpDrive = Join-Path $DataDir 'erp-drive'

Write-Host ''
Write-Host '將要做的事：' -ForegroundColor Cyan
Write-Host ("  總機（JakerGateway）　連接埠 $GwPort（網址不變）")
Write-Host ("  專案（JakerServer）　 $Root　連接埠 8081")
foreach ($k in $Others) { Write-Host ("  " + $Names[$k] + "（" + $Tasks[$k] + "）　$Root-$k　連接埠 " + $Ports[$k]) }
Write-Host '  轉換時服務會中斷約 1–3 分鐘。'
$a = Read-Host '確定開始？(y/N)'
if ($a -notmatch '^[Yy]') { Fail '已取消，沒有做任何變更。' }

foreach ($k in @('pm') + $Others) {
  if (Get-NetTCPConnection -State Listen -LocalPort $Ports[$k] -ErrorAction SilentlyContinue) { Fail ('連接埠 ' + $Ports[$k] + ' 已經有其他程式在用，沒有做任何變更。請把畫面拍給 Claude。') }
}

# 備份原本的設定（只有系統管理員能讀）
$Stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$BakEnv = Join-Path $DataDir "split-backup-$Stamp.env"
[IO.File]::WriteAllLines($BakEnv, $Orig, (New-Object Text.UTF8Encoding $false))
& icacls $BakEnv /inheritance:r /grant:r '*S-1-5-32-544:F' '*S-1-5-18:F' | Out-Null

function Write-Env($file, $lines) {
  [IO.File]::WriteAllLines($file, $lines, (New-Object Text.UTF8Encoding $false))
  & icacls $file /inheritance:r /grant:r '*S-1-5-32-544:F' '*S-1-5-18:F' | Out-Null
}
function Register-Svc($name, $dir, $script) {
  Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue | Unregister-ScheduledTask -Confirm:$false
  $action = New-ScheduledTaskAction -Execute $node -Argument ('"' + (Join-Path $dir $script) + '"') -WorkingDirectory $dir
  $trigger = New-ScheduledTaskTrigger -AtStartup
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
    -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero)
  $principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
  Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Settings $settings -Principal $principal | Out-Null
}
function Stop-AllNode {
  foreach ($t in @('JakerGateway', 'JakerServer', 'JakerERP', 'JakerHR')) { Stop-ScheduledTask -TaskName $t -ErrorAction SilentlyContinue }
  Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { ([string]$_.CommandLine) -match 'src\\(server|gateway)\.js' } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Seconds 3
}
function Wait-Ok($port) {
  for ($i = 0; $i -lt 40; $i++) {
    Start-Sleep -Seconds 2
    try { $r = Invoke-RestMethod "http://127.0.0.1:$port/healthz" -TimeoutSec 3; if ($r.ok) { return $true } } catch {}
  }
  return $false
}
$Drop = '^\s*(PORT|APPS|HOST|DATA_DIR|DRIVE_DIR|ERP_DRIVE_DIR|SERVICE_NAME|GATEWAY_PORT|GATEWAY_ROUTES|HR_ADMINS)\s*='

try {
  Say '1/4 建立各系統的資料夾'
  foreach ($k in $Others) {
    $dir = "$Root-$k"
    robocopy $Root $dir /E /NFL /NDL /NJH /NJS /NP /XD (Join-Path $Root 'data') (Join-Path $Root '.git') /XF .env | Out-Null
    if ($LASTEXITCODE -ge 8) { throw "複製程式到 $dir 失敗（robocopy $LASTEXITCODE）" }
    New-Item -ItemType Directory (Join-Path $dir 'data\logs') -Force | Out-Null
    $ver = Join-Path $DataDir 'version.txt'; if (Test-Path $ver) { Copy-Item $ver (Join-Path $dir 'data\version.txt') -Force }
    $lines = @($Orig | Where-Object { $_ -notmatch $Drop }) + @(
      ('# 拆分服務：這個資料夾只跑' + $Names[$k] + '系統（' + $Tasks[$k] + '）'),
      ('PORT=' + $Ports[$k]), ('APPS=' + $k), 'HOST=127.0.0.1', ('SERVICE_NAME=' + $Tasks[$k]), ('DRIVE_DIR=' + $DriveDir))
    if ($k -eq 'erp') { $lines += ('ERP_DRIVE_DIR=' + $ErpDrive) }
    if ($k -eq 'hr' -and $HrAdmins) { $lines += ('HR_ADMINS=' + $HrAdmins) }
    Write-Env (Join-Path $dir '.env') $lines
    Write-Host ($Names[$k] + '：' + $dir)
  }

  Say '2/4 停止原本的服務'
  Stop-AllNode

  Say '3/4 設定並啟動新的服務'
  $routes = @('pm=8081') + @($Others | ForEach-Object { $_ + '=' + $Ports[$_] })
  $lines = @($Orig | Where-Object { $_ -notmatch '^\s*(PORT|APPS|HOST|SERVICE_NAME|GATEWAY_PORT|GATEWAY_ROUTES)\s*=' }) + @(
    '# 拆分服務：這個資料夾跑專案系統（JakerServer）和總機（JakerGateway）',
    'PORT=8081', 'APPS=pm', 'HOST=127.0.0.1', 'SERVICE_NAME=JakerServer', ('GATEWAY_PORT=' + $GwPort), ('GATEWAY_ROUTES=' + ($routes -join ',')))
  Write-Env $EnvFile $lines
  Register-Svc 'JakerServer' $Root 'src\server.js'
  Register-Svc 'JakerGateway' $Root 'src\gateway.js'
  foreach ($k in $Others) { Register-Svc $Tasks[$k] "$Root-$k" 'src\server.js' }
  foreach ($t in @('JakerGateway', 'JakerServer') + @($Others | ForEach-Object { $Tasks[$_] })) { Start-ScheduledTask -TaskName $t }

  Say '4/4 確認服務'
  $bad = @()
  foreach ($k in @('pm') + $Others) { if (Wait-Ok $Ports[$k]) { Write-Host ($Names[$k] + '：正常') -ForegroundColor Green } else { $bad += $k; Write-Host ($Names[$k] + '：沒有啟動') -ForegroundColor Red } }
  if (-not (Wait-Ok $GwPort)) { $bad += 'gateway'; Write-Host '總機：沒有啟動' -ForegroundColor Red } else { Write-Host '總機：正常' -ForegroundColor Green }
  if ($bad.Count) { throw ('有服務沒有啟動：' + ($bad -join '、')) }
} catch {
  Write-Host ''
  Write-Host ('!! ' + $_.Exception.Message) -ForegroundColor Red
  Write-Host '改回原本的單一服務…' -ForegroundColor Yellow
  Stop-AllNode
  foreach ($t in @('JakerGateway', 'JakerERP', 'JakerHR')) { Get-ScheduledTask -TaskName $t -ErrorAction SilentlyContinue | Unregister-ScheduledTask -Confirm:$false }
  Write-Env $EnvFile $Orig
  Register-Svc 'JakerServer' $Root 'src\server.js'
  Start-ScheduledTask -TaskName 'JakerServer'
  if (Wait-Ok $GwPort) { Fail '已改回原本的單一服務，系統正常運作。請把上面的紅字和 data\logs 裡的 server.log 最後幾行傳給 Claude。' }
  Fail ("改回後服務仍沒有啟動。原本的設定備份在 $BakEnv，請把畫面拍給 Claude。")
}

Write-Host ''
Write-Host '拆分完成！網址都不變：' -ForegroundColor Green
foreach ($k in @('pm') + $Others) { Write-Host ("  " + $Names[$k] + "：http://localhost:$GwPort/$k/") }
Write-Host ''
Write-Host '之後每個系統各自更新：在各系統的「系統更新」頁按更新，只會更新、重新啟動那一個系統。'
Write-Host ('在主機上手動更新：到各自的資料夾執行 update.bat（' + (@($Root) + @($Others | ForEach-Object { "$Root-$_" }) -join '、') + '）。')
Read-Host '按 Enter 結束'
