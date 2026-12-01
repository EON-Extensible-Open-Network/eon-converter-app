<!--
SPDX-License-Identifier: GPL-3.0-or-later
SPDX-FileCopyrightText: 2026 EON contributors
-->

# Changelog

## v0.0.1 — 1 December 2026

**Windows: the publisher is named.** The executable's version information says
`EON contributors` (it said `eon`), with the licence as its copyright: the metadata
SmartScreen and Defender read, and the metadata SignPath Foundation's signing will enforce.
The release workflow can now sign the Windows file through SignPath Foundation; it stays
off, and the file unsigned, until the application is accepted (eon-docs
`docs/signpath.md`). The release notes say what Windows shows for an unsigned file and how
to check one.

## v0.0.0 — 22 November 2026

The first version (plan madde 48), over `eon-converter-core` v0.0.1.

- **The window:** files and folders added by button, drop or *Open with*; a searchable
  format list grouped by family; the route drawn step by step, lossy steps in amber and
  named; quality, GIF width and frame rate; two conversions at a time; *Convert all*; the
  same target for every file of a kind, remembered for next time.
- **Engines fetched on first use** with a real progress bar (bytes, not a spinner).
- **Command line:** `--formats`, `--convert`, `--selftest`.
- **Checked:** `--selftest` converts JSON, CSV, PNG and text with the core's own
  conversions; `tools/ui-check.mjs` drives the real window (29 checks).

Known: format names (such as "Plain text") come from the core in English in both
languages.
