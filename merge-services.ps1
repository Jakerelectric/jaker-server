# 還原成拆分前的單一服務（拆分服務.bat 的反向動作）
#   - 停止並移除 JakerGateway、JakerERP、JakerHR
#   - 原資料夾的 .env 換回拆分前的備份（data\split-backup-*.env），JakerServer 跑回原本的連接埠
#   - -erp、-hr 資料夾不刪（裡面的記錄檔可以拿來查原因）
#   用法：對「還原單一服務.bat」按右鍵 →「以系統管理員身分執行」
$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $Root
$env:Path = [Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User')
function Say($t) { Write-Host ''; Write-Host "== $t" -ForegroundColor Cyan }
function Fail($t) { Write-Host ''; Write-Host "!! $t" -ForegroundColor Red; Read-Host '按 Enter 結束'; exit 1 }
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) { Fail '請對「還原單一服務.bat」按右鍵，選「以系統管理員身分執行」。' }
$node = (Get-Command node -ErrorAction SilentlyContinue); if (-not $node) { Fail '找不到 Node.js。' }; $node = $node.Source
$EnvFile = Join-Path $Root '.env'
$Cur = @(Get-Content $EnvFile -Encoding UTF8)
function Get-Val($lines, $key) { $l = $lines | Where-Object { $_ -match "^\s*$key\s*=" } | Select-Object -First 1; if ($l) { ($l -split '=', 2)[1].Trim() } else { '' } }
$DataDir = Get-Val $Cur 'DATA_DIR'; if (-not $DataDir) { $DataDir = 'data' }
if (-not [IO.Path]::IsPathRooted($DataDir)) { $DataDir = [IO.Path]::GetFullPath((Join-Path $Root $DataDir)) }
$Bak = Get-ChildItem $DataDir -Filter 'split-backup-*.env' -ErrorAction SilentlyContinue | Sort-Object Name -Descending | Select-Object -First 1
if (-not $Bak) { Fail '找不到拆分前的設定備份（data\split-backup-*.env），沒有做任何變更。請把畫面拍給 Claude。' }
$Orig = @(Get-Content $Bak.FullName -Encoding UTF8)
$Port = Get-Val $Orig 'PORT'; if (-not $Port) { $Port = '8080' }
Write-Host ('使用備份：' + $Bak.Name + '（連接埠 ' + $Port + '，APPS=' + (Get-Val $Orig 'APPS') + '）')

Say '1/3 停止所有服務'
foreach ($t in @('JakerGateway', 'JakerServer', 'JakerERP', 'JakerHR')) { Stop-ScheduledTask -TaskName $t -ErrorAction SilentlyContinue }
Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { ([string]$_.CommandLine) -match 'src\\(server|gateway)\.js' } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Start-Sleep -Seconds 3
foreach ($t in @('JakerGateway', 'JakerERP', 'JakerHR', 'JakerERPUpdate', 'JakerHRUpdate')) { Get-ScheduledTask -TaskName $t -ErrorAction SilentlyContinue | Unregister-ScheduledTask -Confirm:$false }

Say '2/3 換回原本的設定'
[IO.File]::WriteAllLines($EnvFile, $Orig, (New-Object Text.UTF8Encoding $false))
& icacls $EnvFile /inheritance:r /grant:r '*S-1-5-32-544:F' '*S-1-5-18:F' | Out-Null
Get-ScheduledTask -TaskName 'JakerServer' -ErrorAction SilentlyContinue | Unregister-ScheduledTask -Confirm:$false
$action = New-ScheduledTaskAction -Execute $node -Argument ('"' + (Join-Path $Root 'src\server.js') + '"') -WorkingDirectory $Root
$trigger = New-ScheduledTaskTrigger -AtStartup
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
  -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero)
$principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
Register-ScheduledTask -TaskName 'JakerServer' -Action $action -Trigger $trigger -Settings $settings -Principal $principal | Out-Null
Start-ScheduledTask -TaskName 'JakerServer'

Say '3/3 確認服務'
for ($i = 0; $i -lt 40; $i++) {
  Start-Sleep -Seconds 2
  try { $r = Invoke-RestMethod "http://127.0.0.1:$Port/healthz" -TimeoutSec 3; if ($r.ok) { Write-Host ('已還原成單一服務，正常運作：' + ($r.apps -join '、')) -ForegroundColor Green; Read-Host '按 Enter 結束'; exit 0 } } catch {}
}
Fail '服務沒有啟動，請把 data\logs\server.log 最後幾行拍給 Claude。'
