# GH0ST_B0Y Node Agent Installer for Windows
# Usage (PowerShell): & ([scriptblock]::Create((irm https://llm.wattxchange.app/install.ps1))) -Token "YOUR_TOKEN"
# Add -Science yes to do GooseCoin science on the GPU while nobody uses the LLM, or -Science no to turn it off.
# Without it the installer asks. Unattended: put your Kessler@Home account key in $env:KESSLER_KEY.
# Get YOUR_TOKEN from https://llm.wattxchange.app/contribute/

param(
  [string]$Token = $env:GHOSTBOY_TOKEN,
  [string]$Api = $(if ($env:GHOSTBOY_API) { $env:GHOSTBOY_API } else { "https://llm-api.wattxchange.app" }),
  [string]$Site = $(if ($env:GHOSTBOY_SITE) { $env:GHOSTBOY_SITE } else { "https://llm.wattxchange.app" }),
  [string]$Science = "",
  [int]$ScienceShare = 0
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
python -m pip install rich cryptography --quiet

if (-not $Token) {
    Write-Host ""
    Write-Host "[?] Enter your agent token from the /contribute page:" -ForegroundColor Yellow
    $Token = Read-Host
}

# GooseCoin science: Kessler@Home on the GPU while nobody uses the LLM. The agent runs a BOINC client of its own for it,
# so a BOINC you already use is left alone. Anything missing only skips science, never the install.
$SciDir = "$InstallDir\science"
$SciArgs = ""
function Get-ScienceArgs {
    $old = 0
    if ((Test-Path "$InstallDir\start.bat") -and ((Get-Content "$InstallDir\start.bat" -Raw) -match '--science-share (\d+)')) { $old = [int]$Matches[1] }
    $answer = $Science
    if (-not $answer) {
        Write-Host ""
        Write-Host "[?] Do GooseCoin science when your GPU is free?" -ForegroundColor Yellow
        Write-Host "    Your GPU simulates space debris for Kessler@Home whenever nobody is using the LLM: not you, and not"
        Write-Host "    anyone else on the network. LLM work always goes first. It also uses one CPU core. You need a free Kessler@Home account."
        if ($old) { $answer = Read-Host "    It is on now. Keep it on? [Y/n]"; if (-not $answer) { $answer = "y" } }
        else { $answer = Read-Host "    Turn it on? [y/N]" }
    }
    if ($answer -notmatch '^[Yy]') { return "" }

    $key = ""
    $state = "$SciDir\client_state.xml"
    # the agent deletes the key file once Kessler@Home has accepted the key
    if ((Test-Path "$SciDir\kessler_key") -or -not ((Test-Path $state) -and (Select-String -Path $state -Pattern "kesslerathome.org" -Quiet))) {
        $key = "$env:KESSLER_KEY"
        if (-not $key) {
            Write-Host ""
            Write-Host "    Your account key is under Account keys on https://kesslerathome.org/home.php"
            Write-Host "    It is a number, _ and 32 letters and digits. Never enter your password here."
            Write-Host "    No account yet? Sign up at https://kesslerathome.org/signup.php"
        }
        for ($i = 0; $key -cnotmatch '^[0-9]{1,12}_[0-9a-f]{32}$' -and $i -lt 3; $i++) {
            if ($key) { Write-Host "[!] That is not an account key." -ForegroundColor Yellow }
            $hidden = Read-Host "    Account key (hidden; press Enter to skip science)" -AsSecureString
            $key = (New-Object System.Net.NetworkCredential("", $hidden)).Password.Trim()
            if (-not $key) { break }
        }
        if ($key -cnotmatch '^[0-9]{1,12}_[0-9a-f]{32}$') {
            Write-Host "[!] No Kessler@Home account key, so science stays off. Run this installer again to turn it on." -ForegroundColor Yellow
            return ""
        }
    }
    $share = $ScienceShare
    if (-not $share) {
        $share = if ($old) { $old } else { 70 }
        if (-not $Science) {
            $typed = (Read-Host "    How much of the time may science use the GPU? Lower is cooler. 10 to 100 percent [$share]").Trim(" %")
            if ($typed) { $share = if ($typed -match '^\d{2,3}$') { [int]$typed } else { 0 } }
        }
    }
    if ($share -lt 10 -or $share -gt 100) { Write-Host "[!] Not a number from 10 to 100: using 70." -ForegroundColor Yellow; $share = 70 }

    $boinc = "$env:ProgramFiles\BOINC\boinc.exe"
    if (-not (Test-Path $boinc) -and (Get-Command winget -ErrorAction SilentlyContinue)) {
        Write-Host "[+] Installing BOINC, which runs the science..." -ForegroundColor Cyan
        winget install --id UCBerkeley.BOINC -e --accept-package-agreements --accept-source-agreements | Out-Host
    }
    if (-not (Test-Path $boinc)) {
        Write-Host "[!] BOINC is not installed, so science stays off. Get it from https://boinc.berkeley.edu/download.php and run this installer again." -ForegroundColor Yellow
        return ""
    }
    New-Item -ItemType Directory -Force -Path $SciDir | Out-Null
    if ($key) { Set-Content -Path "$SciDir\kessler_key" -Value $key -Encoding ASCII }   # the agent deletes it once signed in
    return "--science `"$SciDir`" --science-port 31417 --science-client `"$boinc`" --science-share $share"
}
$SciArgs = Get-ScienceArgs

# Create launcher batch file
@"
@echo off
python "$InstallDir\ghostboy-agent.py" --token $Token --api $Api $SciArgs
pause
"@ | Out-File -FilePath "$InstallDir\start.bat" -Encoding ASCII

# Create scheduled task for auto-start
$TaskName = "GhostBoyAgent"
$Action = New-ScheduledTaskAction -Execute "python" -Argument "`"$InstallDir\ghostboy-agent.py`" --headless --token $Token --api $Api $SciArgs"
$Trigger = New-ScheduledTaskTrigger -AtLogOn
$Settings = New-ScheduledTaskSettingsSet -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)
Register-ScheduledTask -TaskName $TaskName -Action $Action -Trigger $Trigger -Settings $Settings -Force | Out-Null

Write-Host ""
Write-Host "[OK] GH0ST_B0Y Node Agent installed at $InstallDir" -ForegroundColor Green
Write-Host ""
if ($SciArgs) {
    Write-Host "  Science:        on. Run this installer again to change it." -ForegroundColor White
    Write-Host "                  To be paid GOOSE, link your Kessler@Home account to your address in the GooseCoin wallet." -ForegroundColor DarkGray
}
Write-Host "  Run now:        $InstallDir\start.bat" -ForegroundColor White
Write-Host "  Auto-starts at login (Task Scheduler: $TaskName)" -ForegroundColor DarkGray
Write-Host ""
