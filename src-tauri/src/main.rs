#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[cfg(windows)]
use std::os::windows::process::CommandExt;
use std::{
    fs,
    io::{BufRead, BufReader, Write},
    path::PathBuf,
    process::{Child, Command, Stdio},
    sync::{mpsc, Arc, Mutex},
    time::{Duration, Instant},
};
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

struct Backend(Mutex<Child>);
impl Drop for Backend {
    fn drop(&mut self) {
        if let Ok(child) = self.0.get_mut() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

fn settings_dir(app: &tauri::App) -> Result<PathBuf, Box<dyn std::error::Error>> {
    Ok(std::env::var_os("SCRUM_CANVAS_DESKTOP_PROFILE")
        .map(PathBuf::from)
        .unwrap_or(app.path().app_config_dir()?))
}

fn workspace(app: &tauri::App) -> Result<PathBuf, Box<dyn std::error::Error>> {
    let settings = settings_dir(app)?;
    fs::create_dir_all(&settings)?;
    let pointer = settings.join("workspace-path.txt");
    if let Some(directory) = std::env::var_os("SCRUM_CANVAS_DATA_DIR") {
        let directory = PathBuf::from(directory);
        // Explicitly supplied locations must already exist: never silently open a new board.
        let directory = directory.canonicalize()?;
        if !directory.is_dir() {
            return Err("Workspace is not a directory".into());
        }
        fs::write(pointer, directory.to_string_lossy().as_bytes())?;
        return Ok(directory);
    }
    if pointer.exists() {
        let directory = PathBuf::from(fs::read_to_string(pointer)?);
        if !directory.is_dir() {
            return Err(
                "The saved workspace folder is missing. Restore it before starting.".into(),
            );
        }
        return Ok(directory);
    }
    let directory = app.path().app_local_data_dir()?.join("data");
    fs::create_dir_all(&directory)?;
    Ok(directory)
}

fn setup(app: &mut tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let data = workspace(app)?;
    let settings = settings_dir(app)?;
    let port_file = settings.join("backend-port.txt");
    let preferred_port = fs::read_to_string(&port_file)
        .ok()
        .and_then(|value| value.trim().parse::<u16>().ok())
        .unwrap_or(0);
    let runtime = if cfg!(debug_assertions) {
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("runtime")
    } else {
        app.path().resource_dir()?.join("runtime")
    };
    let logs = app.path().app_log_dir()?;
    fs::create_dir_all(&logs)?;
    let log = fs::File::create(logs.join("backend.log"))?;
    let mut command = Command::new(runtime.join("node.exe"));
    command
        .arg(runtime.join("server/index.cjs"))
        .current_dir(&runtime)
        .env("SCRUM_CANVAS_DATA_DIR", &data)
        .env("SCRUM_CANVAS_PORT", preferred_port.to_string())
        .env("SCRUM_CANVAS_HOST", "127.0.0.1")
        .env("SCRUM_CANVAS_DESKTOP", "1")
        .env_remove("NODE_OPTIONS")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::from(log));
    #[cfg(windows)]
    command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    let mut child = command.spawn()?;
    let stdout = child.stdout.take().ok_or("Missing backend stdout")?;
    let backend = Arc::new(Backend(Mutex::new(child)));
    let (sender, receiver) = mpsc::channel();
    std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            if let Some(port) = line.strip_prefix("SCRUM_DESKTOP_READY=") {
                if let Ok(port) = port.parse::<u16>() {
                    let _ = sender.send(port);
                }
            }
        }
    });
    let port = receiver
        .recv_timeout(Duration::from_secs(45))
        .map_err(|_| {
            format!(
                "Backend did not start. See {}",
                logs.join("backend.log").display()
            )
        })?;
    // Preserve the origin so language preferences survive desktop restarts.
    fs::write(port_file, port.to_string())?;
    let url = format!("http://127.0.0.1:{port}");
    let origin = url.clone();
    let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url.parse()?))
        .title("Scrum Canvas")
        .inner_size(1360.0, 900.0)
        .min_inner_size(1060.0, 640.0)
        .prevent_overflow()
        // Keep HTML5 column dragging enabled in WebView2 on Windows.
        .disable_drag_drop_handler()
        .data_directory(settings.join("webview"))
        .on_navigation(move |target| {
            target.as_str() == origin || target.as_str().starts_with(&format!("{origin}/"))
        })
        .build()?;
    let window_handle = window.clone();
    let close_backend = backend.clone();
    window.on_window_event(move |event| {
        if let tauri::WindowEvent::CloseRequested { api, .. } = event {
            api.prevent_close();
            // The UI flushes its draft before requesting backend shutdown.
            // During initial loading there is no draft, so close directly.
            if window_handle.eval("if (window.__SCRUM_DESKTOP_READY__) { window.dispatchEvent(new Event('scrum-desktop-close')); } else { fetch('/api/desktop/close', {method:'POST', headers:{'X-Scrum-Desktop':'1'}}); }").is_err() {
                if let Ok(mut child) = close_backend.0.lock() {
                    if let Some(stdin) = child.stdin.as_mut() { let _ = stdin.write_all(b"shutdown\n"); }
                }
            }
        }
    });
    let handle = app.handle().clone();
    let monitor = backend.clone();
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_millis(200));
        let exited = monitor
            .0
            .lock()
            .ok()
            .and_then(|mut child| child.try_wait().ok().flatten());
        if let Some(status) = exited {
            handle.exit(status.code().unwrap_or(1));
            break;
        }
    });
    app.manage(backend);
    Ok(())
}

fn main() {
    let application = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }))
        .setup(setup)
        .build(tauri::generate_context!());
    match application {
        Ok(app) => app.run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                if let Some(backend) = app.try_state::<Arc<Backend>>() {
                    if let Ok(mut child) = backend.0.lock() {
                        if let Some(stdin) = child.stdin.as_mut() {
                            let _ = stdin.write_all(b"shutdown\n");
                        }
                        let deadline = Instant::now() + Duration::from_secs(30);
                        while matches!(child.try_wait(), Ok(None)) && Instant::now() < deadline {
                            std::thread::sleep(Duration::from_millis(100));
                        }
                        let _ = child.kill();
                        let _ = child.wait();
                    }
                }
            }
        }),
        Err(error) => show_error(&error.to_string()),
    }
}

#[cfg(windows)]
fn show_error(message: &str) {
    #[link(name = "user32")]
    extern "system" {
        fn MessageBoxW(
            window: *mut std::ffi::c_void,
            text: *const u16,
            caption: *const u16,
            flags: u32,
        ) -> i32;
    }
    let text: Vec<u16> = format!("启动失败 / Startup failed\n\n{message}")
        .encode_utf16()
        .chain(Some(0))
        .collect();
    let title: Vec<u16> = "Scrum Canvas".encode_utf16().chain(Some(0)).collect();
    unsafe {
        MessageBoxW(std::ptr::null_mut(), text.as_ptr(), title.as_ptr(), 0x10);
    }
}
#[cfg(not(windows))]
fn show_error(message: &str) {
    eprintln!("{message}");
}
