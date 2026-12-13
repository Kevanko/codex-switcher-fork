//! Process detection commands

use std::process::Command;

#[cfg(windows)]
use anyhow::Context;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;

#[cfg(windows)]
#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "PascalCase")]
struct WindowsCodexProcess {
    name: String,
    process_id: u32,
    #[serde(default)]
    executable_path: String,
    #[serde(default)]
    command_line: String,
}

#[derive(Debug, Clone)]
pub struct CodexRestartTarget {
    pub executable_path: Option<String>,
    pub app_user_model_id: Option<String>,
}

/// Information about running Codex processes
#[derive(Debug, Clone, serde::Serialize)]
pub struct CodexProcessInfo {
    /// Number of active Codex app instances
    pub count: usize,
    /// Number of ignored background/stale Codex-related processes
    pub background_count: usize,
    /// Whether switching is allowed (no active Codex app instances)
    pub can_switch: bool,
    /// Process IDs of active Codex app instances
    pub pids: Vec<u32>,
}

/// Check for running Codex processes
#[tauri::command]
pub async fn check_codex_processes() -> Result<CodexProcessInfo, String> {
    let (pids, bg_count) = super::run_blocking(|| find_codex_processes().map_err(|e| e.to_string())).await?;
    let count = pids.len();

    Ok(CodexProcessInfo {
        count,
        background_count: bg_count,
        can_switch: count == 0,
        pids,
    })
}

#[cfg(any(unix, test))]
fn unix_process_row(line: &str) -> Option<(u32, &str, &str)> {
    let (pid, rest) = line.trim_start().split_once(char::is_whitespace)?;
    let (tty, command) = rest.trim_start().split_once(char::is_whitespace)?;
    let command = command.trim_start();
    (!command.is_empty()).then_some((pid.parse().ok()?, tty, command))
}

#[cfg(any(unix, test))]
fn mac_codex_executable(command: &str) -> Option<&str> {
    const SUFFIX: &str = ".app/Contents/MacOS/Codex";
    if !command.starts_with('/') || command.contains("Codex Helper") || command.contains("CodexBar") {
        return None;
    }
    let end = command.find(SUFFIX)? + SUFFIX.len();
    let (path, args) = command.split_at(end);
    (args.is_empty() || args.starts_with(char::is_whitespace)).then_some(path)
}

#[cfg(test)]
#[test]
fn mac_restart_target_preserves_spaces_and_excludes_helpers() {
    let (pid, tty, command) = unix_process_row("   42   ??   /Volumes/My  Disk/Codex.app/Contents/MacOS/Codex --flag").unwrap();
    assert_eq!((pid, tty), (42, "??"));
    assert_eq!(mac_codex_executable(command), Some("/Volumes/My  Disk/Codex.app/Contents/MacOS/Codex"));
    assert_eq!(mac_codex_executable("/Applications/Codex.app/Contents/MacOS/Codex Helper"), None);
    assert_eq!(mac_codex_executable("/Applications/Codex.app/Contents/MacOS/CodexBar"), None);
}

/// Find all running codex processes. Returns (active_pids, background_count)
fn find_codex_processes() -> anyhow::Result<(Vec<u32>, usize)> {
    #[cfg(unix)]
    {
        let mut pids = Vec::new();
        let mut bg_count = 0;

        // Include TTY so we can distinguish interactive CLI sessions from
        // background helper processes such as lingering app-server instances.
        let output = Command::new("ps")
            .args(["-ww", "-axo", "pid=,tty=,command="])
            .output();

        if let Ok(output) = output {
            let stdout = String::from_utf8_lossy(&output.stdout);
            for line in stdout.lines() {
                let Some((pid, tty, command)) = unix_process_row(line) else { continue };

                let lowercase_command = command.to_ascii_lowercase();
                let is_switcher = lowercase_command.contains("codex-switcher");

                if is_switcher {
                    continue;
                }

                // macOS app bundle paths can contain spaces (`Codex Helper.app`), so
                // splitting on whitespace can turn helper processes into false
                // positives for the main `Codex` app. Detect by full command shape
                // instead of relying on the first token.
                let first_token = command.split_whitespace().next().unwrap_or("");
                let is_codex_cli = first_token == "codex" || first_token.ends_with("/codex");
                let is_codex_desktop = mac_codex_executable(command).is_some();

                if !is_codex_cli && !is_codex_desktop {
                    continue;
                }

                if pid == std::process::id() || pids.contains(&pid) {
                    continue;
                }

                let is_ide_plugin = is_ide_plugin_process(&lowercase_command);
                let is_app_server = lowercase_command.contains("codex app-server");
                let has_tty = tty != "??" && tty != "?";

                if is_ide_plugin || is_app_server {
                    bg_count += 1;
                    continue;
                }

                if is_codex_desktop || has_tty {
                    pids.push(pid);
                } else {
                    // Headless or orphaned codex processes should not block switching.
                    bg_count += 1;
                }
            }
        }

        pids.sort_unstable();
        pids.dedup();

        return Ok((pids, bg_count));
    }

    #[cfg(windows)]
    {
        return find_windows_codex_processes();
    }

    #[allow(unreachable_code)]
    Ok((Vec::new(), 0))
}

