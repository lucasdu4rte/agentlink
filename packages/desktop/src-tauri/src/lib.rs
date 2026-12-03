use serde::Serialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Mutex, OnceLock};
use tauri::ipc::Channel;
use tauri::State;
use tokio::io::{AsyncBufReadExt, AsyncRead, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::oneshot;

#[cfg(windows)]
const CLI_FILE: &str = "agentlink.exe";
#[cfg(not(windows))]
const CLI_FILE: &str = "agentlink";

const WSL_CLI: &str = "$HOME/.local/bin/agentlink";
const INSTALL_SCRIPT_URL: &str = "https://raw.githubusercontent.com/lucasdu4rte/agentlink/main/install.sh";
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
enum Backend {
    Local,
    Wsl,
}

#[derive(Default)]
struct Streams(Mutex<HashMap<String, oneshot::Sender<()>>>);

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CliLocation {
    backend: Backend,
    installed: Option<String>,
    bundled: Option<String>,
    install_target: String,
}

#[derive(Serialize)]
struct CliOutput {
    code: i32,
    stdout: String,
    stderr: String,
}

#[derive(Clone, Serialize)]
#[serde(tag = "kind", content = "line", rename_all = "camelCase")]
enum StreamLine {
    Stdout(String),
    Stderr(String),
}

fn hide_window(command: &mut std::process::Command) -> &mut std::process::Command {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    command
}

fn home() -> PathBuf {
    std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(PathBuf::from).unwrap_or_default()
}

fn install_target() -> PathBuf {
    if cfg!(windows) {
        let local = std::env::var_os("LOCALAPPDATA").map(PathBuf::from).unwrap_or_else(|| home().join("AppData").join("Local"));
        return local.join("Programs").join("agentlink").join(CLI_FILE);
    }
    home().join(".local").join("bin").join(CLI_FILE)
}

fn bundled_cli() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let candidate = exe.parent()?.join(CLI_FILE);
    candidate.is_file().then_some(candidate)
}

fn wsl_succeeds(script: &str) -> bool {
    hide_window(std::process::Command::new("wsl.exe").args(["--exec", "sh", "-lc", script]))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|status| status.success())
        .unwrap_or(false)
}

fn detect_backend() -> Backend {
    match std::env::var("AGENTLINK_BACKEND").as_deref() {
        Ok("wsl") => return Backend::Wsl,
        Ok("local") => return Backend::Local,
        _ => {}
    }
    if !cfg!(windows) {
        return Backend::Local;
    }
    if wsl_succeeds(&format!("test -x \"{WSL_CLI}\"")) {
        return Backend::Wsl;
    }
    if install_target().is_file() {
        return Backend::Local;
    }
    if wsl_succeeds("command -v curl >/dev/null") {
        return Backend::Wsl;
    }
    Backend::Local
}

fn backend() -> Backend {
    static BACKEND: OnceLock<Backend> = OnceLock::new();
    *BACKEND.get_or_init(detect_backend)
}

fn login_shell_path() -> Option<String> {
    if cfg!(windows) {
        return None;
    }
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
    let output = std::process::Command::new(shell).args(["-lc", "printf %s \"$PATH\""]).stdin(Stdio::null()).output().ok()?;
    let path = String::from_utf8(output.stdout).ok()?;
    (!path.trim().is_empty()).then(|| path.trim().to_string())
}

fn child_path() -> &'static str {
    static PATH: OnceLock<String> = OnceLock::new();
    PATH.get_or_init(|| {
        let separator = if cfg!(windows) { ";" } else { ":" };
        let mut entries: Vec<String> = vec![install_target().parent().unwrap_or(Path::new("")).display().to_string()];
        if !cfg!(windows) {
            entries.push(home().join(".bun").join("bin").display().to_string());
            entries.push("/opt/homebrew/bin".into());
            entries.push("/usr/local/bin".into());
        }
        if let Some(shell_path) = login_shell_path() {
            entries.push(shell_path);
        }
        if let Ok(current) = std::env::var("PATH") {
            entries.push(current);
        }
        entries.join(separator)
    })
}

fn find_on_path(path: &str) -> Option<PathBuf> {
    let separator = if cfg!(windows) { ';' } else { ':' };
    path.split(separator).map(|dir| Path::new(dir).join(CLI_FILE)).find(|candidate| candidate.is_file())
}

