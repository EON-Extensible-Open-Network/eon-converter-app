<!--
SPDX-License-Identifier: GPL-3.0-or-later
SPDX-FileCopyrightText: 2026 EON contributors
-->

# EON Converter

Every file into every format it can become (plan madde 48). Drop files or folders, pick a
format, and see the way it gets there: which program does each step, which steps lose
something, and what is fetched first. Free, open source, no account, no telemetry.
Nothing leaves your computer.

![The route from text to PDF](docs/screenshots/route.png)

The conversions are [`eon-converter-core`](https://github.com/EON-Extensible-Open-Network/eon-converter-core),
a library pinned here by git rev. This repository is the window over it and a command line.

## The window

- **Add** files or a folder with the buttons, by dropping them, or with *Open with*.
  Each file is told by its content, not its name.
- **Choose a format** from a searchable list: the file's own family first, every format
  the core can reach, lossy ones marked, and the programs a format needs with their size.
- **The route** shows each step top to bottom and fills as it runs. A step that loses
  something is drawn in amber and the loss is said in words.
- Quality for lossy formats; width and frame rate for GIF from video; results beside the
  original or in a folder you choose; *Convert all*; the same format for every file of a
  kind; *Open*, *Show in folder*, *Try again*.
- English and Turkish, dark and light, every action from the keyboard.

## The command line

```
eon-converter --formats FILE                  what FILE is and every format it can become
eon-converter --convert FILE FORMAT [FOLDER]  convert, beside FILE unless FOLDER is given
eon-converter --selftest [REPORT]             strings, interface, and real conversions
```

A release build on Windows has no console of its own: its output shows when redirected
(`> out.txt`, `| more`).

## Checks

```
cargo test
cargo build && target/debug/eon-converter --selftest
node tools/ui-check.mjs --app target/debug/eon-converter.exe --shots shots   # Windows
```

`ui-check` drives the real window over the WebView2 DevTools protocol (29 checks),
converting files only with the core's built-in conversions, so nothing is fetched.
`EON_CONVERTER_DATA` gives a run its own data folder.

Licence: `GPL-3.0-or-later` with the EON Module ABI Exception (`LICENSE-EXCEPTION.md`).
