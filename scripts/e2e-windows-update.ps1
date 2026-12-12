# End-to-end update test on a real Windows machine (CI: windows-latest).
#
# For each old release: install it the way users do, seed a store holding every
# kind of data, then run the NEW installer with exactly the arguments the in-app
# updater passes (tauri-plugin-updater 2.10, installMode "passive"). Then check:
#   - the installed exe is the new version, in the same place (no second copy),
#   - it carries the bundle marker for its installer, so its own updater will
#     pick the right file next time,
#   - the updater's relaunch works and the app stays up (no crash on start),
#   - the accounts store still holds everything it had.
# Any failure exits non-zero, which blocks the release.
#
#   pwsh scripts/e2e-windows-update.ps1 -NewSetup <setup.exe> -NewMsi <.msi> -NewVersion 0.3.12 `
#        [-OldTags v0.3.9,v0.3.8] [-Repo owner/name]
param(
  [Parameter(Mandatory)] [string] $NewSetup,
  [Parameter(Mandatory)] [string] $NewMsi,
  [Parameter(Mandatory)] [string] $NewVersion,
  [string[]] $OldTags = @(),
  [string] $OldAssetsDir,
  [string] $Repo = "Kevanko/codex-switcher-fork"
)
$ErrorActionPreference = "Stop"
$exeName = "codex-switcher.exe"
$nsisDir = Join-Path $env:LOCALAPPDATA "Codex Switcher"
$msiDir = Join-Path $env:ProgramFiles "Codex Switcher"
$storeDir = Join-Path $HOME ".codex-switcher"
$work = Join-Path ([IO.Path]::GetTempPath()) "cs-e2e"
New-Item -ItemType Directory -Force $work | Out-Null
$failures = [System.Collections.Generic.List[string]]::new()

function Fail($msg) { Write-Host "✗ $msg" -ForegroundColor Red; $failures.Add($msg) }
function Ok($msg) { Write-Host "✓ $msg" -ForegroundColor Green }

function Stop-App {
  Get-Process codex-switcher -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
  Start-Sleep -Milliseconds 800
}

function Remove-All {
  Stop-App
  $u = Join-Path $nsisDir "uninstall.exe"
  if (Test-Path $u) { Run-Installer $u @("/S") "uninstall" | Out-Null; Start-Sleep 2 }
  Get-ChildItem "HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall" -ErrorAction SilentlyContinue |
    ForEach-Object { Get-ItemProperty $_.PSPath } | Where-Object { $_.DisplayName -eq "Codex Switcher" -and $_.PSChildName -match '^\{' } |
    ForEach-Object { Run-Installer msiexec.exe @("/x", $_.PSChildName, "/quiet", "/norestart") "msi uninstall" | Out-Null }
  Remove-Item -Recurse -Force $nsisDir, $msiDir -ErrorAction SilentlyContinue
}

function Seed-Store {
  New-Item -ItemType Directory -Force $storeDir | Out-Null
  # Every kind of data any version has stored, plus one field from "the future".
  $fixture = @'
{"version":1,"accounts":[{"id":"e2e-1","name":"E2E Codex","email":"e2e@example.com","plan_type":"plus","provider":"codex","auth_mode":"api_key","auth_data":{"type":"api_key","key":"sk-e2e"},"created_at":"2025-01-01T00:00:00Z","future_account_field":42,"mail_login":{"address":"mail-e2e@example.com","password":"fixture-mail"},"login_password":"fixture-login","totp_secret":"GEZDGNBV"}],
 "active_account_id":null,"active_claude_account_id":null,"masked_account_ids":["e2e-1"],
 "claude_token_accounts":[{"id":"t1","name":"cli","token":"sk-ant-oat01-e2e","created_at":"2026-01-01T00:00:00Z","expires_at":"2027-01-01T00:00:00Z","plan_label":null}],
 "active_claude_token_id":null,
 "gateway_accounts":[{"id":"g1","name":"glm","base_url":"https://api.z.ai/api/anthropic","key":"k-e2e","model":null,"created_at":"2026-01-01T00:00:00Z"}],
 "active_gateway_id":null,"zcode_accounts":[],"active_zcode_account_id":null,
 "e2e_future_store_field":{"keep":"me"}}
'@
  [IO.File]::WriteAllText((Join-Path $storeDir 'accounts.json'), $fixture, [Text.UTF8Encoding]::new($false))
}

