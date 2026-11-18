# jev + decider v2 (qwen on ollama) + ponytail for claude code and claude desktop
# run: powershell -ExecutionPolicy Bypass -File setup.ps1
$dir = $PSScriptRoot
$model = 'qwen3.5:9b'

function Refresh-Path { $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User') }
function Have($c) { [bool](Get-Command $c -ErrorAction SilentlyContinue) }
function X { $exe = $args[0]; $rest = @($args | Select-Object -Skip 1); & $exe @rest 2>&1 | ForEach-Object { "$_" } }

# jev key first so rest can run unattended; hidden input, never logged
if (-not [Environment]::GetEnvironmentVariable('TYPESAFE_API_KEY', 'User')) {
    $s = Read-Host 'Paste TypeSafe API key (hidden; Enter to skip)' -AsSecureString
    $k = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($s))
    if ($k) { [Environment]::SetEnvironmentVariable('TYPESAFE_API_KEY', $k, 'User'); $env:TYPESAFE_API_KEY = $k }
}

Start-Transcript "$dir\setup.log" -Force | Out-Null
"key set: $([bool][Environment]::GetEnvironmentVariable('TYPESAFE_API_KEY', 'User'))"

"== prereqs"
foreach ($p in @('git', 'Git.Git'), @('node', 'OpenJS.NodeJS.LTS'), @('ollama', 'Ollama.Ollama')) {
    if (Have $p[0]) { "$($p[0]) present" }
    else { X winget install -e --id $p[1] --silent --accept-source-agreements --accept-package-agreements; Refresh-Path }
}
X git --version; X node --version; X ollama --version

"== claude code"
if (-not (Have 'claude')) {
    X powershell -NoProfile -ExecutionPolicy Bypass -Command "irm https://claude.ai/install.ps1 | iex"
    $bin = "$HOME\.local\bin"
    $up = [Environment]::GetEnvironmentVariable('Path', 'User')
    if ($up -notlike "*$bin*") { [Environment]::SetEnvironmentVariable('Path', "$up;$bin", 'User') }
    Refresh-Path
}
X claude --version

"== ollama + $model"
try { Invoke-RestMethod http://127.0.0.1:11434/api/version | Out-Null } catch { Start-Process ollama -ArgumentList serve -WindowStyle Hidden; Start-Sleep 5 }
X ollama pull $model

"== plugins"
X claude plugin marketplace add typesafe-ai/skills
X claude plugin install typesafe@typesafe-ai
X claude plugin marketplace add DietrichGebert/ponytail
X claude plugin install ponytail@ponytail

"== mcp servers (claude code, user scope)"
$node = (Get-Command node).Source
foreach ($m in 'jev', 'qwen') {
    X claude mcp remove --scope user $m
    X claude mcp add --scope user $m '--' $node "$dir\decider.mjs" $m
}

"== routing rule in ~/.claude/CLAUDE.md"
$md = "$HOME\.claude\CLAUDE.md"
New-Item -ItemType Directory -Force "$HOME\.claude" | Out-Null
if (-not ((Test-Path $md) -and (Select-String -Path $md -Pattern 'jev_decide' -Quiet))) {
    [IO.File]::AppendAllText($md, "`n## Jev`nBefore choosing between materially different routes, retrying a failed approach, or proposing a consequential action, call jev_decide (mcp server jev). If it returns status qwen_needed, call evaluate_choice (mcp server qwen) with the same arguments. Skip when I say `"bypass jev`".`n")
}

"== claude desktop config"
X $node "$dir\add-desktop.mjs"

"== self-test"
$init = '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}'
$call = '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"t","arguments":{"question":"Which one is a fruit?","options":{"apple":null,"hammer":null}}}}'
foreach ($m in 'jev', 'qwen') { "-- $m"; $init, $call | & $node "$dir\decider.mjs" $m 2>&1 | ForEach-Object { "$_" } }
X ollama ps
X claude mcp list
Get-Content "$HOME\.claude\settings.json" -ErrorAction SilentlyContinue

"== done"
Stop-Transcript | Out-Null
