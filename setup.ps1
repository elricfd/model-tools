# model-tools on Windows: git, node and Claude Code if missing, the jev key, then install.mjs (the same installer
# macOS and Linux run directly). Safe to rerun.
# run: powershell -ExecutionPolicy Bypass -File setup.ps1 [-Fastsh] [-DryRun] [-Force]
#   -Fastsh  the fastsh MCP shell (pinned release, sha256 checked; rules, no hooks)
#   -DryRun  print what install.mjs would do, change nothing
#   -Force   replace files that differ from the repo, keeping <file>.bak
# sharp-search (web search MCP) is set up when Docker Desktop is installed; install it first if you want it.
param([switch]$Fastsh, [switch]$DryRun, [switch]$Force)
$dir = $PSScriptRoot

function Refresh-Path { $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User') }
function Have($c) { [bool](Get-Command $c -ErrorAction SilentlyContinue) }
function X { $exe = $args[0]; $rest = @($args | Select-Object -Skip 1); & $exe @rest 2>&1 | ForEach-Object { "$_" } }

# jev key first so the rest can run unattended; hidden input, never logged
if (-not $DryRun -and -not [Environment]::GetEnvironmentVariable('TYPESAFE_API_KEY', 'User')) {
    $s = Read-Host 'Paste TypeSafe API key (hidden; Enter to skip)' -AsSecureString
    $k = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($s))
    if ($k) { [Environment]::SetEnvironmentVariable('TYPESAFE_API_KEY', $k, 'User'); $env:TYPESAFE_API_KEY = $k }
}

Start-Transcript "$HOME\.model-tools-setup.log" -Force | Out-Null
"key set: $([bool][Environment]::GetEnvironmentVariable('TYPESAFE_API_KEY', 'User'))"

"== prereqs"
foreach ($p in @('git', 'Git.Git'), @('node', 'OpenJS.NodeJS.LTS')) {
    if (Have $p[0]) { "$($p[0]) present" }
    elseif ($DryRun) { "would install $($p[1]) with winget" }
    else { X winget install -e --id $p[1] --silent --accept-source-agreements --accept-package-agreements; Refresh-Path }
}

"== claude code"
if (-not (Have 'claude') -and -not $DryRun) {
    X powershell -NoProfile -ExecutionPolicy Bypass -Command "irm https://claude.ai/install.ps1 | iex"
    $bin = "$HOME\.local\bin"
    $up = [Environment]::GetEnvironmentVariable('Path', 'User')
    if ($up -notlike "*$bin*") { [Environment]::SetEnvironmentVariable('Path', "$up;$bin", 'User') }
    Refresh-Path
}
# jev.cmd goes in the same folder as claude.exe
if (-not (([Environment]::GetEnvironmentVariable('Path', 'User')) -like "*$HOME\.local\bin*")) { "note: add $HOME\.local\bin to your Path for jev.cmd" }

"== install.mjs"
$flags = @()
if ($Fastsh) { $flags += '--fastsh' }
if ($DryRun) { $flags += '--dry-run' }
if ($Force) { $flags += '--force' }
if (-not (Have 'node')) { "node not found: install Node.js LTS (winget install -e --id OpenJS.NodeJS.LTS), then rerun"; Stop-Transcript | Out-Null; exit 1 }
& node "$dir\install.mjs" @flags 2>&1 | ForEach-Object { "$_" }
$code = $LASTEXITCODE
if ($null -eq $code) { $code = 1 }

"== done (install.mjs exit $code)"
Stop-Transcript | Out-Null
exit $code
