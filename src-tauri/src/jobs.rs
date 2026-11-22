// SPDX-License-Identifier: GPL-3.0-or-later
// SPDX-FileCopyrightText: 2026 EON contributors
//
// Additional permission under GNU GPL version 3 section 7:
// see LICENSE-EXCEPTION.md (EON Module ABI Exception 1.0).

//! The files in the window and what is happening to each.
//!
//! Paths stay here. The interface is handed a view of each job -- its number,
//! its name, its formats and its state -- and asks for everything else by that
//! number (design.md, "Rules carried over from the family").

use eon_converter_core::format::{Family, Format};
use eon_converter_core::{Converter, Error, Options, Progress, Quality, Target};
use serde::Serialize;
use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};
use tokio::sync::watch;

/// Conversions running at once. Engines use every core they get; two keep the
/// window's own work and the disk from waiting behind one long video.
pub const AT_ONCE: usize = 2;

/// A folder is read this deep, and to this many files, and no further.
const FOLDER_DEPTH: usize = 8;
const FOLDER_FILES: usize = 5000;

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum State {
    Ready,
    Waiting,
    Fetching {
        engine: &'static str,
        received: u64,
        total: Option<u64>,
    },
    Converting {
        step: usize,
        steps: usize,
        engine: &'static str,
        fraction: f32,
    },
    Done {
        /// The result's name (a folder's, for several page pictures).
        result: String,
        folder: bool,
    },
    Failed {
        code: &'static str,
        detail: String,
    },
    Stopped,
}

pub struct Job {
    pub id: u64,
    path: PathBuf,
    name: String,
    bytes: u64,
    format: &'static Format,
    pub target: Option<&'static Format>,
    pub options: Options,
    pub state: State,
    result: Option<PathBuf>,
    cancel: Option<watch::Sender<bool>>,
}

/// A step of a route, as the interface draws it.
#[derive(Debug, Clone, Serialize)]
pub struct StepView {
    pub from: &'static str,
    pub to: &'static str,
    pub engine: &'static str,
    pub lossy: bool,
}

/// An engine that will be fetched first.
#[derive(Debug, Clone, Serialize)]
pub struct FetchView {
    pub name: &'static str,
    pub bytes: Option<u64>,
}

/// A format the file can become, with its route.
#[derive(Debug, Clone, Serialize)]
pub struct TargetView {
    pub id: &'static str,
    pub name: &'static str,
    pub family: Family,
    pub ext: &'static str,
    pub lossy: bool,
    pub steps: Vec<StepView>,
    pub fetch: Vec<FetchView>,
}

