# Quick PATH refresh script - can be sourced in any PowerShell session
# Usage: . .\refresh-path.ps1
$env:Path = [System.Environment]::GetEnvironmentVariable("Path","Machine") + ";" + [System.Environment]::GetEnvironmentVariable("Path","User")
Write-Host "PATH refreshed. Node.js version:" -NoNewline
node --version
Write-Host "npm version:" -NoNewline
npm --version