function Check-Store($label) {
  $raw = Get-Content -Raw (Join-Path $storeDir "accounts.json")
  $envelope = $raw | ConvertFrom-Json
  if (!$envelope.protected_store_dpapi_v1 -or $raw -match 'fixture-mail|fixture-login|GEZDGNBV|sk-ant-oat01-e2e|k-e2e') {
    Fail "${label}: accounts.json contains unencrypted credentials"
  }
  Add-Type -AssemblyName System.Security.Cryptography.ProtectedData
  $sealed = [Convert]::FromBase64String($envelope.protected_store_dpapi_v1)
  $clear = [Security.Cryptography.ProtectedData]::Unprotect($sealed, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)
  $s = [Text.Encoding]::UTF8.GetString($clear) | ConvertFrom-Json
  $account = $s.accounts | Where-Object id -eq "e2e-1"
  $details = $account
  foreach ($check in @(
      @{ ok = $account; what = "the Codex account" },
      @{ ok = ($account.auth_data.key -eq "sk-e2e" -and $s.masked_account_ids -contains "e2e-1"); what = "the API key and email masking" },
      @{ ok = ($details.mail_login.address -eq "mail-e2e@example.com" -and $details.mail_login.password -eq "fixture-mail"); what = "the mailbox binding" },
      @{ ok = ($details.login_password -eq "fixture-login"); what = "the saved sign-in password" },
      @{ ok = ($details.totp_secret -eq "GEZDGNBV"); what = "the saved 2FA key" },
      @{ ok = ($account.future_account_field -eq 42 -and $s.e2e_future_store_field.keep -eq "me"); what = "unknown store fields" },
      @{ ok = ($s.claude_token_accounts | Where-Object { $_.id -eq "t1" -and $_.token -eq "sk-ant-oat01-e2e" }); what = "the Claude CLI token" },
      @{ ok = ($s.gateway_accounts | Where-Object { $_.id -eq "g1" -and $_.key -eq "k-e2e" }); what = "the gateway key" })) {
    if (-not $check.ok) { Fail "${label}: update lost $($check.what) from accounts.json" }
  }
}

function Run-Installer($file, [string[]]$installerArgs, $label) {
  $p = Start-Process $file -ArgumentList $installerArgs -PassThru
  if (-not $p.WaitForExit(180000)) { $p | Stop-Process -Force; throw "${label}: installer did not finish within 3 minutes" }
  return $p.ExitCode
}

# msiexec with a verbose log; any code but success / reboot-needed is a failure
# and the log tail is printed, so a failed install never surfaces later as a
# confusing "file not found".
function Run-Msi([string[]]$msiArgs, $label) {
  $log = Join-Path $work ("msi-" + [guid]::NewGuid().ToString("N") + ".log")
  $code = Run-Installer msiexec.exe ($msiArgs + @("/L*v", $log)) $label
  if ($code -notin 0, 3010) {
    Write-Host "--- msiexec log tail ($label, exit $code) ---"
    if (Test-Path $log) { Get-Content $log -Encoding Unicode -Tail 40 | Write-Host }
    throw "${label}: msiexec exited with $code"
  }
}

