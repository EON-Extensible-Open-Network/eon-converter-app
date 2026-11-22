// SPDX-License-Identifier: GPL-3.0-or-later
// SPDX-FileCopyrightText: 2026 EON contributors
//
// Additional permission under GNU GPL version 3 section 7:
// see LICENSE-EXCEPTION.md (EON Module ABI Exception 1.0).

//! The few things the window remembers, in `settings.json` in the data folder.

use eon_converter_core::format::Family;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Settings {
    /// `system`, `dark` or `light`.
    pub theme: String,
    /// Empty: the system's language.
    pub language: String,
    /// Where results go. `None`: beside each original.
    pub output: Option<PathBuf>,
    /// The format each family was last converted to, offered first next time.
    pub last: BTreeMap<String, String>,
}

pub fn family_key(f: Family) -> String {
    serde_json::to_value(f)
        .ok()
        .and_then(|v| v.as_str().map(str::to_owned))
        .unwrap_or_default()
}

impl Settings {
    pub fn load(data: &Path) -> Self {
        std::fs::read(data.join("settings.json"))
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default()
    }

    /// Written whole to a new file, then renamed over the old one, so a crash
    /// mid-write leaves the previous settings rather than an empty file.
    pub fn save(&self, data: &Path) {
        let _ = std::fs::create_dir_all(data);
        if let Ok(text) = serde_json::to_vec_pretty(self) {
            let tmp = data.join("settings.json.new");
            if std::fs::write(&tmp, text).is_ok() {
                let _ = std::fs::rename(&tmp, data.join("settings.json"));
            }
        }
    }

    /// The output folder's name, for the window (never the path).
    pub fn output_name(&self) -> Option<String> {
        self.output.as_ref().map(|p| {
            p.file_name()
                .map_or_else(|| p.to_string_lossy(), |n| n.to_string_lossy())
                .into_owned()
        })
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn a_family_is_keyed_by_its_lowercase_name() {
        assert_eq!(family_key(Family::Video), "video");
        assert_eq!(family_key(Family::Spreadsheet), "spreadsheet");
    }

    #[test]
    fn settings_survive_a_round_trip_and_a_broken_file() {
        let dir =
            std::env::temp_dir().join(format!("eon-converter-settings-{}", std::process::id()));
        let mut s = Settings::default();
        s.last.insert("video".into(), "gif".into());
        s.save(&dir);
        assert_eq!(Settings::load(&dir).last["video"], "gif");
        std::fs::write(dir.join("settings.json"), b"{not json").unwrap();
        assert!(Settings::load(&dir).last.is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
