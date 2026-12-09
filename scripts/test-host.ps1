param(
  [string]$CodePath = 'C:\Program Files\Microsoft VS Code\Code.exe',
  [ValidateSet('disabled','enabled')][string]$Mode = 'disabled',
  [string]$ExtensionPath
)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
if (-not $ExtensionPath) { $ExtensionPath = Join-Path $root 'llm-provider' }
$hostVersion = (Get-Item -LiteralPath $CodePath).VersionInfo.ProductVersion
$run = Join-Path $root ('artifacts/host/' + $Mode + '-vscode-' + $hostVersion + '-' + [DateTime]::UtcNow.ToString('yyyyMMdd-HHmmss'))
$userData = Join-Path $run 'user-data'
$extensions = Join-Path $run 'extensions'
New-Item -ItemType Directory -Force -Path (Join-Path $userData 'User'),$extensions | Out-Null
$settings = @{
  'llmProvider.chatgpt.enabled' = $true
  'llmProvider.chatgpt.authFilePath' = (Join-Path $run 'empty-auth.json')
  'llmProvider.chatgpt.modelsCachePath' = (Join-Path $run 'models-cache.json')
  'llmProvider.qwen.enabled' = ($Mode -eq 'enabled')
  'llmProvider.glm.enabled' = ($Mode -eq 'enabled')
  'telemetry.telemetryLevel' = 'off'
  'workbench.startupEditor' = 'none'
  'extensions.autoUpdate' = $false
  'extensions.autoCheckUpdates' = $false
  'update.mode' = 'none'
}
'{}' | Set-Content -LiteralPath (Join-Path $run 'empty-auth.json')
@{ models = @(@{ slug = 'gpt-host-fixture'; display_name = 'GPT Host Fixture'; visibility = 'list'; context_window = 100000; supported_reasoning_levels = @('low','high'); default_reasoning_level = 'high' }) } | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $run 'models-cache.json')
$settings | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $userData 'User/settings.json')
$previousNodeMode = $env:ELECTRON_RUN_AS_NODE
try {
  $env:ELECTRON_RUN_AS_NODE = $null
  $env:LLM_ADAPTER_HOST_MODE = $Mode
  $env:LLM_ADAPTER_HOST_RESULT = Join-Path $run 'result.json'
  $argsList = @('--new-window','--skip-welcome','--skip-release-notes','--disable-workspace-trust','--disable-extensions',
    ('--user-data-dir="' + $userData + '"'),('--extensions-dir="' + $extensions + '"'),
    ('--extensionDevelopmentPath="' + $ExtensionPath + '"'),
    ('--extensionTestsPath="' + (Join-Path $root 'llm-provider/test/host/index.cjs') + '"'))
  $process = Start-Process -FilePath $CodePath -ArgumentList $argsList -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $run 'stdout.log') -RedirectStandardError (Join-Path $run 'stderr.log')
  if (-not $process.WaitForExit(60000)) {
    Stop-Process -Id $process.Id -Force -ErrorAction SilentlyContinue
    throw "Isolated host did not finish in 60s; PID $($process.Id) was stopped, logs $run"
  }
  if (Test-Path -LiteralPath $env:LLM_ADAPTER_HOST_RESULT) { Get-Content -LiteralPath $env:LLM_ADAPTER_HOST_RESULT }
  if ($process.ExitCode -ne 0) { throw "Isolated host failed ($($process.ExitCode)); logs $run" }
  if (-not (Test-Path -LiteralPath $env:LLM_ADAPTER_HOST_RESULT)) { throw "Host exited without test evidence: $run" }
} finally {
  $env:ELECTRON_RUN_AS_NODE = $previousNodeMode
  $env:LLM_ADAPTER_HOST_MODE = $null
  $env:LLM_ADAPTER_HOST_RESULT = $null
}
