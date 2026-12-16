param(
  [int]$Port = 8080
)

$ErrorActionPreference = "Stop"
$ProjectDir = Split-Path -Parent $MyInvocation.MyCommand.Path

$Candidates = @(
  "$env:LOCALAPPDATA\Python\bin\python3.exe",
  "$env:LOCALAPPDATA\Python\bin\python.exe",
  "python3",
  "python",
  "py"
)

$PythonCmd = $null
foreach ($cmd in $Candidates) {
  if ($cmd -like "*\*") {
    if (Test-Path $cmd) { $PythonCmd = $cmd; break }
  } else {
    $found = Get-Command $cmd -ErrorAction SilentlyContinue
    if ($found -and $found.Source -notlike "*WindowsApps*") {
      $PythonCmd = $found.Source
      break
    }
  }
}

if (-not $PythonCmd) {
  Write-Error "Python 3 was not found. Install Python 3 or host this folder on GitHub Pages / Netlify / Cloudflare Pages."
  exit 1
}

Write-Host ""
Write-Host "Drive Music Player running at:" -ForegroundColor Cyan
Write-Host "  http://localhost:$Port" -ForegroundColor Green
Write-Host ""
Write-Host "Press Ctrl+C to stop." -ForegroundColor DarkGray

Set-Location $ProjectDir
& $PythonCmd -m http.server $Port --bind 127.0.0.1
