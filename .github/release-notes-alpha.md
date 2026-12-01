**EON Converter** — every file into every format it can become. Drop files or folders, pick a format, see the way it gets there: which programs do each step, which steps lose something, and what is fetched first. Free, open source, no account, no telemetry. Nothing leaves your computer.

Early alpha: for trying out.

**Install:** download the file for your system and run it; nothing else is needed. The programs some formats need (FFmpeg, Pandoc, Typst, PDFium, ImageMagick) are fetched the first time a format needs them, from each project's own release, and checked against a pinned SHA-256 before they run. LibreOffice and Calibre are used when you have them installed.

**Not signed yet:** Windows code signing is being arranged through SignPath Foundation. Until then Windows may warn: SmartScreen's "Windows protected your PC" (*More info* → *Run anyway*), or Defender flagging the file by a machine-learning guess such as `Wacatac!ml`. Check the file against `SHA256SUMS.txt` first. Smart App Control, if it is on, refuses unsigned downloads outright.