pub fn snapshot_restart_target() -> anyhow::Result<(Vec<u32>, Option<CodexRestartTarget>)> {
    #[cfg(unix)]
    {
        let output = Command::new("ps")
            .args(["-ww", "-axo", "pid=,tty=,command="])
            .output()?;
        let stdout = String::from_utf8_lossy(&output.stdout);
        let mut active_pids = Vec::new();
        let mut restart_target = None;

        for line in stdout.lines() {
            let Some((pid, tty, command)) = unix_process_row(line) else { continue };
            let lowercase_command = command.to_ascii_lowercase();
            if lowercase_command.contains("codex-switcher") {
                continue;
            }

            let desktop_executable = mac_codex_executable(command);
            let first_token = command.split_whitespace().next().unwrap_or("");
            let is_codex_cli = first_token == "codex" || first_token.ends_with("/codex");
            let is_codex_desktop = desktop_executable.is_some();
            if !is_codex_cli && !is_codex_desktop {
                continue;
            }

            if pid == std::process::id() {
                continue;
            }

            let is_ide_plugin = is_ide_plugin_process(&lowercase_command);
            let is_app_server = lowercase_command.contains("codex app-server");
            let has_tty = tty != "??" && tty != "?";

            if is_ide_plugin || is_app_server {
                continue;
            }

            if is_codex_desktop || has_tty {
                active_pids.push(pid);
                if restart_target.is_none() {
                    restart_target = Some(CodexRestartTarget {
                        executable_path: Some(desktop_executable.unwrap_or(first_token).to_string()),
                        app_user_model_id: None,
                    });
                }
            }
        }

        active_pids.sort_unstable();
        active_pids.dedup();
        return Ok((active_pids, restart_target));
    }

    #[cfg(windows)]
    {
        let processes = query_windows_codex_processes()?;
        // Same predicate as check_codex_processes. The two used to disagree:
        // the detector counted every Codex root, this one only counted roots
        // with a window/renderer/app-server child. A headless Codex CLI was
        // therefore reported as running but never terminated or restarted.
        let (active_roots, _) = windows_active_codex_roots(&processes);
        let restart_target = active_roots.first().map(|process| CodexRestartTarget {
            executable_path: (!process.executable_path.trim().is_empty())
                .then(|| process.executable_path.clone()),
            app_user_model_id: get_windows_codex_app_user_model_id(process),
        });
        let mut active_pids = active_roots
            .into_iter()
            .map(|process| process.process_id)
            .collect::<Vec<_>>();
        active_pids.sort_unstable();
        active_pids.dedup();
        return Ok((active_pids, restart_target));
    }

    #[allow(unreachable_code)]
    Ok((Vec::new(), None))
}