# Find where the MSI actually put the app: registry InstallLocation first, then
# a search of the usual roots. Never assume the folder.
function Find-MsiExe($label) {
  $roots = @(
    "HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall",
    "HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall",
    "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall")
  $entries = $roots | ForEach-Object { Get-ChildItem $_ -ErrorAction SilentlyContinue } |
    ForEach-Object { Get-ItemProperty $_.PSPath } | Where-Object { $_.DisplayName -like "Codex Switcher*" }
  foreach ($e in $entries) { Write-Host "  registry: $($e.PSChildName) v$($e.DisplayVersion) at '$($e.InstallLocation)'" }
  foreach ($e in $entries) {
    if ($e.InstallLocation -and (Test-Path (Join-Path $e.InstallLocation $exeName))) { return (Join-Path $e.InstallLocation $exeName) }
  }
  $found = @($env:ProgramFiles, ${env:ProgramFiles(x86)}, (Join-Path $env:LOCALAPPDATA "Programs"), $env:LOCALAPPDATA) |
    Where-Object { $_ -and (Test-Path $_) } |
    ForEach-Object { Get-ChildItem $_ -Filter $exeName -Recurse -Depth 3 -ErrorAction SilentlyContinue } | Select-Object -First 3
  foreach ($f in $found) { Write-Host "  found: $($f.FullName)" }
  if ($found) { return $found[0].FullName }
  throw "${label}: no installed $exeName found anywhere after the MSI install"
}

function Exe-Version($path) { (Get-Item $path).VersionInfo.ProductVersion -replace '\+.*$', '' }

function Has-Marker($path, $marker) {
  $bytes = [IO.File]::ReadAllBytes($path)
  $text = [Text.Encoding]::ASCII.GetString($bytes)
  return $text.Contains("__TAURI_BUNDLE_TYPE_VAR_$marker")
}

function Wait-App($dir, $seconds) {
  $exe = Join-Path $dir $exeName
  for ($i = 0; $i -lt $seconds; $i++) {
    $p = Get-Process codex-switcher -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $exe }
    if ($p) { return $p }
    Start-Sleep 1
  }
  return $null
}

function Assert-Running($label, $dir) {
  $p = Wait-App $dir 45
  if (-not $p) { Fail "${label}: app did not start after the update"; return }
  Start-Sleep 12 # long enough for a crash on startup to show
  $p = Get-Process -Id $p.Id -ErrorAction SilentlyContinue
  if (-not $p -or $p.HasExited) { Fail "${label}: app exited right after starting"; return }
  Ok "${label}: app is running $(Exe-Version $p.Path)"
}

function Get-Asset($tag, $pattern) {
  if ($OldAssetsDir) {
    $asset = Get-ChildItem -LiteralPath (Join-Path $OldAssetsDir $tag) -Filter $pattern -File | Select-Object -First 1
    if (!$asset) { throw "local fixture $tag has no asset matching $pattern" }
    return $asset.FullName
  }
  $dest = Join-Path $work $tag
  New-Item -ItemType Directory -Force $dest | Out-Null
  gh release download $tag -R $Repo -p $pattern -D $dest --clobber | Out-Null
  $f = Get-ChildItem $dest -Filter $pattern | Select-Object -First 1
  if (-not $f) { throw "release $tag has no asset matching $pattern" }
  return $f.FullName
}

function Initialize-OldStore($tag, $exe) {
  $expected = $tag -replace '^v', ''
  if ((Exe-Version $exe) -ne $expected) { throw "expected source version $expected" }
  if ([version]$expected -lt [version]'0.3.22') { return }
  Start-Process -FilePath $exe | Out-Null
  $path = Join-Path $storeDir 'accounts.json'
  $deadline = [DateTime]::UtcNow.AddSeconds(40)
  do {
    $store = Get-Content -LiteralPath $path -Raw | ConvertFrom-Json
    # Since 0.3.26 the account array is inside the whole-store DPAPI envelope.
    $wholeStore = [version]$expected -ge [version]'0.3.26'
    $ready = if ($wholeStore) {
      $store.protected_store_dpapi_v1
    } else {
      ($store.accounts | Where-Object id -eq 'e2e-1').protected_signin_dpapi
    }
    if ($ready) {
      Stop-App
      if ($wholeStore) { Check-Store "$tag before update" }
      Ok "$tag prepared its original DPAPI store"
      return
    }
    Start-Sleep -Milliseconds 500
  } while ([DateTime]::UtcNow -lt $deadline)
  throw "$tag did not initialize its original DPAPI store"
}

