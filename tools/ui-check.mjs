// SPDX-License-Identifier: GPL-3.0-or-later
// SPDX-FileCopyrightText: 2026 EON contributors
//
// Drives the real EON Converter window through the WebView2 DevTools protocol.
// The program runs with a private data folder; the files it converts are made
// here, in a temporary folder, and only conversions the core does itself run,
// so nothing is fetched. No dependencies (Node 22+), Windows, debug build.
//
//   node tools/ui-check.mjs --app <eon-converter.exe> [--shots <dir>]

import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { deflateSync } from "node:zlib";

const arg = (name) => { const at = process.argv.indexOf(name); return at > 0 ? process.argv[at + 1] : undefined; };
const appExe = arg("--app") && resolve(arg("--app"));
const shots = arg("--shots");
if (!appExe) { console.error("usage: node tools/ui-check.mjs --app <exe> [--shots <dir>]"); process.exit(2); }
if (shots) mkdirSync(shots, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const root = mkdtempSync(join(tmpdir(), "eon-converter-ui-"));
const data = join(root, "data");
const work = join(root, "files");
mkdirSync(data, { recursive: true });
mkdirSync(work, { recursive: true });
const port = 9300 + Math.floor(Math.random() * 500);
let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${name}${ok || !detail ? "" : `: ${detail}`}`);
  if (!ok) failures++;
};

// ---- the files ----------------------------------------------------------------------
function png(w, h) {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, body) => { const len = Buffer.alloc(4); len.writeUInt32BE(body.length); const tb = Buffer.concat([Buffer.from(type), body]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(tb)); return Buffer.concat([len, tb, c]); };
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const o = y * (w * 3 + 1) + 1 + x * 3; raw[o] = x % 256; raw[o + 1] = y % 256; raw[o + 2] = 160; }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
const files = {
  "meyveler.json": JSON.stringify([{ ad: "elma", sayi: 3 }, { ad: "armut", sayi: 5 }]),
  "fotoğraf.png": png(320, 200),
  "notlar.txt": "Toplantı notları\n\nBütçe onaylandı.\n",
  "tablo.csv": "ad,sayi\nelma,3\narmut,5\n",
};
for (const [n, body] of Object.entries(files)) writeFileSync(join(work, n), body);

writeFileSync(join(data, "settings.json"), JSON.stringify({ language: "en", theme: "dark" }));
const env = {
  ...process.env,
  EON_CONVERTER_DATA: data,
  EON_WEBVIEW_ARGS: `--remote-debugging-port=${port}`,
};

let cdp;
async function devtools() {
  for (let i = 0; i < 300; i++) {
    try {
      const pages = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
      const page = pages.find((p) => p.type === "page" && p.webSocketDebuggerUrl);
      if (page) {
        const ws = new WebSocket(page.webSocketDebuggerUrl);
        await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = no; });
        let next = 1; const waiting = new Map();
        ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && waiting.has(m.id)) { waiting.get(m.id)(m); waiting.delete(m.id); } };
        return { send: (method, params = {}) => new Promise((ok) => { const id = next++; waiting.set(id, ok); ws.send(JSON.stringify({ id, method, params })); }), close: () => ws.close() };
      }
    } catch { /* not yet */ }
    await sleep(200);
  }
  throw new Error("the window's DevTools endpoint never appeared");
}
async function js(expression) {
  const r = await cdp.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails));
  return r.result?.result?.value;
}
async function until(expression, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await js(expression).catch(() => false)) return true; await sleep(100); }
  return false;
}
async function key(keyName, code = keyName) {
  const vk = { ArrowDown: 40, ArrowUp: 38, Home: 36, End: 35, Enter: 13, Escape: 27, Delete: 46 }[keyName] ?? keyName.toUpperCase().charCodeAt(0);
  await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: keyName, code, windowsVirtualKeyCode: vk });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: keyName, code, windowsVirtualKeyCode: vk });
}
async function type(text) { await cdp.send("Input.insertText", { text }); }
async function shot(name) {
  if (!shots) return;
  await sleep(350);
  const r = await cdp.send("Page.captureScreenshot", { format: "png" });
  writeFileSync(join(shots, `converter-${name}.png`), Buffer.from(r.result.data, "base64"));
}

const row = (name) => `[...document.querySelectorAll('#list .row')].find(r => r.querySelector('.name').textContent === ${JSON.stringify(name)})`;

/// Open the picker from a row, search, and choose with the keyboard.
async function chooseFor(name, query) {
  await js(`${row(name)}.click()`);
  await js(`document.getElementById('deck-target').click()`);
  if (!(await until(`!document.getElementById('picker').hidden && document.activeElement.id === 'picker-search'`))) return false;
  await type(query);
  await until(`document.querySelectorAll('#picker-list .option').length > 0`);
  await key("Enter");
  return until(`document.getElementById('picker').hidden`);
}

let app;
try {
  console.log("EON Converter interface check");
  app = spawn(appExe, [], { env, stdio: "ignore" });
  cdp = await devtools();
  await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true });

  check("the window opens empty, with a way in that is not dragging", await until(`document.body.dataset.ready === '1' && !document.getElementById('empty').hidden && !document.getElementById('empty-files').hidden && !document.getElementById('empty-folder').hidden`, 25000));
  await shot("01-empty");

  // A second start with files, as "Open with" does: they go to the open window.
  const second = spawn(appExe, Object.keys(files).map((n) => join(work, n)), { env, stdio: "ignore" });
  const exited = await new Promise((r) => { const t = setTimeout(() => r(false), 15000); second.on("exit", () => { clearTimeout(t); r(true); }); });
  check("a second start hands its files to the open window and exits", exited && await until(`document.querySelectorAll('#list .row').length === 4`, 10000));
  check("each file is told by its content", await js(`['JSON','PNG','Plain text','CSV'].every(n => [...document.querySelectorAll('#list .meta span:first-child')].some(s => s.textContent.startsWith(n)))`));
  check("the details open for the first file", await until(`!document.getElementById('deck').hidden && document.getElementById('deck-name').textContent.length > 0`));
  await shot("02-list");

  // JSON to YAML: chosen by search, converted, read back.
  check("the picker finds YAML by name and Enter chooses it", await chooseFor("meyveler.json", "yaml"));
  check("the row shows its target and route", await until(`${row("meyveler.json")}.querySelector('.target-button .ext')?.textContent === 'YAML' && ${row("meyveler.json")}.querySelectorAll('.route .chip').length === 2`));
  check("a lossless route says nothing is lost", await js(`document.getElementById('route-note').textContent.includes('Nothing is lost')`));
  await js(`document.getElementById('act-convert').click()`);
  check("it converts and says so", await until(`${row("meyveler.json")}.querySelector('.state-line').textContent === 'Done'`, 20000));
  check("the YAML is beside the original and holds the data", existsSync(join(work, "meyveler.yaml")) && readFileSync(join(work, "meyveler.yaml"), "utf8").includes("armut"));
  check("Open and Show in folder are offered", await js(`!document.getElementById('act-open').hidden && !document.getElementById('act-show').hidden`));

  // PNG to JPEG: a lossy step, so quality is offered and the loss is named.
  await js(`${row("fotoğraf.png")}.click()`);
  await js(`document.getElementById('deck-target').click()`);
  await until(`!document.getElementById('picker').hidden`);
  check("the picker lists the file's own family first", await js(`document.querySelector('#picker-list .picker-group')?.dataset.family === 'image'`));
  check("a lossy target is marked in the picker", await js(`[...document.querySelectorAll('#picker-list .option')].some(o => o.querySelector('.ext').textContent === 'jpg' && o.querySelector('.lossy'))`));
  await shot("03-picker");
  await type("jpeg");
  await key("Enter");
  check("a lossy route offers quality and names the loss", await until(`!document.getElementById('quality').hidden && document.querySelector('#route-note .lossy') !== null && document.querySelector('#route-big .hop.lossy') !== null`));
  await js(`document.querySelector('input[name="quality"][value="high"]').click()`);
  await sleep(200);
  check("the quality chosen is kept", await js(`(async () => (await window.__TAURI__.core.invoke('jobs')).find(j => j.name === 'fotoğraf.png').quality === 'high')()`));
  await js(`document.getElementById('act-convert').click()`);
  check("the picture converts", await until(`${row("fotoğraf.png")}.querySelector('.state-line').textContent === 'Done'`, 20000) && existsSync(join(work, "fotoğraf.jpg")));

  // Text to PDF: the route names its engines and what will be fetched, before anything runs.
  check("text to PDF can be chosen", await chooseFor("notlar.txt", "pdf"));
  check("the route names Pandoc and Typst", await until(`(t => t.includes('Pandoc') && t.includes('Typst'))(document.getElementById('route-big').textContent)`));
  check("and says what is fetched first, with its size", await js(`document.querySelectorAll('#route-note .fetch').length >= 1 && /MB/.test(document.getElementById('route-note').textContent)`));
  check("the route is described in words for a screen reader", await js(`/Pandoc.*Typst.*PDF/.test(document.getElementById('route-big').getAttribute('aria-label'))`));
  await shot("04-route");

  // The keyboard.
  await js(`${row("meyveler.json")}.focus()`);
  await key("ArrowDown");
  check("arrows move through the list", await until(`document.activeElement?.classList.contains('row') && document.activeElement.querySelector('.name').textContent === 'fotoğraf.png'`));
  await key("End");
  check("End goes to the last file", await until(`document.activeElement.querySelector('.name')?.textContent === 'tablo.csv'`));
  await key("Enter");
  check("Enter opens the picker for it", await until(`!document.getElementById('picker').hidden`));
  await key("Escape");
  check("Escape closes it and gives focus back", await until(`document.getElementById('picker').hidden && document.activeElement.classList.contains('target-button')`));
  await js(`${row("tablo.csv")}.focus()`);
  await key("Delete");
  check("Delete takes a file off the list, not off the disk", await until(`!${row("tablo.csv")}`) && existsSync(join(work, "tablo.csv")));

  await js(`document.getElementById('clear-done').click()`);
  check("Clear finished takes the converted ones away", await until(`document.querySelectorAll('#list .row').length === 1`));

  // Settings: Turkish and the light theme, everywhere.
  await js(`document.getElementById('open-settings').click()`);
  check("settings open and list the programs", await until(`document.getElementById('settings').open && document.querySelectorAll('#engine-list li').length >= 5`));
  await js(`(() => { const s = document.getElementById('set-language'); s.value = 'tr'; s.dispatchEvent(new Event('change')); })()`);
  await js(`(() => { const s = document.getElementById('set-theme'); s.value = 'light'; s.dispatchEvent(new Event('change')); })()`);
  check("Turkish, everywhere", await until(`document.getElementById('files-title').textContent === 'Dosyalar' && document.getElementById('add-files').textContent.includes('Dosya ekle')`));
  check("the light theme", await until(`document.documentElement.dataset.theme === 'light'`));
  await js(`document.getElementById('settings').close()`);
  await shot("05-light-turkish");

  const unnamed = await js(`[...document.querySelectorAll('button, input, select')].filter(e => {
    if (e.closest('[hidden], dialog:not([open])')) return false;
    const label = e.getAttribute('aria-label') || e.textContent.trim() || (e.getAttribute('aria-labelledby') || '').split(' ').map(id => document.getElementById(id)?.textContent.trim()).join('') || (e.id && document.querySelector('label[for="' + e.id + '"]')?.textContent.trim()) || e.closest('label')?.textContent.trim();
    return !label;
  }).map(e => e.outerHTML.slice(0, 90))`);
  check("every visible control has a name", unnamed.length === 0, JSON.stringify(unnamed));
} catch (error) {
  failures++;
  console.error(`  FAIL  ${error.stack || error}`);
} finally {
  cdp?.close();
  try { app?.kill(); } catch { /* gone */ }
  await sleep(1500);
  try { rmSync(root, { recursive: true, force: true }); } catch { /* in use */ }
}
console.log(failures ? `\n${failures} check(s) failed.` : "\nall checks passed");
process.exit(failures ? 1 : 0);
