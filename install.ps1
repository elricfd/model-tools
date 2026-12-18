# model-tools on Windows in one line (PowerShell):  irm https://raw.githubusercontent.com/elricfd/model-tools/main/install.ps1 | iex
# installs whatever is missing with winget (Git, Node LTS, GitHub CLI, Python, Rust and the C++ build tools it links with),
# clones the repo, and opens the GUI installer (keys, setup, GitHub & agent logins, Codeg).
# Pass --cli or setup.mjs args for terminal mode:  & ([scriptblock]::Create((irm https://raw.githubusercontent.com/elricfd/model-tools/main/install.ps1))) --dry-run
# $env:MODEL_TOOLS_DIR picks the folder (default ~\Documents\Github\model-tools)
$ErrorActionPreference = 'Stop'
$repo = 'https://github.com/elricfd/model-tools.git'
$dir = if ($env:MODEL_TOOLS_DIR) { $env:MODEL_TOOLS_DIR } else { Join-Path $HOME 'Documents\Github\model-tools' }
$setupArgs = @($args)

function Say($m) { Write-Host "`n$m" -ForegroundColor White }
function Has($c) { [bool](Get-Command $c -ErrorAction SilentlyContinue) }
# true when the native command exits 0; a missing command or the Microsoft Store python stub counts as false
function Ok([scriptblock]$b) { try { & $b *> $null; $LASTEXITCODE -eq 0 } catch { $false } }
# winget installs land in the machine and user Path, which this session read before they existed
function Sync-Path { $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User') + ";$HOME\.cargo\bin" }
function Add-Package($id, [string[]]$extra = @()) {
  Say "winget install $id"
  winget install --id $id --exact --silent --accept-package-agreements --accept-source-agreements @extra
  # 0 installed; -1978335189 already installed, nothing newer
  if ($LASTEXITCODE -ne 0 -and $LASTEXITCODE -ne -1978335189) { throw "winget install $id failed ($LASTEXITCODE)" }
  Sync-Path
}

if (-not (Has winget)) { throw 'winget is missing: install App Installer from the Microsoft Store, then run this again' }
Sync-Path
Say 'Installing what is missing (Windows may ask to allow changes for each one)'
if (-not (Has git)) { Add-Package 'Git.Git' }
# setup needs Node 22.5+ (node:sqlite in codeg-config) and Python 3.10+ (sci-hub server)
$node = try { [version](node -p 'process.versions.node') } catch { $null }
if (-not $node -or $node -lt [version]'22.5') { Add-Package 'OpenJS.NodeJS.LTS' }
if (-not (Has gh)) { Add-Package 'GitHub.cli' }
if (-not (Ok { python -c 'import sys; sys.exit(sys.version_info < (3, 10))' })) { Add-Package 'Python.Python.3.14' }
# Rust on Windows links with the MSVC tools, so ScreenLive needs both
$vswhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
if (-not ((Test-Path $vswhere) -and (& $vswhere -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath))) {
  Add-Package 'Microsoft.VisualStudio.BuildTools' @('--override', '--wait --quiet --norestart --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended')
}
if (-not (Has cargo)) { Add-Package 'Rustlang.Rustup' }
if (-not (Has cargo) -and (Has rustup)) { rustup default stable }

if (Test-Path (Join-Path $dir '.git')) {
  Say "Updating $dir"
  git -C $dir pull --ff-only
  if ($LASTEXITCODE -ne 0) { Say 'pull failed (local changes?), continuing with the current checkout' }
} else {
  New-Item -ItemType Directory -Force -Path (Split-Path $dir) | Out-Null
  # anonymous first, with no credential prompt from git or Git Credential Manager
  $env:GIT_TERMINAL_PROMPT = '0'; $env:GCM_INTERACTIVE = 'never'
  # Windows PowerShell turns redirected stderr into a terminating error under Stop, so the expected failure is caught
  $cloned = Ok { git clone -q $repo $dir }
  Remove-Item Env:GIT_TERMINAL_PROMPT, Env:GCM_INTERACTIVE
  if (-not $cloned) {
    # the repo is private: the GitHub CLI signs in through the browser and lends git its token
    if (-not (Ok { gh auth status })) { Say 'Sign in to GitHub in the browser'; gh auth login --hostname github.com --git-protocol https --web }
    gh auth setup-git
    git clone -q $repo $dir
    if ($LASTEXITCODE -ne 0) { throw "git clone $repo failed" }
  }
}
Set-Location $dir

if ($setupArgs.Count -eq 0) {
  Say 'Opening GUI installer in your browser'
  node install-gui.mjs
  if ($LASTEXITCODE -ne 0) { throw 'install-gui.mjs failed' }
  Say 'Done. Open a new terminal so the PATH changes apply.'
  return
}
$setupArgs = @($setupArgs | Where-Object { $_ -ne '--cli' -and $_ -ne '-Cli' })

Say 'API keys'
node keys.mjs enter
if ($LASTEXITCODE -ne 0) { throw 'keys.mjs enter failed' }
Say "node setup.mjs $setupArgs"
# a failed step leaves setup's exit code at 1; its table already names the step, so the install carries on
node setup.mjs @setupArgs
Sync-Path

# claude.cmd, since PowerShell's default policy can refuse the claude.ps1 shim npm writes beside it
if ((Has claude.cmd) -and -not (Ok { claude.cmd auth status })) {
  Say 'Sign in to Claude Code'
  claude.cmd auth login
  if ($LASTEXITCODE -ne 0) { Say 'sign in later with: claude auth login' }
}
Say 'Done. Open a new terminal so the PATH changes apply.'
