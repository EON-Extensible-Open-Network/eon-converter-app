// SPDX-License-Identifier: GPL-3.0-or-later
// SPDX-FileCopyrightText: 2026 EON contributors
//
// Additional permission under GNU GPL version 3 section 7:
// see LICENSE-EXCEPTION.md (EON Module ABI Exception 1.0).

//! EON Converter -- the window and the command line.
//!
//! ```text
//! eon-converter [FILE...]                       open the window with these files
//! eon-converter --formats FILE                  what FILE is and every format it can become
//! eon-converter --convert FILE FORMAT [FOLDER]  convert, beside FILE unless FOLDER is given
//! eon-converter --selftest [REPORT]             strings, interface, and real conversions
//! eon-converter --version
//! ```
//!
//! A release build on Windows has no console of its own: the command line's
//! output shows when it is redirected (`> report.txt`, `| more`).

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod checks;
mod jobs;
mod selftest;
mod settings;

use eon_converter_core::{Converter, Options, Progress};
use jobs::{Jobs, TargetView};
use serde::Serialize;
use serde_json::{json, Value};
use settings::{family_key, Settings};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError};
use tauri::{Emitter, Manager};

const INDEX: &str = include_str!("../../src/index.html");
const SCRIPT: &str = include_str!("../../src/app.js");
pub const EN: &str = include_str!("../i18n/en.json");
pub const TR: &str = include_str!("../i18n/tr.json");

/// The commands below, by name: the interface may invoke only these
/// (`--selftest` checks). Keep in step with `generate_handler!`.
const COMMANDS: &[&str] = &[
    "strings",
    "boot",
    "jobs",
    "add_files",
    "add_folder",
    "targets",
    "set_target",
    "set_target_family",
    "set_options",
    "convert",
    "convert_all",
    "cancel",
    "remove",
    "clear_done",
    "open_result",
    "show_result",
    "pick_output",
    "output_beside",
    "save_settings",
    "engines",
];

/// The per-user data folder; the engines live in its `tools/`.
/// `EON_CONVERTER_DATA` overrides it, for tests.
fn data_dir() -> PathBuf {
    if let Some(d) = std::env::var_os("EON_CONVERTER_DATA") {
        return PathBuf::from(d);
    }
    let home = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .unwrap_or_default();
    let base = if cfg!(windows) {
        std::env::var_os("LOCALAPPDATA")
            .map_or_else(|| home.join("AppData").join("Local"), PathBuf::from)
    } else if cfg!(target_os = "macos") {
        home.join("Library").join("Application Support")
    } else {
        std::env::var_os("XDG_DATA_HOME")
            .map_or_else(|| home.join(".local").join("share"), PathBuf::from)
    };
    base.join("EON").join("Converter")
}

struct App {
    jobs: Arc<Jobs>,
    settings: Mutex<Settings>,
    data: PathBuf,
}

impl App {
    fn settings(&self) -> Settings {
        self.settings
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }

    fn update(&self, f: impl FnOnce(&mut Settings)) {
        let mut s = self.settings.lock().unwrap_or_else(PoisonError::into_inner);
        f(&mut s);
        s.save(&self.data);
    }

    fn add(&self, app: &tauri::AppHandle, paths: &[PathBuf]) -> Value {
        let settings = self.settings();
        let (added, passed) = self.jobs.add(paths, &|family| {
            settings.last.get(&family_key(family)).cloned()
        });
        let _ = app.emit("jobs", self.jobs.views());
        json!({ "added": added, "passed": passed })
    }
}

type State<'a> = tauri::State<'a, Arc<App>>;

#[derive(Debug, Serialize)]
struct Failure {
    code: String,
    message: String,
}

impl From<eon_converter_core::Error> for Failure {
    fn from(e: eon_converter_core::Error) -> Self {
        Failure {
            code: e.code().to_owned(),
            message: e.to_string(),
        }
    }
}

fn failure(code: &str, message: impl Into<String>) -> Failure {
    Failure {
        code: code.to_owned(),
        message: message.into(),
    }
}

#[tauri::command(async)]
fn strings(language: String) -> Value {
    let text = if language.starts_with("tr") { TR } else { EN };
    serde_json::from_str(text).unwrap_or(Value::Null)
}

