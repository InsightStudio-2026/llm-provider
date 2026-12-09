# Capture Antigravity's REAL wire traffic (1.5.43 forensics, 2026-10-16).
#
# Goal: watch what the standalone's language_server.exe (Go) actually sends
# to daily-cloudcode-pa.googleapis.com when argon generates — model id,
# envelope shape, metadata, headers — and diff it against our emulation.
#
# How: mitmproxy 12 installed in the selected Python environment as a local MITM.
#   - The Go language server honours HTTP(S)_PROXY and SSL_CERT_FILE.
#     CRITICAL (v2, after the live logout incident): SSL_CERT_FILE REPLACES
#     the whole Go root pool, so it must be the SYSTEM POOL + mitm CA
#     CONCATENATED — otherwise tunnelled (non-decrypted) endpoints fail
#     server-cert validation and the login/token refresh chain collapses.
#   - mitm only DECRYPTS the cloudcode/aicode API hosts (--allow-hosts);
#     accounts/oauth endpoints ride an end-to-end tunnel (immune to any
#     cert pinning the LS may enforce).
#   - The Electron shell gets --proxy-server + --ignore-certificate-errors
#     so UI-side quota panels work through the same tap.
#
# Usage:
#   pwsh -File scripts\capture-antigravity.ps1            # start capture
#   pwsh -File scripts\capture-antigravity.ps1 -Stop      # stop + export
# Then USE argon inside Antigravity for one turn while capturing.

param(
	[switch]$Stop,
	[int]$Port = 8888,
	[string]$MitmVenvPython = "python",
	[string]$AntigravityExe = "$env:LOCALAPPDATA\Programs\Antigravity\Antigravity.exe"
)

$ErrorActionPreference = 'Stop'
$captureRoot = Join-Path $PSScriptRoot '..\artifacts\capture'
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$dir = Join-Path $captureRoot $stamp
$flows = Join-Path $dir 'capture.flows'
$pidFile = Join-Path $captureRoot 'mitm.pid'
$caPem = "$env:USERPROFILE\.mitmproxy\mitmproxy-ca-cert.pem"
$combinedPem = Join-Path $captureRoot 'combined-roots.pem'
# Only these hosts get DECRYPTED; everything else tunnels end-to-end
# (login/token traffic stays pristine — see header note).
$decryptHosts = '(daily-)?cloudcode-pa\.googleapis\.com|aicode\.googleapis\.com|cloudaicompanion\.googleapis\.com'

if ($Stop) {
	if (Test-Path $pidFile) {
		$mitmPid = Get-Content $pidFile
		Stop-Process -Id $mitmPid -Force -ErrorAction SilentlyContinue
		Remove-Item $pidFile -Force -ErrorAction SilentlyContinue
		Write-Host "mitmdump stopped."
	}
	# Export every captured request/response to readable files.
	$latest = Get-ChildItem $captureRoot -Directory | Sort-Object Name -Descending | Select-Object -First 1
	if ($latest) {
		$src = Join-Path $latest.FullName 'capture.flows'
		$out = Join-Path $latest.FullName 'flows.txt'
		if (Test-Path $src) {
			# mitmdump can re-read and dump flows with -nr + --flow-detail 3.
			& $MitmVenvPython -c "import sys; sys.argv = ['mitmdump', '-nr', r'$src', '--set', 'flow_detail=3']; from mitmproxy.tools.main import mitmdump; mitmdump()" *> $out
			Write-Host "Readable export: $(Join-Path $latest.FullName 'flows.txt')"
			Write-Host "Raw flows (binary): $src  — hand the path back for structured parsing."
		}
	}
	exit 0
}

# ---- 1. Ensure the mitm CA exists (a brief mitmdump run generates it). ----
if (!(Test-Path $caPem)) {
	Write-Host "Generating mitmproxy CA..."
	$p = Start-Process -FilePath $MitmVenvPython -ArgumentList '-c', '"import sys; sys.argv=[\"mitmdump\",\"-q\",\"-p\",\"8899\"]; from mitmproxy.tools.main import mitmdump; mitmdump()"' -WindowStyle Hidden -PassThru
	Start-Sleep -Seconds 5
	Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue
}
if (!(Test-Path $caPem)) { throw "mitmproxy CA was not generated at $caPem" }

