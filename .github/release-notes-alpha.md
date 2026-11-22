**EON Converter** — every file into every format it can become. Drop files or folders, pick a format, see the way it gets there: which programs do each step, which steps lose something, and what is fetched first. Free, open source, no account, no telemetry. Nothing leaves your computer.

Early alpha: for trying out.

**Install:** download the file for your system and run it; nothing else is needed. The programs some formats need (FFmpeg, Pandoc, Typst, PDFium, ImageMagick) are fetched the first time a format needs them, from each project's own release, and checked against a pinned SHA-256 before they run. LibreOffice and Calibre are used when you have them installed.

**Not signed** — EON has no signing keys yet (plan, madde 30 and 34). Check the files against `SHA256SUMS.txt`. On Windows, Smart App Control (if on) refuses unsigned downloads.