pub fn terminate_codex_processes(pids: &[u32]) -> anyhow::Result<()> {
    #[cfg(windows)]
    {
        if pids.is_empty() {
            return Ok(());
        }
        return stop_windows_codex(pids);
    }

    #[cfg(unix)]
    for pid in pids {
        let status = Command::new("kill").args(["-TERM", &pid.to_string()]).status()?;
        if !status.success() && find_codex_processes()?.0.contains(pid) {
            anyhow::bail!("Failed to request shutdown of Codex process {pid}");
        }
    }
    #[cfg(unix)]
    {
        for attempt in 0..100 {
            let live = find_codex_processes()?.0;
            let remaining: Vec<_> = pids.iter().filter(|pid| live.contains(pid)).collect();
            if remaining.is_empty() {
                return Ok(());
            }
            if attempt == 49 {
                for pid in remaining {
                    Command::new("kill").args(["-KILL", &pid.to_string()]).status()?;
                }
            }
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
        anyhow::bail!("Codex processes did not exit");
    }
    #[allow(unreachable_code)]
    Ok(())
}

#[cfg(windows)]
fn stop_windows_codex(pids: &[u32]) -> anyhow::Result<()> {
    let ids = pids.iter().map(u32::to_string).collect::<Vec<_>>().join(",");
    let script = format!("$switcherId = {}\n$rootIds = @({ids})\n{WINDOWS_STOP_CODEX}", std::process::id());
    let output = Command::new("powershell.exe")
        .creation_flags(CREATE_NO_WINDOW)
        .args(["-NoProfile", "-NonInteractive", "-Command", &script])
        .output()
        .context("could not run Codex shutdown")?;
    if !output.status.success() {
        anyhow::bail!("Codex shutdown failed: {}", String::from_utf8_lossy(&output.stderr).trim());
    }
    Ok(())
}

#[cfg(windows)]
const WINDOWS_STOP_CODEX: &str = r#"
[Console]::OutputEncoding = [Text.UTF8Encoding]::new()
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$tree = @(Get-CimInstance Win32_Process)
$ids = [Collections.Generic.HashSet[int]]::new()
foreach ($id in $rootIds) { [void]$ids.Add($id) }
do {
    $count = $ids.Count
    foreach ($entry in $tree) {
        if ($entry.ProcessId -eq $switcherId -or $entry.Name -ieq "codex-switcher.exe") { continue }
        if ($ids.Contains([int]$entry.ParentProcessId)) { [void]$ids.Add([int]$entry.ProcessId) }
    }
} while ($ids.Count -ne $count)
$processes = @(Get-Process -Id @($ids) -ErrorAction SilentlyContinue)
# Hold handles while waiting, so PID reuse cannot turn a completed process into a live one.
foreach ($process in $processes) {
    try { $null = $process.Handle }
    catch { if (!$process.HasExited) { throw } }
}
foreach ($process in $processes) {
    if ($rootIds -contains $process.Id -and !$process.HasExited -and $process.MainWindowHandle) {
        [void]$process.CloseMainWindow()
    }
}
function Wait-ForExit($milliseconds) {
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        $live = @($processes | Where-Object { !$_.HasExited })
        if (!$live.Count) { return $true }
        Start-Sleep -Milliseconds 100
    } while ($timer.ElapsedMilliseconds -lt $milliseconds)
    return $false
}
# On Windows Codex deliberately keeps its process alive after the last window closes.
if (Wait-ForExit 1800) { exit 0 }
foreach ($process in $processes) {
    if (!$process.HasExited) {
        try { $process.Kill() }
        catch { if (!$process.HasExited) { [Console]::Error.WriteLine($_.Exception.Message) } }
    }
}
if (!(Wait-ForExit 5000)) {
    $remaining = @($processes | Where-Object { !$_.HasExited } | ForEach-Object Id)
    throw ('Processes still running: ' + ($remaining -join ', '))
}
"#;

#[cfg(windows)]
pub(crate) fn resume_interrupted_replay() -> anyhow::Result<()> {
    let path=crate::auth::get_codex_home()?.join(".codex-global-state.sqlite");
    if !path.with_extension("switcher-pending").is_file() {return Ok(())}
    let Ok(_lock)=super::account::SWITCH_LOCK.try_lock() else {return Ok(())};
    if query_windows_codex_processes()?.iter().any(|p|is_windows_codex_desktop_process(p)) {
        return Ok(());
    }
    if crate::auth::desktop_state::LocalDesktopState::recover_replay(&path)? {
        crate::applog::log("INFO","Recovered interrupted local draft restore on startup");
    }
    Ok(())
}