#[tauri::command(async)]
fn boot(state: State<'_>) -> Value {
    let s = state.settings();
    json!({
        "version": env!("CARGO_PKG_VERSION"),
        "theme": s.theme,
        "language": s.language,
        "output": s.output_name(),
        "jobs": state.jobs.views(),
        "at_once": jobs::AT_ONCE,
    })
}

#[tauri::command(async)]
fn jobs(state: State<'_>) -> Vec<jobs::View> {
    state.jobs.views()
}

#[tauri::command(async)]
fn add_files(app: tauri::AppHandle, state: State<'_>) -> Value {
    use tauri_plugin_dialog::DialogExt;
    let picked: Vec<PathBuf> = app
        .dialog()
        .file()
        .blocking_pick_files()
        .unwrap_or_default()
        .into_iter()
        .filter_map(|p| p.into_path().ok())
        .collect();
    state.add(&app, &picked)
}

#[tauri::command(async)]
fn add_folder(app: tauri::AppHandle, state: State<'_>) -> Value {
    use tauri_plugin_dialog::DialogExt;
    let picked: Vec<PathBuf> = app
        .dialog()
        .file()
        .blocking_pick_folder()
        .and_then(|p| p.into_path().ok())
        .into_iter()
        .collect();
    state.add(&app, &picked)
}

#[tauri::command(async)]
fn targets(state: State<'_>, id: u64) -> Vec<TargetView> {
    state.jobs.targets(id)
}

#[tauri::command(async)]
fn set_target(state: State<'_>, id: u64, format: String) -> Result<(), Failure> {
    state.jobs.set_target(id, &format)?;
    if let Some(family) = state.jobs.family_of(id) {
        state.update(|s| {
            s.last.insert(family_key(family), format);
        });
    }
    Ok(())
}

#[tauri::command(async)]
fn set_target_family(state: State<'_>, id: u64, format: String) -> usize {
    let Some(family) = state.jobs.family_of(id) else {
        return 0;
    };
    let n = state.jobs.set_target_family(family, &format);
    state.update(|s| {
        s.last.insert(family_key(family), format);
    });
    n
}

#[tauri::command(async)]
fn set_options(state: State<'_>, id: u64, options: Options) {
    state.jobs.set_options(id, options);
}

#[tauri::command(async)]
fn convert(state: State<'_>, id: u64) {
    state.jobs.convert(id);
}

#[tauri::command(async)]
fn convert_all(state: State<'_>) -> usize {
    state.jobs.convert_all()
}

#[tauri::command(async)]
fn cancel(state: State<'_>, id: u64) {
    state.jobs.cancel(id);
}

#[tauri::command(async)]
fn remove(app: tauri::AppHandle, state: State<'_>, id: u64) {
    state.jobs.remove(id);
    let _ = app.emit("jobs", state.jobs.views());
}

#[tauri::command(async)]
fn clear_done(app: tauri::AppHandle, state: State<'_>) {
    state.jobs.clear_done();
    let _ = app.emit("jobs", state.jobs.views());
}

#[tauri::command(async)]
fn open_result(state: State<'_>, id: u64) -> Result<(), Failure> {
    let path = state
        .jobs
        .result(id)
        .ok_or_else(|| failure("not_found", "the result is no longer there"))?;
    tauri_plugin_opener::open_path(&path, None::<&str>).map_err(|e| failure("open", e.to_string()))
}

#[tauri::command(async)]
fn show_result(state: State<'_>, id: u64) -> Result<(), Failure> {
    let path = state
        .jobs
        .result(id)
        .or_else(|| state.jobs.original(id))
        .filter(|p| p.exists())
        .ok_or_else(|| failure("not_found", "the file is no longer there"))?;
    tauri_plugin_opener::reveal_item_in_dir(&path).map_err(|e| failure("open", e.to_string()))
}

#[tauri::command(async)]
fn pick_output(app: tauri::AppHandle, state: State<'_>) -> Option<String> {
    use tauri_plugin_dialog::DialogExt;
    let folder = app
        .dialog()
        .file()
        .blocking_pick_folder()
        .and_then(|p| p.into_path().ok())?;
    *state
        .jobs
        .output
        .lock()
        .unwrap_or_else(PoisonError::into_inner) = Some(folder.clone());
    state.update(|s| s.output = Some(folder));
    state.settings().output_name()
}