impl TargetView {
    pub fn of(t: &Target) -> Self {
        TargetView {
            id: t.format.id,
            name: t.format.name,
            family: t.format.family,
            ext: t.format.extensions[0],
            lossy: t.lossy,
            steps: t
                .steps
                .iter()
                .map(|s| StepView {
                    from: s.from,
                    to: s.to,
                    engine: s.engine.name(),
                    lossy: s.lossy,
                })
                .collect(),
            fetch: t
                .fetch
                .iter()
                .map(|f| FetchView {
                    name: f.name,
                    bytes: f.bytes,
                })
                .collect(),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct FormatView {
    pub id: &'static str,
    pub name: &'static str,
    pub family: Family,
    pub ext: &'static str,
}

impl FormatView {
    pub fn of(f: &Format) -> Self {
        FormatView {
            id: f.id,
            name: f.name,
            family: f.family,
            ext: f.extensions[0],
        }
    }
}

/// What the interface sees of a job.
#[derive(Debug, Clone, Serialize)]
pub struct View {
    pub id: u64,
    pub name: String,
    pub bytes: u64,
    pub format: FormatView,
    pub target: Option<TargetView>,
    pub quality: Quality,
    pub max_width: Option<u32>,
    pub fps: Option<u32>,
    pub state: State,
}

/// Everything the window holds.
pub struct Jobs {
    pub core: Arc<Converter>,
    list: Mutex<Vec<Job>>,
    queue: Mutex<VecDeque<u64>>,
    running: Mutex<usize>,
    next: Mutex<u64>,
    /// Told whenever a job changes, with its id; the window emits the view.
    notify: Box<dyn Fn(u64) + Send + Sync>,
    /// Where results go; `None` beside each original.
    pub output: Mutex<Option<PathBuf>>,
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

/// The words a failure is shown with are chosen by `code`; `detail` is the
/// engine's own last line, shown smaller beneath.
fn failed(e: &Error) -> State {
    State::Failed {
        code: e.code(),
        detail: e.to_string(),
    }
}

impl Jobs {
    pub fn new(core: Converter, notify: impl Fn(u64) + Send + Sync + 'static) -> Arc<Self> {
        Arc::new(Jobs {
            core: Arc::new(core),
            list: Mutex::new(Vec::new()),
            queue: Mutex::new(VecDeque::new()),
            running: Mutex::new(0),
            next: Mutex::new(1),
            notify: Box::new(notify),
            output: Mutex::new(None),
        })
    }

    fn view_of(&self, j: &Job) -> View {
        View {
            id: j.id,
            name: j.name.clone(),
            bytes: j.bytes,
            format: FormatView::of(j.format),
            target: j
                .target
                .and_then(|t| self.core.plan(j.format.id, t.id).ok())
                .map(|t| TargetView::of(&t)),
            quality: j.options.quality,
            max_width: j.options.max_width,
            fps: j.options.fps,
            state: j.state.clone(),
        }
    }

    pub fn views(&self) -> Vec<View> {
        lock(&self.list).iter().map(|j| self.view_of(j)).collect()
    }

    pub fn view(&self, id: u64) -> Option<View> {
        lock(&self.list)
            .iter()
            .find(|j| j.id == id)
            .map(|j| self.view_of(j))
    }

    /// Add files and the files inside folders. Returns how many were added and
    /// how many were passed over (not a format the core knows, or already here).
    pub fn add(
        &self,
        paths: &[PathBuf],
        remembered: &dyn Fn(Family) -> Option<String>,
    ) -> (usize, usize) {
        let mut files = Vec::new();
        for p in paths {
            if p.is_dir() {
                walk(p, 0, &mut files);
            } else if p.is_file() {
                files.push(p.clone());
            }
        }
        let (mut added, mut passed) = (0, 0);
        for path in files {
            let known = lock(&self.list).iter().any(|j| j.path == path);
            let Ok(format) = self.core.detect(&path) else {
                passed += 1;
                continue;
            };
            if known {
                passed += 1;
                continue;
            }
            // The target this family was last converted to, if it is reachable.
            let target = remembered(format.family)
                .and_then(|t| self.core.plan(format.id, &t).ok())
                .map(|t| t.format);
            let id = {
                let mut n = lock(&self.next);
                let id = *n;
                *n += 1;
                id
            };
            lock(&self.list).push(Job {
                id,
                name: path
                    .file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .unwrap_or_default(),
                bytes: std::fs::metadata(&path).map_or(0, |m| m.len()),
                path,
                format,
                target,
                options: Options::default(),
                state: State::Ready,
                result: None,
                cancel: None,
            });
            added += 1;
        }
        (added, passed)
    }

    fn with<R>(&self, id: u64, f: impl FnOnce(&mut Job) -> R) -> Option<R> {
        let r = lock(&self.list).iter_mut().find(|j| j.id == id).map(f);
        if r.is_some() {
            (self.notify)(id);
        }
        r
    }

    pub fn family_of(&self, id: u64) -> Option<Family> {
        lock(&self.list)
            .iter()
            .find(|j| j.id == id)
            .map(|j| j.format.family)
    }

    /// Every format this job's file can become.
    pub fn targets(&self, id: u64) -> Vec<TargetView> {
        let from = lock(&self.list)
            .iter()
            .find(|j| j.id == id)
            .map(|j| j.format.id);
        from.map(|f| self.core.targets(f).iter().map(TargetView::of).collect())
            .unwrap_or_default()
    }

    /// Choose a target. Only a job that is not running changes; a finished or
    /// failed one goes back to ready, since its result was for another format.
    pub fn set_target(&self, id: u64, to: &str) -> Result<(), Error> {
        let from = lock(&self.list)
            .iter()
            .find(|j| j.id == id)
            .map(|j| j.format.id)
            .ok_or_else(|| Error::Invalid("no such file".into()))?;
        let format = self.core.plan(from, to)?.format;
        self.with(id, |j| {
            if !j.busy() {
                j.target = Some(format);
                j.state = State::Ready;
                j.result = None;
            }
        });
        Ok(())
    }

    /// The same target for every waiting file of a family that can reach it.
    pub fn set_target_family(&self, family: Family, to: &str) -> usize {
        let ids: Vec<u64> = lock(&self.list)
            .iter()
            .filter(|j| j.format.family == family && !j.busy())
            .map(|j| j.id)
            .collect();
        ids.into_iter()
            .filter(|id| self.set_target(*id, to).is_ok())
            .count()
    }

    pub fn set_options(&self, id: u64, options: Options) {
        self.with(id, |j| {
            if !j.busy() {
                j.options = options;
            }
        });
    }

    /// Queue a job (one that has a target and is not already going).
    pub fn convert(self: &Arc<Self>, id: u64) {
        let queued = self
            .with(id, |j| {
                if j.target.is_some() && !j.busy() {
                    j.state = State::Waiting;
                    j.result = None;
                    true
                } else {
                    false
                }
            })
            .unwrap_or(false);
        if queued {
            lock(&self.queue).push_back(id);
            self.pump();
        }
    }

    pub fn convert_all(self: &Arc<Self>) -> usize {
        let ids: Vec<u64> = lock(&self.list)
            .iter()
            .filter(|j| {
                j.target.is_some()
                    && matches!(
                        j.state,
                        State::Ready | State::Stopped | State::Failed { .. }
                    )
            })
            .map(|j| j.id)
            .collect();
        let n = ids.len();
        for id in ids {
            self.convert(id);
        }
        n
    }

    pub fn cancel(&self, id: u64) {
        lock(&self.queue).retain(|q| *q != id);
        self.with(id, |j| {
            if let Some(c) = j.cancel.take() {
                let _ = c.send(true);
            }
            if matches!(j.state, State::Waiting) {
                j.state = State::Stopped;
            }
        });
    }

    /// Take a job off the list. The file on disk is not touched.
    pub fn remove(&self, id: u64) {
        self.cancel(id);
        lock(&self.list).retain(|j| j.id != id);
    }

    /// Take every finished job off the list.
    pub fn clear_done(&self) {
        lock(&self.list).retain(|j| !matches!(j.state, State::Done { .. }));
    }

    /// The result of a finished job.
    pub fn result(&self, id: u64) -> Option<PathBuf> {
        lock(&self.list)
            .iter()
            .find(|j| j.id == id)
            .and_then(|j| j.result.clone())
            .filter(|p| p.exists())
    }

    /// The original file, for showing it in its folder before anything is made.
    pub fn original(&self, id: u64) -> Option<PathBuf> {
        lock(&self.list)
            .iter()
            .find(|j| j.id == id)
            .map(|j| j.path.clone())
    }

    /// Start waiting jobs while fewer than `AT_ONCE` run.
    fn pump(self: &Arc<Self>) {
        loop {
            {
                let mut running = lock(&self.running);
                if *running >= AT_ONCE {
                    return;
                }
                let Some(id) = lock(&self.queue).pop_front() else {
                    return;
                };
                *running += 1;
                let me = Arc::clone(self);
                tauri::async_runtime::spawn(async move {
                    me.run(id).await;
                    *lock(&me.running) -= 1;
                    me.pump();
                });
            }
        }
    }

    async fn run(self: &Arc<Self>, id: u64) {
        let (tx, rx) = watch::channel(false);
        let Some((input, to, options)) = self
            .with(id, |j| {
                j.cancel = Some(tx);
                j.state = State::Converting {
                    step: 0,
                    steps: 0,
                    engine: "",
                    fraction: 0.0,
                };
                j.target.map(|t| (j.path.clone(), t.id, j.options.clone()))
            })
            .flatten()
        else {
            return;
        };
        let folder = lock(&self.output).clone();
        let last: Mutex<Option<Instant>> = Mutex::new(None);
        let me = Arc::clone(self);
        let progress = move |p: Progress| {
            // Ten updates a second is smooth; engines report far more often.
            let mut at = lock(&last);
            let finished_fetch =
                matches!(p, Progress::Fetching { received, total: Some(t), .. } if received == t);
            if at.is_some_and(|t| t.elapsed() < Duration::from_millis(100)) && !finished_fetch {
                return;
            }
            *at = Some(Instant::now());
            drop(at);
            let state = match p {
                Progress::Fetching {
                    engine,
                    received,
                    total,
                } => State::Fetching {
                    engine: engine.name(),
                    received,
                    total,
                },
                Progress::Converting {
                    step,
                    steps,
                    engine,
                    fraction,
                } => State::Converting {
                    step,
                    steps,
                    engine: engine.name(),
                    fraction,
                },
            };
            me.with(id, |j| {
                if j.cancel.is_some() {
                    j.state = state;
                }
            });
        };
        let outcome = self
            .core
            .convert(&input, to, folder.as_deref(), &options, &progress, rx)
            .await;
        self.with(id, |j| {
            j.cancel = None;
            match outcome {
                Ok(made) => {
                    j.state = State::Done {
                        result: made
                            .file_name()
                            .map(|n| n.to_string_lossy().into_owned())
                            .unwrap_or_default(),
                        folder: made.is_dir(),
                    };
                    j.result = Some(made);
                }
                Err(Error::Cancelled) => j.state = State::Stopped,
                Err(e) => j.state = failed(&e),
            }
        });
    }

    /// Stop everything (the window is closing).
    pub fn shutdown(&self) {
        lock(&self.queue).clear();
        for j in lock(&self.list).iter_mut() {
            if let Some(c) = j.cancel.take() {
                let _ = c.send(true);
            }
        }
    }
}

impl Job {
    fn busy(&self) -> bool {
        matches!(
            self.state,
            State::Waiting | State::Fetching { .. } | State::Converting { .. }
        )
    }
}

fn walk(dir: &Path, depth: usize, out: &mut Vec<PathBuf>) {
    if depth > FOLDER_DEPTH || out.len() >= FOLDER_FILES {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut entries: Vec<_> = entries.flatten().map(|e| e.path()).collect();
    entries.sort();
    for p in entries {
        if out.len() >= FOLDER_FILES {
            return;
        }
        let hidden = p
            .file_name()
            .is_some_and(|n| n.to_string_lossy().starts_with('.'));
        if hidden {
            continue;
        }
        // Symbolic links are not followed: a folder that links to itself would
        // otherwise be read until the limit.
        let Ok(meta) = std::fs::symlink_metadata(&p) else {
            continue;
        };
        if meta.is_dir() {
            walk(&p, depth + 1, out);
        } else if meta.is_file() {
            out.push(p);
        }
    }
}