/// Codex clears shared draft atoms when it confirms a different account.
/// Wait for that transition to commit, then restore the draft on a same-owner launch.
#[cfg(windows)]
pub(crate) fn restore_windows_codex_draft(
    chat: &crate::auth::desktop_state::LocalDesktopState,
    db: &std::path::Path,
    destination: &str,
    target: Option<&CodexRestartTarget>,
) -> anyhow::Result<()> {
    use std::time::{Duration, Instant};

    let try_restore = || -> anyhow::Result<bool> {
        let deadline = Instant::now() + Duration::from_secs(12);
        while !crate::auth::desktop_state::LocalDesktopState::owner_confirmed(db, destination)? {
            if Instant::now() >= deadline {
                anyhow::bail!("Codex did not confirm the new account in time");
            }
            std::thread::sleep(Duration::from_millis(200));
        }
        let roots: Vec<_> = query_windows_codex_processes()?
            .into_iter()
            .filter(|p| is_windows_codex_desktop_process(p) && is_windows_codex_root_process(p))
            .map(|p| p.process_id)
            .collect();
        let [desktop_pid] = roots.as_slice() else {
            anyhow::bail!("Expected exactly one running Codex desktop");
        };
        if !chat.needs_draft_replay(db, destination)? {
            return Ok(false);
        }
        chat.stage_replay(db, destination)?;
        crate::applog::log("INFO", "Codex confirmed the new account; restarting to load the saved draft");
        stop_windows_codex(&[*desktop_pid])?;
        Ok(true)
    };

    match try_restore() {
        Ok(true) => {
            let replayed = (|| -> anyhow::Result<bool> {
                if query_windows_codex_processes()?.iter().any(|process| {
                    is_windows_codex_desktop_process(process) && is_windows_codex_root_process(process)
                }) {
                    return Ok(false);
                }
                crate::auth::desktop_state::LocalDesktopState::recover_replay(db)
            })();
            match replayed {
                Ok(true) => crate::applog::log("INFO", "Wrote local drafts to Codex storage before relaunch"),
                Ok(false) => crate::applog::log("INFO", "Skipped draft restore because Codex state changed during close"),
                Err(error) => crate::applog::log("WARN", &format!("Could not restore the Codex draft: {error:#}")),
            }
            if !restart_codex_process(target)? {
                anyhow::bail!("Codex could not be relaunched after restoring the draft");
            }
            // Verify persistence after startup without blocking the switch or
            // writing over input that the user may have edited or submitted.
            let (snapshot, path, owner) = (chat.clone(), db.to_owned(), destination.to_owned());
            let _ = std::thread::Builder::new().name("draft-check".into()).spawn(move || {
                std::thread::sleep(Duration::from_secs(10));
                if !matches!(crate::auth::desktop_state::LocalDesktopState::owner_confirmed(&path, &owner), Ok(true)) {
                    return;
                }
                match snapshot.needs_draft_replay(&path, &owner) {
                    Ok(true) => crate::applog::log("WARN", "Draft entries missing after relaunch or submission. Text copies in notes/switcher-drafts"),
                    Ok(false) => crate::applog::log("INFO", "Local draft entries present in storage after relaunch"),
                    Err(_) => crate::applog::log("WARN", "Could not verify local draft entries after relaunch"),
                }
            });
        }
        Ok(false) => {}
        Err(error) => crate::applog::log("WARN", &format!("Draft left in notes/switcher-drafts: {error:#}")),
    }
    Ok(())
}

pub fn restart_codex_process(target: Option<&CodexRestartTarget>) -> anyhow::Result<bool> {
    #[cfg(unix)]
    {
        let executable = target
            .and_then(|target| target.executable_path.as_ref())
            .filter(|path| !path.trim().is_empty())
            .cloned()
            .unwrap_or_else(|| "codex".to_string());
        Command::new(executable).spawn()?;
        return Ok(true);
    }

    #[cfg(windows)]
    {
        let captured_app_id = target
            .and_then(|target| target.app_user_model_id.as_ref())
            .cloned();
        let app_id = match captured_app_id {
            Some(id) => Some(id),
            None => find_windows_codex_app_user_model_id()?,
        };
        if let Some(app_id) = app_id {
            Command::new("explorer.exe").arg(format!("shell:AppsFolder\\{app_id}")).spawn()?;
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(15);
            while std::time::Instant::now() < deadline {
                if query_windows_codex_processes()?.iter().any(|process| {
                    is_windows_codex_desktop_process(process) && is_windows_codex_root_process(process)
                }) {
                    return Ok(true);
                }
                std::thread::sleep(std::time::Duration::from_millis(350));
            }
            anyhow::bail!("Codex desktop did not start after activation");
        }

        if let Some(executable) = target.and_then(|target| target.executable_path.as_ref()) {
            let mut child = Command::new(executable).spawn()?;
            std::thread::sleep(std::time::Duration::from_millis(700));
            if child.try_wait()?.is_none() {
                return Ok(true);
            }
            anyhow::bail!("Codex exited immediately after launch");
        }
        return Ok(false);
    }

    #[allow(unreachable_code)]
    Ok(false)
}

