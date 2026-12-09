param([Parameter(Mandatory)][string]$Path)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
$file = (Resolve-Path -LiteralPath $Path).Path
$zip = [IO.Compression.ZipFile]::OpenRead($file)
try {
  $entries = @($zip.Entries.FullName)
  foreach ($required in @('extension/package.json','extension/out/extension.js','extension/out/qwen.js','extension/out/glm.js','extension/out/transport.js','extension/out/sse.js','extension/LICENSE-qwen.txt','extension/LICENSE-glm.txt')) {
    if ($entries -notcontains $required) { throw "Missing runtime artifact: $required" }
  }
  foreach ($entry in $entries) { if ($entry -match '^extension/(src|test|scripts|node_modules)/|\.map$|/\.env') { throw "Unexpected development/private entry: $entry" } }
  $reader = [IO.StreamReader]::new($zip.GetEntry('extension/package.json').Open())
  try { $manifest = $reader.ReadToEnd() | ConvertFrom-Json } finally { $reader.Dispose() }
  if ($manifest.name -ne 'llm-provider' -or $manifest.publisher -ne 'InsightStudio-2026') { throw 'Extension identity changed' }
  if ($manifest.contributes.configuration.properties.'llmProvider.qwen.channel'.default -ne 'tokenPlanChina') { throw 'Wrong Qwen default channel' }
  if ($manifest.contributes.configuration.properties.'llmProvider.qwen.enabled'.default -ne $false -or $manifest.contributes.configuration.properties.'llmProvider.glm.enabled'.default -ne $false) { throw 'Optional backend default changed' }
  $compiledRoot = (Resolve-Path -LiteralPath (Join-Path (Split-Path $PSScriptRoot -Parent) 'llm-provider/out')).Path
  $compiled = @(Get-ChildItem -LiteralPath $compiledRoot -Recurse -File -Filter '*.js')
  $packedJs = @($entries | Where-Object { $_ -match '^extension/out/.*\.js$' })
  if ($packedJs.Count -ne $compiled.Count) { throw 'Packaged JavaScript count differs from the current clean build' }
  foreach ($source in $compiled) {
    $rel = if ([type]::GetType('System.IO.Path').GetMethod('GetRelativePath')) {
      [IO.Path]::GetRelativePath($compiledRoot, $source.FullName)
    } else {
      $source.FullName.Substring($compiledRoot.Length).TrimStart('\','/')
    }
    $entryName = 'extension/out/' + $rel.Replace('\','/')
    $entry = $zip.GetEntry($entryName)
    if (-not $entry) { throw "Missing compiled module: $entryName" }
    $stream = $entry.Open()
    try {
      $hash = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($stream))
      if ($hash -ne (Get-FileHash -LiteralPath $source.FullName -Algorithm SHA256).Hash) { throw "Packaged module differs from clean build: $entryName" }
    } finally { $stream.Dispose() }
  }
  if ($entries | Where-Object { $_ -match '^extension/out/glm/provider/vision/' }) { throw 'Stale GLM vision runtime packaged' }
  [pscustomobject]@{Path=$file; Version=$manifest.version; MinimumHost=$manifest.engines.vscode; Entries=$entries.Count; VerifiedJavaScript=$compiled.Count; SHA256=(Get-FileHash -LiteralPath $file).Hash; Passed=$true} | ConvertTo-Json
} finally { $zip.Dispose() }