fn resolve_local_cli() -> Option<PathBuf> {
    if let Some(explicit) = std::env::var_os("AGENTLINK_CLI") {
        return Some(PathBuf::from(explicit));
    }
    let target = install_target();
    if target.is_file() {
        return Some(target);
    }
    find_on_path(child_path()).or_else(bundled_cli)
}

fn wsl_command(args: &[String], env: &HashMap<String, String>) -> Command {
    let mut command = Command::new("wsl.exe");
    command.args(["--exec", "sh", "-lc", &format!("exec \"{WSL_CLI}\" \"$@\""), "agentlink"]).args(args);
    let mut shared: Vec<String> = std::env::var("WSLENV").ok().filter(|value| !value.is_empty()).into_iter().collect();
    for name in env.keys().chain(std::iter::once(&"NO_COLOR".to_string())) {
        shared.push(format!("{name}/u"));
    }
    command.envs(env).env("NO_COLOR", "1").env("WSLENV", shared.join(":"));
    command
}

fn local_command(args: &[String], env: &HashMap<String, String>) -> Result<Command, String> {
    let cli = resolve_local_cli().ok_or("O agentlink não está instalado.")?;
    let mut command = Command::new(cli);
    command.args(args).envs(env).env("PATH", child_path()).env("NO_COLOR", "1");
    Ok(command)
}

fn command_for(args: &[String], env: &HashMap<String, String>) -> Result<Command, String> {
    let mut command = match backend() {
        Backend::Wsl => wsl_command(args, env),
        Backend::Local => local_command(args, env)?,
    };
    command.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(CREATE_NO_WINDOW);
    Ok(command)
}

#[tauri::command]
async fn locate_cli() -> CliLocation {
    tauri::async_runtime::spawn_blocking(find_cli).await.unwrap_or_else(|_| CliLocation { backend: Backend::Local, installed: None, bundled: None, install_target: String::new() })
}

fn find_cli() -> CliLocation {
    if backend() == Backend::Wsl {
        let installed = wsl_succeeds(&format!("test -x \"{WSL_CLI}\"")).then(|| "WSL: ~/.local/bin/agentlink".to_string());
        return CliLocation { backend: Backend::Wsl, installed, bundled: None, install_target: "WSL: ~/.local/bin/agentlink".into() };
    }
    let installed = resolve_local_cli().filter(|path| Some(path) != bundled_cli().as_ref());
    CliLocation {
        backend: Backend::Local,
        installed: installed.map(|path| path.display().to_string()),
        bundled: bundled_cli().map(|path| path.display().to_string()),
        install_target: install_target().display().to_string(),
    }
}

async fn install_in_wsl() -> Result<String, String> {
    let script = format!("curl -fsSL '{INSTALL_SCRIPT_URL}' | sh");
    let mut command = Command::new("wsl.exe");
    command.args(["--exec", "sh", "-lc", &script]).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    #[cfg(windows)]
    command.creation_flags(CREATE_NO_WINDOW);
    let output = command.output().await.map_err(|error| error.to_string())?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).trim().to_string());
    }
    Ok("WSL: ~/.local/bin/agentlink".into())
}

fn copy_bundled_cli() -> Result<String, String> {
    let source = bundled_cli().ok_or("Este app não traz o CLI embutido.")?;
    let target = install_target();
    let dir = target.parent().ok_or("Destino inválido.")?;
    std::fs::create_dir_all(dir).map_err(|error| error.to_string())?;
    let staging = target.with_extension("download");
    std::fs::copy(&source, &staging).map_err(|error| error.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&staging, std::fs::Permissions::from_mode(0o755)).map_err(|error| error.to_string())?;
    }
    std::fs::rename(&staging, &target).map_err(|error| error.to_string())?;
    Ok(target.display().to_string())
}

#[tauri::command]
async fn install_cli() -> Result<String, String> {
    match backend() {
        Backend::Wsl => install_in_wsl().await,
        Backend::Local => copy_bundled_cli(),
    }
}

#[tauri::command]
async fn cli(args: Vec<String>, env: Option<HashMap<String, String>>) -> Result<CliOutput, String> {
    let output = command_for(&args, &env.unwrap_or_default())?.output().await.map_err(|error| error.to_string())?;
    Ok(CliOutput {
        code: output.status.code().unwrap_or(-1),
        stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
    })
}