# ---- 1b. Build the COMBINED root pool (system roots + mitm CA). ----
# certifi ships inside the mitmproxy venv; concatenating keeps tunnelled
# endpoints verifiable by the Go LS while the mitm CA covers decrypted ones.
Write-Host "Building combined root pool -> $combinedPem"
& $MitmVenvPython -c "import certifi, pathlib; pathlib.Path(r'$combinedPem').write_bytes(pathlib.Path(certifi.where()).read_bytes() + b'\n' + pathlib.Path(r'$caPem').read_bytes())"
if ($LASTEXITCODE -ne 0 -or !(Test-Path $combinedPem)) { throw "failed to build $combinedPem" }

New-Item -ItemType Directory -Force -Path $dir | Out-Null

# ---- 2. Launch mitmdump in the background, writing flows. ----
# v3 lesson (two dead ends): BOTH `mitmdump.exe` AND `python -m
# mitmproxy.tools.dump` silently exit(1)/hang under Start-Process in this
# venv; the WORKING entry is `python -c` calling
# mitmproxy.tools.main.mitmdump() with sys.argv injected. GATE the
# Antigravity launch on the port actually accepting connections.
$mitmLog = Join-Path $dir 'mitmdump.log'
$mitmErr = Join-Path $dir 'mitmdump.err.log'
Write-Host "Starting mitmdump on 127.0.0.1:$Port -> $flows (decrypt ONLY cloudcode/aicode)"
$entryCode = "import sys; sys.argv = ['mitmdump', '-p', '$Port', '-w', r'$flows', '--set', 'connection_strategy=lazy', '--allow-hosts', r'$decryptHosts']; from mitmproxy.tools.main import mitmdump; mitmdump()"
$mitm = Start-Process -FilePath $MitmVenvPython `
	-ArgumentList '-c', "`"$entryCode`"" `
	-WindowStyle Hidden -PassThru `
	-RedirectStandardOutput $mitmLog -RedirectStandardError $mitmErr
Set-Content -Path $pidFile -Value $mitm.Id

$ready = $false
for ($i = 0; $i -lt 30; $i++) {
	Start-Sleep -Milliseconds 500
	$client = New-Object Net.Sockets.TcpClient
	try { $ready = $client.ConnectAsync('127.0.0.1', $Port).Wait(300) -and $client.Connected } catch { $ready = $false } finally { $client.Dispose() }
	if ($ready) { break }
	if ($mitm.HasExited) { break }
}
if (!$ready) {
	Write-Host "--- mitmdump stdout ---"; Get-Content $mitmLog -ErrorAction SilentlyContinue | Select-Object -First 20
	Write-Host "--- mitmdump stderr ---"; Get-Content $mitmErr -ErrorAction SilentlyContinue | Select-Object -First 20
	throw "mitmdump failed to listen on 127.0.0.1:$Port — see logs above. Antigravity NOT launched."
}
Write-Host "mitmdump is LISTENING (pid $($mitm.Id))."

# ---- 3. Launch Antigravity with proxy + CA trust injected. ----
$running = Get-Process -Name Antigravity -ErrorAction SilentlyContinue
if ($running) {
	Write-Warning "Antigravity is already running — its language server will NOT inherit the proxy env. Close it and re-run this script for a clean capture."
}

$env:HTTP_PROXY = "http://127.0.0.1:$Port"
$env:HTTPS_PROXY = "http://127.0.0.1:$Port"
$env:NO_PROXY = 'localhost,127.0.0.1'
$env:SSL_CERT_FILE = $combinedPem
Write-Host "Launching Antigravity (proxy + SSL_CERT_FILE=combined roots)..."
Start-Process -FilePath $AntigravityExe -ArgumentList "--proxy-server=http://127.0.0.1:$Port", '--ignore-certificate-errors'

Write-Host @"
Capture is LIVE (mitm pid $($mitm.Id), log $mitmLog).
  1. In Antigravity, select Gemini 4 Argon and send one message.
  2. Back here:  pwsh -File scripts\capture-antigravity.ps1 -Stop
  3. Flows land in: $dir
"@
