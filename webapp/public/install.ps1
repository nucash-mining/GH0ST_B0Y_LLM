# GH0ST_B0Y Node Agent Installer for Windows
# Usage (PowerShell): & ([scriptblock]::Create((irm https://llm.wattxchange.app/install.ps1))) -Token "YOUR_TOKEN"
# Get YOUR_TOKEN from https://llm.wattxchange.app/contribute/

param(
  [string]$Token = $env:GHOSTBOY_TOKEN,
  [string]$Api = $(if ($env:GHOSTBOY_API) { $env:GHOSTBOY_API } else { "https://llm-api.wattxchange.app" }),
  [string]$Site = $(if ($env:GHOSTBOY_SITE) { $env:GHOSTBOY_SITE } else { "https://llm.wattxchange.app" })
)

Write-Host ""
Write-Host "  GH0ST_B0Y EV-LLM Node Agent" -ForegroundColor Cyan
Write-Host "  Installer for Windows" -ForegroundColor DarkCyan
Write-Host ""

# Check Python
if (-not (Get-Command python -ErrorAction SilentlyContinue)) {
    Write-Host "[-] Python 3 required. Download from https://python.org" -ForegroundColor Red
    Write-Host "    Make sure to check 'Add Python to PATH' during install."
    exit 1
}

$InstallDir = "$env:USERPROFILE\.ghostboy"
New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null

Write-Host "[+] Downloading agent..." -ForegroundColor Cyan
Invoke-WebRequest "$Site/ghostboy-agent.py" -OutFile "$InstallDir\ghostboy-agent.py"

if (-not (Get-Command ollama -ErrorAction SilentlyContinue)) {
    Write-Host "[!] Ollama is not installed. Install it from https://ollama.com/download/windows and re-run." -ForegroundColor Yellow
    exit 1
}

Write-Host "[+] Installing Python dependencies..." -ForegroundColor Cyan
python -m pip install rich --quiet

if (-not $Token) {
    Write-Host ""
    Write-Host "[?] Enter your agent token from the /contribute page:" -ForegroundColor Yellow
    $Token = Read-Host
}

# Create launcher batch file
@"
@echo off
python "$InstallDir\ghostboy-agent.py" --token $Token --api $Api
pause
"@ | Out-File -FilePath "$InstallDir\start.bat" -Encoding ASCII

# Create scheduled task for auto-start
$TaskName = "GhostBoyAgent"
$Action = New-ScheduledTaskAction -Execute "python" -Argument "`"$InstallDir\ghostboy-agent.py`" --headless --token $Token --api $Api"
$Trigger = New-ScheduledTaskTrigger -AtLogOn
$Settings = New-ScheduledTaskSettingsSet -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)
Register-ScheduledTask -TaskName $TaskName -Action $Action -Trigger $Trigger -Settings $Settings -Force | Out-Null

Write-Host ""
Write-Host "[OK] GH0ST_B0Y Node Agent installed at $InstallDir" -ForegroundColor Green
Write-Host ""
Write-Host "  Run now:        $InstallDir\start.bat" -ForegroundColor White
Write-Host "  Auto-starts at login (Task Scheduler: $TaskName)" -ForegroundColor DarkGray
Write-Host ""