if ($OldTags.Count -eq 0) {
  # Newest few releases plus the oldest one on the current signing key.
  $tags = gh release list -R $Repo -L 100 --exclude-drafts --json tagName --jq '.[].tagName'
  $OldTags = @($tags | Select-Object -First 3) + @("v0.2.15") | Select-Object -Unique
}

# ── Fresh install of the new version (what a new user gets) ──────────────────
Remove-All
Run-Installer $NewSetup @("/S") "fresh install" | Out-Null
$exe = Join-Path $nsisDir $exeName
if ((Exe-Version $exe) -ne $NewVersion) { Fail "fresh NSIS install is $(Exe-Version $exe), expected $NewVersion" }
if (-not (Has-Marker $exe "NSS")) { Fail "NSIS-installed exe has no NSIS bundle marker — its updater would fetch the MSI" }
Start-Process $exe
Assert-Running "fresh install" $nsisDir

foreach ($tag in $OldTags) {
  # ── NSIS: old setup.exe → new setup.exe with the updater's arguments ───────
  $label = "$tag → $NewVersion (NSIS)"
  try {
    Remove-All; Seed-Store
    $c = Run-Installer (Get-Asset $tag "*-setup.exe") @("/S") "$tag install"
    if ($c -ne 0) { throw "$tag setup.exe exited with $c" }
    $old = Exe-Version (Join-Path $nsisDir $exeName)
    Write-Host "installed $tag as $old"
    Initialize-OldStore $tag (Join-Path $nsisDir $exeName)
    # tauri-plugin-updater, passive NSIS: /P /R /UPDATE /ARGS
    Run-Installer $NewSetup @("/P", "/R", "/UPDATE", "/ARGS") $label | Out-Null
    $exe = Join-Path $nsisDir $exeName
    $ver = Exe-Version $exe
    if ($ver -ne $NewVersion) { Fail "${label}: installed exe is $ver, expected $NewVersion" }
    if (-not (Has-Marker $exe "NSS")) { Fail "${label}: exe lost its NSIS bundle marker" }
    if (Test-Path (Join-Path $msiDir $exeName)) { Fail "${label}: a second copy appeared in Program Files" }
    Assert-Running $label $nsisDir
    Stop-App
    Check-Store $label
  } catch { Fail "${label}: $_" }

  # ── MSI: old .msi → new .msi with the updater's arguments ─────────────────
  $label = "$tag → $NewVersion (MSI)"
  try {
    Remove-All; Seed-Store
    Run-Msi @("/i", (Get-Asset $tag '*.msi'), "/quiet", "/norestart") "$tag msi install"
    $oldExe = Find-MsiExe "$tag msi install"
    Write-Host "installed $tag (msi) as $(Exe-Version $oldExe) at $oldExe"
    Initialize-OldStore $tag $oldExe
    # tauri-plugin-updater, passive MSI: /i <msi> /passive /promptrestart AUTOLAUNCHAPP=True LAUNCHAPPARGS=""
    Run-Msi @("/i", $NewMsi, "/passive", "/promptrestart", "AUTOLAUNCHAPP=True", 'LAUNCHAPPARGS=""') $label
    $exe = Find-MsiExe $label
    $dir = Split-Path $exe
    $ver = Exe-Version $exe
    if ($ver -ne $NewVersion) { Fail "${label}: installed exe is $ver, expected $NewVersion" }
    if (-not (Has-Marker $exe "MSI")) { Fail "${label}: exe lost its MSI bundle marker" }
    if (-not (Wait-App $dir 20)) { Start-Process $exe }
    Assert-Running $label $dir
    Stop-App
    Check-Store $label
  } catch { Fail "${label}: $_" }
}

Remove-All
if ($failures.Count) {
  Write-Host "`n✗ $($failures.Count) Windows update check(s) failed — do not publish." -ForegroundColor Red
  exit 1
}
Write-Host "`n✓ every Windows update path to $NewVersion installs, keeps data and starts" -ForegroundColor Green