fn forward_lines<R: AsyncRead + Unpin + Send + 'static>(reader: R, channel: Channel<StreamLine>, wrap: fn(String) -> StreamLine) -> tokio::task::JoinHandle<String> {
    tokio::spawn(async move {
        let mut lines = BufReader::new(reader).lines();
        let mut collected = String::new();
        while let Ok(Some(line)) = lines.next_line().await {
            collected.push_str(&line);
            collected.push('\n');
            let _ = channel.send(wrap(line));
        }
        collected
    })
}

async fn wait_or_cancel(child: &mut Child, cancel: oneshot::Receiver<()>) -> i32 {
    tokio::select! {
        status = child.wait() => status.ok().and_then(|status| status.code()).unwrap_or(-1),
        _ = cancel => {
            let _ = child.kill().await;
            -2
        }
    }
}

#[tauri::command]
async fn cli_stream(id: String, args: Vec<String>, on_line: Channel<StreamLine>, streams: State<'_, Streams>) -> Result<CliOutput, String> {
    let mut child = command_for(&args, &HashMap::new())?.spawn().map_err(|error| error.to_string())?;
    let stdout = forward_lines(child.stdout.take().ok_or("sem stdout")?, on_line.clone(), StreamLine::Stdout);
    let stderr = forward_lines(child.stderr.take().ok_or("sem stderr")?, on_line, StreamLine::Stderr);
    let (cancel, cancelled) = oneshot::channel();
    streams.0.lock().map_err(|error| error.to_string())?.insert(id.clone(), cancel);
    let code = wait_or_cancel(&mut child, cancelled).await;
    streams.0.lock().map_err(|error| error.to_string())?.remove(&id);
    Ok(CliOutput {
        code,
        stdout: stdout.await.unwrap_or_default(),
        stderr: stderr.await.unwrap_or_default(),
    })
}

#[tauri::command]
fn cli_cancel(id: String, streams: State<'_, Streams>) {
    let sender = streams.0.lock().ok().and_then(|mut map| map.remove(&id));
    if let Some(sender) = sender {
        let _ = sender.send(());
    }
}

const NATIVE_WATCH_QUERY: &str = "@(Get-CimInstance Win32_Process -Filter \"Name='agentlink.exe'\" | Where-Object { $_.CommandLine -match '\\swatch\\s*$' }).Count";

fn native_windows_watch_running() -> bool {
    hide_window(std::process::Command::new("powershell").args(["-NoProfile", "-NonInteractive", "-Command", NATIVE_WATCH_QUERY]))
        .stdin(Stdio::null())
        .output()
        .map(|output| String::from_utf8_lossy(&output.stdout).trim().parse::<u32>().unwrap_or(0) > 0)
        .unwrap_or(false)
}

#[tauri::command]
async fn watch_running() -> bool {
    tauri::async_runtime::spawn_blocking(|| {
        if backend() == Backend::Wsl {
            return wsl_succeeds("pgrep -f 'agentlink watch' >/dev/null");
        }
        if cfg!(windows) {
            return native_windows_watch_running();
        }
        std::process::Command::new("pgrep").args(["-f", "agentlink watch"]).stdout(Stdio::null()).status().map(|status| status.success()).unwrap_or(false)
    })
    .await
    .unwrap_or(false)
}

#[tauri::command]
fn open_external(url: String) -> Result<(), String> {
    if !url.starts_with("https://") {
        return Err("Só links https.".into());
    }
    let mut command = if cfg!(target_os = "macos") {
        std::process::Command::new("open")
    } else if cfg!(windows) {
        let mut start = std::process::Command::new("rundll32");
        start.arg("url.dll,FileProtocolHandler");
        start
    } else {
        std::process::Command::new("xdg-open")
    };
    hide_window(command.arg(url)).spawn().map(|_| ()).map_err(|error| error.to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_notification::init())
        .manage(Streams::default())
        .invoke_handler(tauri::generate_handler![locate_cli, install_cli, cli, cli_stream, cli_cancel, watch_running, open_external])
        .run(tauri::generate_context!())
        .expect("error while running agentlink");
}
