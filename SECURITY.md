<!--
SPDX-License-Identifier: GPL-3.0-or-later
SPDX-FileCopyrightText: 2026 EON contributors
-->

# Security

Report privately through GitHub's **Security → Report a vulnerability** on this
repository; the organisation-wide policy is
[`.github/SECURITY.md`](https://github.com/EON-Extensible-Open-Network/.github/blob/main/SECURITY.md).

What the conversions get right -- files told by content, archives that cannot write
outside their folder, results that never replace a file, engines fetched and checked
against a pinned SHA-256 -- is in
[`eon-converter-core`'s SECURITY.md](https://github.com/EON-Extensible-Open-Network/eon-converter-core/blob/main/SECURITY.md).

## The window

- **The interface has no network, no plugin and no path.** It reaches the host only
  through the commands in `src-tauri/src/main.rs`, by a file's number. File pickers,
  dropped files, opening results and showing them in their folder are done in Rust. CI
  fails the build on `fetch`/`XMLHttpRequest` in `src/`, on markup built from strings, and
  on any plugin permission granted to the page.
- **File names are text.** They enter the page only through `textContent`.
- **A folder is read** at most 8 levels deep and 5000 files, hidden entries skipped, and
  symbolic links not followed.
- **No telemetry** -- CI checks for it.

## Known

- Builds are not signed (no keys yet; plan madde 30, 34). Check `SHA256SUMS.txt`.
- The Linux build inherits Tauri's GTK 3 stack; `deny.toml` records the notices that
  reach Linux only.