/// Single source of truth for "which Codex processes are live right now",
/// shared by the detector and by the switch/terminate/restart path.
///
/// A window-less Codex root is still a live instance — a headless CLI in a
/// terminal, a tray-minimized desktop app, an Electron restart in flight — so
/// every root counts. Only IDE-plugin trees are ignored.
#[cfg(windows)]
fn windows_active_codex_roots(
    processes: &[WindowsCodexProcess],
) -> (Vec<WindowsCodexProcess>, usize) {
    let mut active = Vec::new();
    let mut ignored = 0;

    for process in processes
        .iter()
        .filter(|process| is_windows_codex_root_process(process))
    {
        if is_ide_plugin_process(&process.command_line.to_ascii_lowercase()) {
            ignored += 1;
            continue;
        }
        active.push(process.clone());
    }

    // Desktop roots first: relaunching the packaged app by its AppUserModelId is
    // silent, while relaunching a CLI opens a console window. Ordering here is
    // what `snapshot_restart_target` reads as "the" restart target.
    active.sort_by_key(|process| {
        (
            !is_windows_codex_desktop_process(process),
            process.process_id,
        )
    });
    (active, ignored)
}

#[cfg(windows)]
fn find_windows_codex_processes() -> anyhow::Result<(Vec<u32>, usize)> {
    let processes = query_windows_codex_processes()?;
    let (active_roots, ignored_count) = windows_active_codex_roots(&processes);
    let mut active_pids = active_roots
        .into_iter()
        .map(|process| process.process_id)
        .collect::<Vec<_>>();
    active_pids.dedup();

    Ok((active_pids, ignored_count))
}

#[cfg(windows)]
pub(super) fn running_codex_cli() -> Option<std::path::PathBuf> {
    let root = dirs::data_local_dir()?.join("OpenAI/Codex/bin").canonicalize().ok()?;
    query_windows_codex_processes().ok()?.into_iter().find_map(|process| {
        let path = std::path::PathBuf::from(process.executable_path).canonicalize().ok()?;
        (path.starts_with(&root) && path.file_name()?.to_str()?.eq_ignore_ascii_case("codex.exe"))
            .then_some(path)
    })
}

#[cfg(windows)]
fn query_windows_codex_processes() -> anyhow::Result<Vec<WindowsCodexProcess>> {
    const POWERSHELL_SCRIPT: &str = r#"
[Console]::OutputEncoding = [Text.UTF8Encoding]::new()
Get-CimInstance Win32_Process |
  Where-Object { $_.Name -ieq 'codex.exe' -or $_.Name -ieq 'ChatGPT.exe' } |
  ForEach-Object {
    [PSCustomObject]@{
      Name = $_.Name
      ProcessId = [uint32]$_.ProcessId
      ExecutablePath = if ($_.ExecutablePath) { $_.ExecutablePath } else { '' }
      CommandLine = if ($_.CommandLine) { $_.CommandLine } else { '' }
    }
  } |
  ConvertTo-Json -Compress
"#;

    let output = Command::new("powershell.exe")
        .creation_flags(CREATE_NO_WINDOW)
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            POWERSHELL_SCRIPT,
        ])
        .output()
        .context("failed to query Windows process list")?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        anyhow::bail!("PowerShell process query failed: {}", stderr.trim());
    }

    query_windows_codex_processes_from_output(&output.stdout)
}

#[cfg(windows)]
fn query_windows_codex_processes_from_output(
    stdout: &[u8],
) -> anyhow::Result<Vec<WindowsCodexProcess>> {
    let stdout = String::from_utf8_lossy(stdout);
    let trimmed = stdout.trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }

    let value: serde_json::Value =
        serde_json::from_str(trimmed).context("failed to parse Windows process JSON")?;

    match value {
        serde_json::Value::Array(values) => values
            .into_iter()
            .map(|value| {
                serde_json::from_value(value)
                    .context("failed to deserialize Windows Codex process entry")
            })
            .collect(),
        value => Ok(vec![serde_json::from_value(value)
            .context("failed to deserialize Windows Codex process entry")?]),
    }
}

