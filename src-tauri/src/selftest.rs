// SPDX-License-Identifier: GPL-3.0-or-later
// SPDX-FileCopyrightText: 2026 EON contributors
//
// Additional permission under GNU GPL version 3 section 7:
// see LICENSE-EXCEPTION.md (EON Module ABI Exception 1.0).

//! `--selftest`: what a machine can check about the binary it is given --
//! including real conversions the core does itself, so no engine is fetched and
//! no network is needed. CI runs it on the binary it is about to publish.

use crate::checks;
use eon_converter_core::{format, Converter, Options};
use std::fmt::Write as _;
use std::path::Path;

/// A 2×2 PNG, red, green, blue and white.
const PNG: &[u8] = &[
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00, 0x02, 0x08, 0x02, 0x00, 0x00, 0x00, 0xfd, 0xd4, 0x9a,
    0x73, 0x00, 0x00, 0x00, 0x12, 0x49, 0x44, 0x41, 0x54, 0x78, 0xda, 0x63, 0xf8, 0xcf, 0xc0, 0xc0,
    0x00, 0xc2, 0x0c, 0xff, 0x81, 0x00, 0x00, 0x1f, 0xee, 0x05, 0xfb, 0xf1, 0xab, 0xba, 0x77, 0x00,
    0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
];

/// Convert real files with the core's own conversions and check each result
/// by what it holds.
fn conversions() -> Vec<String> {
    let dir = std::env::temp_dir().join(format!("eon-converter-selftest-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    if std::fs::create_dir_all(&dir).is_err() {
        return vec!["could not make a folder to test in".into()];
    }
    let mut problems = Vec::new();
    let Ok(rt) = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
    else {
        return vec!["no runtime".into()];
    };
    let core = match Converter::new(&dir.join("data")) {
        Ok(c) => c,
        Err(e) => return vec![e.to_string()],
    };
    let cases: [(&str, &[u8], &str, &str); 4] = [
        (
            "veri.json",
            br#"[{"ad":"elma","sayi":3},{"ad":"armut","sayi":5}]"#,
            "yaml",
            "armut",
        ),
        ("tablo.csv", b"ad,sayi\nelma,3\narmut,5\n", "xlsx", ""),
        ("resim.png", PNG, "jpg", ""),
        ("not.txt", b"Merhaba\n\n# not a heading\n", "md", "Merhaba"),
    ];
    for (name, body, to, needle) in cases {
        let input = dir.join(name);
        if std::fs::write(&input, body).is_err() {
            problems.push(format!("could not write {name}"));
            continue;
        }
        let (_tx, rx) = tokio::sync::watch::channel(false);
        let made = rt.block_on(core.convert(&input, to, None, &Options::default(), &|_| {}, rx));
        match made {
            Err(e) => problems.push(format!("{name} -> {to}: {e}")),
            Ok(out) => {
                let got = format::detect_file(&out).ok().flatten();
                let want = format::by_id(to);
                if !matches!((got, want), (Some(g), Some(w)) if format::agrees(g, w)) {
                    problems.push(format!("{name} -> {to}: made {:?}", got.map(|g| g.id)));
                }
                if !needle.is_empty() {
                    let text = std::fs::read_to_string(&out).unwrap_or_default();
                    if !text.contains(needle) {
                        problems.push(format!("{name} -> {to}: {needle:?} is missing"));
                    }
                }
            }
        }
    }
    let _ = std::fs::remove_dir_all(&dir);
    problems
}

/// The routes the owner named (plan madde 48) exist, without fetching anything.
fn routes() -> Vec<String> {
    let dir = std::env::temp_dir().join(format!("eon-converter-routes-{}", std::process::id()));
    let core = match Converter::new(Path::new(&dir)) {
        Ok(c) => c,
        Err(e) => return vec![e.to_string()],
    };
    let mut problems = Vec::new();
    for (from, to) in [
        ("txt", "pdf"),
        ("pdf", "md"),
        ("mp4", "gif"),
        ("gif", "mp4"),
    ] {
        if core.plan(from, to).is_err() {
            problems.push(format!("no route from {from} to {to}"));
        }
    }
    if format::FORMATS.len() < 90 {
        problems.push(format!("only {} formats", format::FORMATS.len()));
    }
    let _ = std::fs::remove_dir_all(&dir);
    problems
}

pub fn run(index: &str, script: &str, commands: &[&str]) -> String {
    let mut report = format!("EON Converter {} self-test\n", env!("CARGO_PKG_VERSION"));
    let mut failed = false;
    let mut section = |name: &str, problems: Vec<String>| {
        if problems.is_empty() {
            let _ = writeln!(report, "  ok    {name}");
        } else {
            failed = true;
            for p in problems {
                let _ = writeln!(report, "  FAIL  {name}: {p}");
            }
        }
    };
    section(
        "strings (en, tr)",
        checks::catalogue_problems(crate::EN, crate::TR),
    );
    section("interface", checks::ui_problems(index, script));
    section("commands", checks::unknown_commands(script, commands));
    let conf: serde_json::Value =
        serde_json::from_str(include_str!("../tauri.conf.json")).unwrap_or_default();
    let wanted = env!("CARGO_PKG_VERSION")
        .split('-')
        .next()
        .unwrap_or_default();
    section(
        "version",
        if conf["version"] == wanted {
            Vec::new()
        } else {
            vec![format!(
                "tauri.conf.json says {}, the build is {}",
                conf["version"],
                env!("CARGO_PKG_VERSION")
            )]
        },
    );
    section("routes (the owner's examples)", routes());
    section(
        "real conversions (JSON, CSV, PNG, text; no engine fetched)",
        conversions(),
    );
    report.push_str(if failed { "FAILED\n" } else { "ok\n" });
    report
}