#[tauri::command(async)]
fn output_beside(state: State<'_>) {
    *state
        .jobs
        .output
        .lock()
        .unwrap_or_else(PoisonError::into_inner) = None;
    state.update(|s| s.output = None);
}

#[tauri::command(async)]
fn save_settings(state: State<'_>, theme: String, language: String) {
    state.update(|s| {
        s.theme = theme;
        s.language = language;
    });
}

#[tauri::command(async)]
fn engines(state: State<'_>) -> Value {
    json!(state.jobs.core.engines())
}

fn show(app: &tauri::AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

/// Files named on the command line (an "Open with" from the file manager).
fn files_in(args: &[String]) -> Vec<PathBuf> {
    args.iter()
        .skip(1)
        .filter(|a| !a.starts_with("--"))
        .map(PathBuf::from)
        .filter(|p| p.exists())
        .collect()
}

fn main_window(app: &tauri::AppHandle) -> tauri::Result<()> {
    #[allow(unused_mut)]
    let mut builder =
        tauri::WebviewWindowBuilder::new(app, "main", tauri::WebviewUrl::App("index.html".into()))
            .title("EON Converter")
            .inner_size(1180.0, 760.0)
            .min_inner_size(820.0, 540.0)
            .decorations(false)
            .shadow(true)
            .visible(true);
    // Debug builds only: a DevTools port for tools/ui-check.mjs.
    #[cfg(debug_assertions)]
    if let Ok(extra) = std::env::var("EON_WEBVIEW_ARGS") {
        builder = builder.additional_browser_args(&format!(
            "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection {extra}"
        ));
    }
    let window = builder.build()?;
    let handle = app.clone();
    window.on_window_event(move |event| match event {
        tauri::WindowEvent::DragDrop(drop) => match drop {
            tauri::DragDropEvent::Enter { .. } | tauri::DragDropEvent::Over { .. } => {
                let _ = handle.emit("drag", true);
            }
            tauri::DragDropEvent::Leave => {
                let _ = handle.emit("drag", false);
            }
            tauri::DragDropEvent::Drop { paths, .. } => {
                let _ = handle.emit("drag", false);
                let state = handle.state::<Arc<App>>();
                let outcome = state.add(&handle, paths);
                let _ = handle.emit("added", outcome);
            }
            _ => {}
        },
        tauri::WindowEvent::CloseRequested { .. } => {
            handle.state::<Arc<App>>().jobs.shutdown();
        }
        _ => {}
    });
    Ok(())
}

fn window(args: &[String]) {
    let data = data_dir();
    let first = files_in(args);
    let app = tauri::Builder::default()
        // First: a second start hands its files to the first window and exits.
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            show(app);
            let files = files_in(&args);
            if !files.is_empty() {
                let state = app.state::<Arc<App>>();
                let outcome = state.add(app, &files);
                let _ = app.emit("added", outcome);
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .setup(move |app| {
            let handle = app.handle().clone();
            let settings = Settings::load(&data);
            let core = Converter::new(&data)
                .map_err(|e| Box::<dyn std::error::Error>::from(e.to_string()))?;
            let h = handle.clone();
            let jobs = Jobs::new(core, move |id| {
                if let Some(state) = h.try_state::<Arc<App>>() {
                    if let Some(view) = state.jobs.view(id) {
                        let _ = h.emit("job", view);
                    }
                }
            });
            settings
                .output
                .clone_into(&mut jobs.output.lock().unwrap_or_else(PoisonError::into_inner));
            let state = Arc::new(App {
                jobs,
                settings: Mutex::new(settings),
                data: data.clone(),
            });
            if !first.is_empty() {
                let _ = state.add(&handle, &first);
            }
            app.manage(state);
            main_window(&handle)?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            strings,
            boot,
            jobs,
            add_files,
            add_folder,
            targets,
            set_target,
            set_target_family,
            set_options,
            convert,
            convert_all,
            cancel,
            remove,
            clear_done,
            open_result,
            show_result,
            pick_output,
            output_beside,
            save_settings,
            engines,
        ])
        .build(tauri::generate_context!());
    match app {
        Ok(app) => app.run(|_, _| {}),
        Err(e) => {
            eprintln!("EON Converter could not start: {e}");
            std::process::exit(1);
        }
    }
}

fn size(bytes: Option<u64>) -> String {
    match bytes {
        Some(b) if b >= 1 << 20 => format!("{:.0} MB", b as f64 / f64::from(1 << 20)),
        Some(b) => format!("{:.0} KB", b as f64 / 1024.0),
        None => String::new(),
    }
}

/// `--formats FILE`
fn cli_formats(file: &Path) -> i32 {
    let core = match Converter::new(&data_dir()) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("{e}");
            return 2;
        }
    };
    let format = match core.detect(file) {
        Ok(f) => f,
        Err(e) => {
            eprintln!("{}: {e}", file.display());
            return 1;
        }
    };
    println!("{}: {} ({})", file.display(), format.name, format.id);
    for t in core.targets(format.id) {
        let engines: Vec<&str> = t.steps.iter().map(|s| s.engine.name()).collect();
        let fetch: Vec<String> = t
            .fetch
            .iter()
            .map(|f| format!("{} {}", f.name, size(f.bytes)))
            .collect();
        println!(
            "  {:<6} {:<28} {:<28} {}{}",
            t.format.id,
            t.format.name,
            engines.join(" > "),
            if t.lossy { "loses some " } else { "" },
            if fetch.is_empty() {
                String::new()
            } else {
                format!("fetches {}", fetch.join(", "))
            }
        );
    }
    0
}