#[cfg(windows)]
/// True for a process that owns a Codex session, as opposed to one of its
/// children.
///
/// Two shapes exist on Windows and they look nothing alike:
///
/// * the **desktop app** — an MSIX package whose main process is `ChatGPT.exe`
///   under `...\OpenAI.Codex_<version>__<publisher>\app\`. Electron's renderer
///   and utility children carry `--type=`, so only the main process survives
///   this filter. Older unpackaged builds shipped it as `Codex.exe`.
/// * the **CLI** — a bare `codex.exe` in a terminal.
///
/// Everything the desktop app spawns to do the actual work is skipped: it runs
/// `%LOCALAPPDATA%\OpenAI\Codex\bin\<hash>\codex.exe ... app-server`, which is named
/// `codex.exe` and has no `--type=`. Treating that core as a root is what made
/// switching relaunch it directly and pop a console window.
fn is_windows_codex_root_process(process: &WindowsCodexProcess) -> bool {
    let name = process.name.to_ascii_lowercase();
    let command = process.command_line.to_ascii_lowercase();
    let executable = process.executable_path.to_ascii_lowercase();

    if command.contains("--type=") {
        return false;
    }

    if is_windows_codex_desktop_process(process) {
        return true;
    }

    // No "codex-switcher" guard: the switcher's own binary is
    // codex-switcher.exe, which `name == "codex.exe"` already excludes, while
    // such a guard would drop a real Codex CLI whose arguments merely mention a
    // path containing "codex-switcher".
    name == "codex.exe"
        && !command.contains("app-server")
        && !command.contains("resources\\codex.exe")
        && !executable.contains("\\openai\\codex\\bin\\")
}

/// True for the Codex desktop app's main process (see above).
#[cfg(windows)]
fn is_windows_codex_desktop_process(process: &WindowsCodexProcess) -> bool {
    let name = process.name.to_ascii_lowercase();
    let executable = process.executable_path.to_ascii_lowercase();

    // `ChatGPT.exe` alone is not enough — the plain ChatGPT desktop app shares
    // the binary name. The package identity is what marks it as Codex.
    (name == "chatgpt.exe" || name == "codex.exe") && executable.contains("openai.codex")
}

#[cfg(windows)]
fn get_windows_codex_app_user_model_id(process: &WindowsCodexProcess) -> Option<String> {
    let executable = process.executable_path.to_ascii_lowercase();
    let marker = "\\windowsapps\\";
    let marker_index = executable.find(marker)?;
    let after_marker = &process.executable_path[marker_index + marker.len()..];
    let package_full_name = after_marker.split('\\').next()?.trim();
    if package_full_name.is_empty() {
        return None;
    }

    if let Some((package_name_and_version, publisher_id)) = package_full_name.split_once("__") {
        if let Some(package_name) = package_name_and_version.split('_').next() {
            if !package_name.is_empty() && !publisher_id.is_empty() {
                return Some(format!("{package_name}_{publisher_id}!App"));
            }
        }
    }

    Some(format!("{package_full_name}!App"))
}

#[cfg(windows)]
fn find_windows_codex_app_user_model_id() -> anyhow::Result<Option<String>> {
    const POWERSHELL_SCRIPT: &str = r#"
[Console]::OutputEncoding = [Text.UTF8Encoding]::new()
Get-StartApps |
  Where-Object { $_.AppID -like 'OpenAI.Codex*' } |
  Select-Object -First 1 -ExpandProperty AppID
"#;

    let output = Command::new("powershell.exe")
        .creation_flags(CREATE_NO_WINDOW)
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            POWERSHELL_SCRIPT,
        ])
        .output()
        .context("failed to query Codex Start app")?;

    if !output.status.success() {
        return Ok(None);
    }

    let app_id = String::from_utf8_lossy(&output.stdout).trim().to_string();
    Ok((!app_id.is_empty()).then_some(app_id))
}

#[cfg(any(unix, windows))]
fn is_ide_plugin_process(command: &str) -> bool {
    command.contains(".antigravity")
        || command.contains("openai.chatgpt")
        || command.contains(".vscode")
}