/// `--convert FILE FORMAT [FOLDER]`
fn cli_convert(file: &Path, to: &str, folder: Option<&Path>) -> i32 {
    let Ok(rt) = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
    else {
        return 2;
    };
    let core = match Converter::new(&data_dir()) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("{e}");
            return 2;
        }
    };
    let (_tx, rx) = tokio::sync::watch::channel(false);
    let last = Mutex::new(String::new());
    let progress = |p: Progress| {
        let line = match p {
            Progress::Fetching {
                engine,
                received,
                total,
            } => format!(
                "fetching {} {}{}",
                engine.name(),
                size(Some(received)),
                total
                    .map(|t| format!(" of {}", size(Some(t))))
                    .unwrap_or_default()
            ),
            Progress::Converting {
                step,
                steps,
                engine,
                fraction,
            } => format!(
                "step {step} of {steps}, {}: {:.0}%",
                engine.name(),
                fraction * 100.0
            ),
        };
        let mut l = last.lock().unwrap_or_else(PoisonError::into_inner);
        if *l != line {
            eprintln!("{line}");
            *l = line;
        }
    };
    match rt.block_on(core.convert(file, to, folder, &Options::default(), &progress, rx)) {
        Ok(made) => {
            println!("{}", made.display());
            0
        }
        Err(e) => {
            eprintln!("{}: {e}", e.code());
            1
        }
    }
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let arg = |i: usize| args.get(i).map(String::as_str);
    let code = match arg(1) {
        Some("--version" | "-V") => {
            println!("EON Converter {}", env!("CARGO_PKG_VERSION"));
            0
        }
        Some("--formats") => {
            if let Some(f) = arg(2) {
                cli_formats(Path::new(f))
            } else {
                eprintln!("usage: eon-converter --formats FILE");
                2
            }
        }
        Some("--convert") => {
            if let (Some(f), Some(to)) = (arg(2), arg(3)) {
                cli_convert(Path::new(f), to, arg(4).map(Path::new))
            } else {
                eprintln!("usage: eon-converter --convert FILE FORMAT [FOLDER]");
                2
            }
        }
        Some("--selftest") => {
            let report = selftest::run(INDEX, SCRIPT, COMMANDS);
            let ok = report.ends_with("ok\n");
            match arg(2) {
                Some(path) => {
                    if let Err(e) = std::fs::write(path, &report) {
                        eprintln!("could not write {path}: {e}");
                        std::process::exit(2);
                    }
                }
                None => print!("{report}"),
            }
            i32::from(!ok)
        }
        _ => {
            window(&args);
            0
        }
    };
    std::process::exit(code);
}
