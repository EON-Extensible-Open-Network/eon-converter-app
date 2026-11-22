// SPDX-License-Identifier: GPL-3.0-or-later
// SPDX-FileCopyrightText: 2026 EON contributors
//
// EON Converter's interface. It has no network of its own and never holds a
// path: the host hands it names, formats and numbers, and it asks for
// everything else by a file's number. File names enter the page only through
// textContent.

"use strict";

const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;
const appWindow = window.__TAURI__.window.getCurrentWindow();
const $ = (id) => document.getElementById(id);

const FAMILIES = ["video", "audio", "image", "document", "spreadsheet", "presentation", "ebook", "data", "subtitle", "archive"];
const FAMILY_ICON = {
  video: "film", audio: "music", image: "image", document: "file-text", spreadsheet: "table",
  presentation: "presentation", ebook: "book-open", data: "braces", subtitle: "captions", archive: "archive",
};

let strings = {};
let lang = "en";
let boot = null;
let jobs = new Map();
let order = [];
let selected = null;
let output = null;            // the output folder's name, or null: beside the original
const targetCache = new Map(); // format id -> targets, cleared when an engine arrives
let picker = null;            // { id, family, options, active, anchor }

// ---- text and numbers -----------------------------------------------------------

function t(key, vars = {}) {
  let text = strings[key] ?? key;
  for (const [n, v] of Object.entries(vars)) text = text.replaceAll(`{${n}}`, String(v));
  return text;
}

function num(value, digits) {
  return new Intl.NumberFormat(lang, { maximumFractionDigits: digits }).format(value);
}

function size(bytes) {
  if (bytes == null) return "";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  let v = bytes;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${num(v, i === 0 || v >= 100 ? 0 : 1)} ${units[i]}`;
}

function percent(f) {
  return new Intl.NumberFormat(lang, { style: "percent", maximumFractionDigits: 0 }).format(Math.max(0, Math.min(1, f)));
}

const reason = (e) => (e && (e.code ? t(`error.${e.code}`) : e.message)) || String(e);

function announce(text) {
  $("announcer").textContent = "";
  window.setTimeout(() => { $("announcer").textContent = text; }, 30);
}

function toast(title, body = "") {
  const node = el("div", { class: "toast", role: "status" }, el("strong", { text: title }), body ? el("span", { class: "muted", text: body }) : null);
  $("toasts").append(node);
  window.setTimeout(() => node.remove(), 5200);
}

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined || v === false) continue;
    if (k === "class") node.className = v;
    else if (k === "text") node.textContent = v;
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children) if (c !== null && c !== undefined && c !== false) node.append(c);
  return node;
}

function icon(name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", "icon");
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  use.setAttribute("href", `icons.svg#i-${name}`);
  svg.append(use);
  return svg;
}

function glyph(node, family) {
  node.dataset.family = family;
  node.replaceChildren(icon(FAMILY_ICON[family] || "file"));
}

const familyName = (f) => t(`family.${f}`);

function applyStrings() {
  document.documentElement.lang = lang;
  for (const node of document.querySelectorAll("[data-i18n]")) node.textContent = t(node.dataset.i18n);
  for (const node of document.querySelectorAll("[data-i18n-label]")) node.setAttribute("aria-label", t(node.dataset.i18nLabel));
  for (const node of document.querySelectorAll("[data-i18n-placeholder]")) node.setAttribute("placeholder", t(node.dataset.i18nPlaceholder));
}

function applyTheme(theme) {
  const dark = window.matchMedia("(prefers-color-scheme: dark)").matches;
  const chosen = theme === "light" || theme === "dark" ? theme : dark ? "dark" : "light";
  document.documentElement.dataset.theme = chosen;
}

// ---- states in words ----------------------------------------------------------------

function stateText(job) {
  const s = job.state;
  switch (s.kind) {
    case "ready": return job.target ? { text: t("state.ready"), tone: "" } : { text: "", tone: "" };
    case "waiting": return { text: t("state.waiting"), tone: "busy" };
    case "fetching":
      return {
        text: s.total
          ? t("state.fetching", { engine: s.engine, got: size(s.received), total: size(s.total) })
          : t("state.fetchingStart", { engine: s.engine }),
        tone: "busy",
      };
    case "converting":
      return s.steps > 1
        ? { text: t("state.step", { step: s.step, steps: s.steps, engine: s.engine, percent: percent(s.fraction) }), tone: "busy" }
        : { text: t("state.converting", { percent: percent(s.fraction) }), tone: "busy" };
    case "done": return { text: t("state.done"), tone: "good" };
    case "failed": return { text: t(`error.${s.code}`), tone: "bad" };
    case "stopped": return { text: t("state.stopped"), tone: "" };
    default: return { text: "", tone: "" };
  }
}

const busy = (job) => ["waiting", "fetching", "converting"].includes(job.state.kind);

/// How far each link of the route is filled, 0 to 1.
function fills(job) {
  const steps = job.target ? job.target.steps.length : 0;
  const s = job.state;
  if (s.kind === "done") return new Array(steps).fill(1);
  if (s.kind === "converting" && steps) {
    return Array.from({ length: steps }, (_, k) => Math.max(0, Math.min(1, s.fraction * steps - k)));
  }
  return new Array(steps).fill(0);
}

// ---- the route -------------------------------------------------------------------------

/// The core's own conversions are named as built in, not as the program.
const engineName = (name) => (name === "EON Converter" ? t("engine.builtin") : name);

function chip(ext, family) {
  return el("span", { class: "chip", "data-family": family, text: ext });
}

/// The strand in the details: formats from top to bottom, each step's engine on
/// the line between them, with what it fetches and whether it loses anything.
function strand(job, target) {
  const node = el("ol", { class: "strand", role: "img" });
  if (!target) return node;
  const fill = fills(job);
  const words = [job.format.ext.toUpperCase()];
  node.append(el("li", { class: "stop", "data-family": job.format.family }, chip(job.format.ext, job.format.family), el("span", { class: "what", text: job.format.name })));
  target.steps.forEach((step, i) => {
    const fetch = target.fetch.find((f) => f.name === step.engine);
    const hop = el(
      "li",
      { class: `hop${step.lossy ? " lossy" : ""}` },
      el("span", { class: "engine", text: engineName(step.engine) }),
      fetch ? el("span", { class: "fetch" }, icon("cloud-download"), t("route.fetchShort", { size: size(fetch.bytes) })) : null,
      step.lossy ? el("span", { class: "loss" }, icon("triangle-alert"), t("route.lossyWord")) : null,
    );
    hop.style.setProperty("--fill", String(fill[i] ?? 0));
    node.append(hop);
    const last = i === target.steps.length - 1;
    const family = last ? target.family : job.format.family;
    node.append(el("li", { class: `stop${last ? " last" : ""}`, "data-family": family }, chip(last ? target.ext : step.to, family), last ? el("span", { class: "what", text: target.name }) : null));
    words.push(`${engineName(step.engine)}${step.lossy ? ` (${t("route.lossyWord")})` : ""}`, (last ? target.ext : step.to).toUpperCase());
  });
  node.setAttribute("aria-label", t("route.label", { route: words.join(" → ") }));
  return node;
}

/// The compact strand in a row: formats and links only.
function route(job, target, big = false) {
  if (big) return strand(job, target);
  const node = el("div", { class: "route mini", role: "img" });
  if (!target) return node;
  const fill = fills(job);
  const words = [job.format.ext.toUpperCase()];
  node.append(chip(job.format.ext, job.format.family));
  target.steps.forEach((step, i) => {
    const link = el("span", { class: `link${step.lossy ? " lossy" : ""}` });
    link.style.setProperty("--fill", String(fill[i] ?? 0));
    node.append(link);
    const last = i === target.steps.length - 1;
    const ext = last ? target.ext : step.to;
    node.append(chip(ext, last ? target.family : job.format.family));
    words.push(`${engineName(step.engine)}${step.lossy ? ` (${t("route.lossyWord")})` : ""}`, ext.toUpperCase());
  });
  node.setAttribute("aria-label", t("route.label", { route: words.join(" → ") }));
  return node;
}

function routeNote(target) {
  const note = $("route-note");
  note.replaceChildren();
  if (!target) return;
  const lossy = target.steps.filter((s) => s.lossy);
  if (lossy.length) {
    note.append(el("span", { class: "lossy" }, icon("triangle-alert"), el("span", { text: t(`lossy.${target.family}`) })));
  } else {
    note.append(el("span", { text: t("route.whole") }));
  }
  if (target.fetch.length) {
    const names = new Intl.ListFormat(lang, { type: "conjunction" }).format(target.fetch.map((f) => engineName(f.name)));
    const total = target.fetch.reduce((n, f) => n + (f.bytes || 0), 0);
    note.append(el("span", { class: "fetch" }, icon("cloud-download"), el("span", { text: t(target.fetch.length > 1 ? "route.fetchMany" : "route.fetch", { engine: names, size: size(total) }) })));
  }
}

// ---- the list ---------------------------------------------------------------------------

function targetButton(job, big = false) {
  const b = el("button", {
    type: "button",
    class: `target-button${big ? " big" : ""}`,
    "aria-haspopup": "dialog",
    "aria-disabled": busy(job) ? "true" : null,
  });
  if (job.target) {
    b.append(el("span", { class: "ext", "data-family": job.target.family, text: job.target.ext.toUpperCase() }));
    if (big && job.target.name.toLowerCase() !== job.target.ext.toLowerCase()) b.append(el("span", { class: "label", text: job.target.name }));
  } else {
    b.append(el("span", { class: "placeholder", text: t("target.choose") }));
  }
  b.append(icon("chevron-down"));
  b.setAttribute("aria-label", job.target ? t("target.current", { format: job.target.name }) : t("target.choose"));
  b.addEventListener("click", (e) => {
    e.stopPropagation();
    if (!busy(job)) openPicker(job.id, b, false);
  });
  return b;
}

function rowFor(job) {
  const g = el("div", { class: "glyph", "aria-hidden": "true" });
  glyph(g, job.format.family);
  const st = stateText(job);
  const act = el("div", { class: "act" });
  if (busy(job)) {
    act.append(el("button", { type: "button", class: "ghost", "aria-label": t("act.stop"), title: t("act.stop"), onclick: (e) => { e.stopPropagation(); invoke("cancel", { id: job.id }); } }, icon("square")));
  } else if (job.state.kind === "done") {
    act.append(el("button", { type: "button", class: "ghost", "aria-label": t("act.show"), title: t("act.show"), onclick: (e) => { e.stopPropagation(); showResult(job.id); } }, icon("folder-open")));
  } else if (job.target) {
    act.append(el("button", { type: "button", class: "ghost", "aria-label": t("act.convert"), title: t("act.convert"), onclick: (e) => { e.stopPropagation(); invoke("convert", { id: job.id }); } }, icon("arrow-right-left")));
  }
  const li = el(
    "li",
    {
      class: "row",
      role: "option",
      tabindex: selected === job.id ? "0" : "-1",
      "aria-selected": selected === job.id ? "true" : "false",
      "data-id": String(job.id),
    },
    g,
    el(
      "div",
      { class: "main" },
      el("div", { class: "name", text: job.name }),
      el("div", { class: "meta" }, el("span", { text: `${job.format.name}` }), el("span", { text: size(job.bytes) })),
      route(job, job.target, false),
    ),
    targetButton(job),
    el("div", { class: "end" }, el("div", { class: `state-line ${st.tone}`, text: st.text }), act),
  );
  li.addEventListener("click", () => select(job.id));
  li.addEventListener("focus", () => { if (selected !== job.id) select(job.id, false); });
  return li;
}

function renderList() {
  const list = $("list");
  const has = order.length > 0;
  $("empty").hidden = has;
  list.hidden = !has;
  $("files-head").hidden = !has;
  $("files-count").textContent = has ? num(order.length, 0) : "";
  const ready = order.map((id) => jobs.get(id)).filter((j) => j && j.target && ["ready", "stopped", "failed"].includes(j.state.kind));
  $("convert-all").disabled = ready.length === 0;
  $("clear-done").hidden = !order.some((id) => jobs.get(id)?.state.kind === "done");
  const focused = document.activeElement && document.activeElement.closest && document.activeElement.closest(".row");
  const focusId = focused ? Number(focused.dataset.id) : null;
  list.replaceChildren(...order.map((id) => rowFor(jobs.get(id))));
  if (focusId != null) list.querySelector(`[data-id="${focusId}"]`)?.focus();
}

function updateRow(job) {
  const old = $("list").querySelector(`[data-id="${job.id}"]`);
  if (!old) return renderList();
  const hadFocus = old.contains(document.activeElement) && document.activeElement === old;
  const fresh = rowFor(job);
  if (old.dataset.state !== "done" && job.state.kind === "done") fresh.classList.add("settle");
  fresh.dataset.state = job.state.kind;
  old.replaceWith(fresh);
  if (hadFocus) fresh.focus();
  const ready = order.map((id) => jobs.get(id)).filter((j) => j && j.target && ["ready", "stopped", "failed"].includes(j.state.kind));
  $("convert-all").disabled = ready.length === 0;
  $("clear-done").hidden = !order.some((id) => jobs.get(id)?.state.kind === "done");
}

function setJobs(list) {
  jobs = new Map(list.map((j) => [j.id, j]));
  order = list.map((j) => j.id);
  if (selected != null && !jobs.has(selected)) selected = null;
  if (selected == null && order.length) selected = order[0];
  renderList();
  renderDeck();
}

function select(id, focus = true) {
  selected = id;
  for (const row of $("list").querySelectorAll(".row")) {
    const on = Number(row.dataset.id) === id;
    row.setAttribute("aria-selected", on ? "true" : "false");
    row.tabIndex = on ? 0 : -1;
    if (on && focus) row.focus();
  }
  renderDeck();
}

// ---- the deck ---------------------------------------------------------------------------

function renderDeck() {
  const job = selected != null ? jobs.get(selected) : null;
  $("deck").hidden = !job;
  $("layout").classList.toggle("with-deck", !!job);
  if (!job) return;
  glyph($("deck-glyph"), job.format.family);
  $("deck-name").textContent = job.name;
  $("deck-format").textContent = `${job.format.name} · ${size(job.bytes)} · ${t("deck.byContent")}`;

  const tb = $("deck-target");
  const fresh = targetButton(job, true);
  fresh.id = "deck-target";
  fresh.setAttribute("aria-labelledby", "deck-target-label deck-target");
  fresh.removeAttribute("aria-label");
  tb.replaceWith(fresh);

  $("route-figure").hidden = !job.target;
  $("route-big").replaceWith(Object.assign(route(job, job.target, true), { id: "route-big" }));
  routeNote(job.target);

  const st = stateText(job);
  const state = $("deck-state");
  state.replaceChildren();
  if (job.state.kind === "failed") {
    state.append(el("div", { class: "problem" }, el("strong", { text: st.text }), job.state.detail ? el("span", { class: "detail", text: job.state.detail }) : null));
  } else if (job.state.kind === "done") {
    state.append(el("span", { class: "good", text: t("deck.made", { name: job.state.result }) }));
  } else if (busy(job)) {
    state.append(el("span", { class: "busy", text: st.text }));
  }

  const editable = !busy(job) && job.target;
  $("quality").hidden = !(editable && job.target.lossy);
  for (const r of document.querySelectorAll('input[name="quality"]')) r.checked = r.value === job.quality;
  const motion = editable && ["gif", "webp", "apng"].includes(job.target.id) && job.format.family === "video";
  $("motion-options").hidden = !motion;
  $("opt-width").value = job.max_width ? String(job.max_width) : "";
  $("opt-fps").value = job.fps ? String(job.fps) : "";

  $("output-name").textContent = output || t("output.besideOriginal");
  $("output-beside").hidden = !output;

  const k = job.state.kind;
  $("act-convert").hidden = !(job.target && (k === "ready"));
  $("act-stop").hidden = !busy(job);
  $("act-retry").hidden = !(job.target && (k === "failed" || k === "stopped"));
  $("act-open").hidden = k !== "done";
  $("act-show").hidden = false;
  $("act-show").querySelector("span").textContent = k === "done" ? t("act.show") : t("act.showOriginal");
  $("act-remove").hidden = busy(job);

  const others = order.map((id) => jobs.get(id)).filter((j) => j && j.id !== job.id && j.format.family === job.format.family && !busy(j));
  const family = $("act-family");
  family.hidden = !(job.target && others.length);
  if (!family.hidden) family.textContent = t("deck.familyAll", { n: others.length + 1, family: familyName(job.format.family).toLowerCase(), format: job.target.ext.toUpperCase() });
}

function currentOptions() {
  const q = document.querySelector('input[name="quality"]:checked');
  const w = $("opt-width").value;
  const f = $("opt-fps").value;
  return { quality: q ? q.value : "balanced", max_width: w ? Number(w) : null, fps: f ? Number(f) : null };
}

async function saveOptions() {
  if (selected == null) return;
  await invoke("set_options", { id: selected, options: currentOptions() });
}

async function showResult(id) {
  try { await invoke("show_result", { id }); } catch (e) { toast(reason(e)); }
}

// ---- the picker --------------------------------------------------------------------------

async function targetsFor(job) {
  if (!targetCache.has(job.format.id)) targetCache.set(job.format.id, await invoke("targets", { id: job.id }));
  return targetCache.get(job.format.id);
}

async function openPicker(id, anchor, forFamily) {
  const job = jobs.get(id);
  if (!job) return;
  const options = await targetsFor(job);
  picker = { id, family: forFamily, options, active: 0, anchor, shown: [] };
  const p = $("picker");
  p.hidden = false;
  const r = anchor.getBoundingClientRect();
  const width = 380;
  const left = Math.min(Math.max(8, r.right - width), window.innerWidth - width - 8);
  const below = window.innerHeight - r.bottom;
  p.style.left = `${left}px`;
  if (below > 320) { p.style.top = `${r.bottom + 6}px`; p.style.bottom = ""; }
  else { p.style.top = ""; p.style.bottom = `${window.innerHeight - r.top + 6}px`; }
  $("picker-search").value = "";
  drawPicker();
  $("picker-search").focus();
}

function closePicker(restore = true) {
  if (!picker) return;
  const anchor = picker.anchor;
  picker = null;
  $("picker").hidden = true;
  if (restore && anchor && anchor.isConnected) anchor.focus();
  else if (restore) $("deck-target")?.focus();
}

function matches(o, q) {
  if (!q) return true;
  const s = q.toLowerCase().replace(/^\./, "");
  return o.id.includes(s) || o.ext.includes(s) || o.name.toLowerCase().includes(s) || familyName(o.family).toLowerCase().includes(s);
}

function drawPicker() {
  if (!picker) return;
  const job = jobs.get(picker.id);
  const q = $("picker-search").value.trim();
  const shown = picker.options.filter((o) => matches(o, q));
  // The file's own family first, then the table's order.
  const fams = [job.format.family, ...FAMILIES.filter((f) => f !== job.format.family)];
  const sorted = fams.flatMap((f) => shown.filter((o) => o.family === f));
  picker.shown = sorted;
  picker.active = Math.min(picker.active, Math.max(0, sorted.length - 1));
  const list = $("picker-list");
  list.replaceChildren();
  let group = null;
  sorted.forEach((o, i) => {
    if (o.family !== group) {
      group = o.family;
      list.append(el("div", { class: "picker-group", role: "presentation", "data-family": o.family }, el("span", { class: "swatch" }), familyName(o.family)));
    }
    const tags = el("span", { class: "tags" });
    if (o.lossy) tags.append(el("span", { class: "lossy" }, icon("triangle-alert"), t("picker.lossy")));
    for (const f of o.fetch) tags.append(el("span", { text: t("picker.needs", { engine: f.name, size: size(f.bytes) }) }));
    const current = job.target && job.target.id === o.id;
    list.append(el("div", {
      class: `option${current ? " current" : ""}`,
      role: "option",
      id: `opt-${i}`,
      "data-family": o.family,
      "aria-selected": i === picker.active ? "true" : "false",
      onclick: () => choose(i),
      onmousemove: () => { if (picker.active !== i) { picker.active = i; markActive(); } },
    }, el("span", { class: "ext", text: o.ext }), el("span", { class: "oname", text: o.name }), tags));
  });
  $("picker-empty").hidden = sorted.length > 0;
  markActive();
}

function markActive() {
  const opts = $("picker-list").querySelectorAll(".option");
  opts.forEach((o, i) => o.setAttribute("aria-selected", i === picker.active ? "true" : "false"));
  const active = opts[picker.active];
  if (active) {
    $("picker-search").setAttribute("aria-activedescendant", active.id);
    active.scrollIntoView({ block: "nearest" });
  } else {
    $("picker-search").removeAttribute("aria-activedescendant");
  }
}

async function choose(i) {
  if (!picker) return;
  const o = picker.shown[i];
  if (!o) return;
  const { id, family } = picker;
  closePicker();
  try {
    if (family) {
      const n = await invoke("set_target_family", { id, format: o.id });
      announce(t("picker.familyDone", { n, format: o.ext.toUpperCase() }));
    } else {
      await invoke("set_target", { id, format: o.id });
      announce(t("picker.chosen", { format: o.name }));
    }
  } catch (e) {
    toast(reason(e));
  }
}

// ---- adding files --------------------------------------------------------------------------

function reportAdded(outcome) {
  if (!outcome) return;
  if (outcome.added === 0 && outcome.passed === 0) return;
  if (outcome.passed > 0) {
    toast(t("added.some", { n: outcome.added }), t("added.passed", { n: outcome.passed }));
  } else {
    announce(t("added.some", { n: outcome.added }));
  }
}

async function addFiles() { reportAdded(await invoke("add_files")); }
async function addFolder() { reportAdded(await invoke("add_folder")); }

// ---- settings ---------------------------------------------------------------------------------

async function openSettings() {
  $("set-theme").value = boot.theme || "system";
  $("set-language").value = boot.language || "";
  const engines = await invoke("engines");
  const list = $("engine-list");
  list.replaceChildren(...engines.filter((e) => e.engine !== "core").map((e) => el(
    "li",
    { class: e.ready ? "ready" : "" },
    el("span", { class: "dot", "aria-hidden": "true" }),
    el("span", { text: e.name }),
    el("span", { class: "note", text: e.ready ? t("engine.ready") : e.fetchable ? t("engine.fetched", { size: size(e.bytes) }) : t("engine.install") }),
  )));
  $("about").textContent = t("settings.about", { version: boot.version });
  $("settings").showModal();
}

async function saveSettings() {
  boot.theme = $("set-theme").value;
  boot.language = $("set-language").value;
  await invoke("save_settings", { theme: boot.theme, language: boot.language });
  applyTheme(boot.theme);
  await loadStrings();
  renderList();
  renderDeck();
}

async function loadStrings() {
  lang = (boot.language || navigator.language || "en").startsWith("tr") ? "tr" : "en";
  strings = await invoke("strings", { language: lang });
  applyStrings();
}

// ---- keyboard ---------------------------------------------------------------------------------

function onListKey(e) {
  if (!order.length) return;
  const i = Math.max(0, order.indexOf(selected));
  const job = jobs.get(selected);
  if (e.key === "ArrowDown") { e.preventDefault(); select(order[Math.min(order.length - 1, i + 1)]); }
  else if (e.key === "ArrowUp") { e.preventDefault(); select(order[Math.max(0, i - 1)]); }
  else if (e.key === "Home") { e.preventDefault(); select(order[0]); }
  else if (e.key === "End") { e.preventDefault(); select(order[order.length - 1]); }
  else if (e.key === "Enter" && job && !busy(job)) {
    e.preventDefault();
    const b = $("list").querySelector(`[data-id="${job.id}"] .target-button`);
    if (b) openPicker(job.id, b, false);
  } else if (e.key === "Delete" && job && !busy(job)) {
    e.preventDefault();
    invoke("remove", { id: job.id });
  }
}

function onPickerKey(e) {
  if (!picker) return;
  const n = picker.shown.length;
  if (e.key === "Escape") { e.preventDefault(); closePicker(); }
  else if (e.key === "ArrowDown") { e.preventDefault(); if (n) { picker.active = (picker.active + 1) % n; markActive(); } }
  else if (e.key === "ArrowUp") { e.preventDefault(); if (n) { picker.active = (picker.active - 1 + n) % n; markActive(); } }
  else if (e.key === "Enter") { e.preventDefault(); choose(picker.active); }
  else if (e.key === "Tab") { closePicker(false); }
}

// ---- wiring -----------------------------------------------------------------------------------

function wire() {
  $("win-min").addEventListener("click", () => appWindow.minimize());
  $("win-max").addEventListener("click", () => appWindow.toggleMaximize());
  $("win-close").addEventListener("click", () => appWindow.close());
  $("add-files").addEventListener("click", addFiles);
  $("add-folder").addEventListener("click", addFolder);
  $("empty-files").addEventListener("click", addFiles);
  $("empty-folder").addEventListener("click", addFolder);
  $("open-settings").addEventListener("click", openSettings);
  $("set-theme").addEventListener("change", saveSettings);
  $("set-language").addEventListener("change", saveSettings);
  $("convert-all").addEventListener("click", async () => {
    const n = await invoke("convert_all");
    announce(t("files.started", { n }));
  });
  $("clear-done").addEventListener("click", () => invoke("clear_done"));
  $("deck-close").addEventListener("click", () => { selected = null; renderDeck(); select(null, false); });
  $("act-convert").addEventListener("click", () => invoke("convert", { id: selected }));
  $("act-retry").addEventListener("click", () => invoke("convert", { id: selected }));
  $("act-stop").addEventListener("click", () => invoke("cancel", { id: selected }));
  $("act-open").addEventListener("click", async () => {
    try { await invoke("open_result", { id: selected }); } catch (e) { toast(reason(e)); }
  });
  $("act-show").addEventListener("click", () => showResult(selected));
  $("act-remove").addEventListener("click", () => {
    const i = order.indexOf(selected);
    const next = order[i + 1] ?? order[i - 1] ?? null;
    invoke("remove", { id: selected });
    selected = next;
  });
  $("act-family").addEventListener("click", (e) => openPicker(selected, e.currentTarget, true));
  for (const r of document.querySelectorAll('input[name="quality"]')) r.addEventListener("change", saveOptions);
  $("opt-width").addEventListener("change", saveOptions);
  $("opt-fps").addEventListener("change", saveOptions);
  $("output-change").addEventListener("click", async () => {
    const name = await invoke("pick_output");
    if (name) { output = name; renderDeck(); }
  });
  $("output-beside").addEventListener("click", async () => {
    await invoke("output_beside");
    output = null;
    renderDeck();
  });
  $("list").addEventListener("keydown", onListKey);
  $("picker-search").addEventListener("input", () => { picker.active = 0; drawPicker(); });
  $("picker-search").addEventListener("keydown", onPickerKey);
  document.addEventListener("mousedown", (e) => {
    if (picker && !$("picker").contains(e.target) && !e.target.closest(".target-button, #act-family")) closePicker(false);
  });
  window.addEventListener("resize", () => closePicker(false));
  window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => applyTheme(boot.theme));
  // The webview would open a dropped file itself; the host takes drops instead.
  window.addEventListener("dragover", (e) => e.preventDefault());
  window.addEventListener("drop", (e) => e.preventDefault());
}

async function start() {
  boot = await invoke("boot");
  output = boot.output;
  applyTheme(boot.theme);
  await loadStrings();
  wire();
  setJobs(boot.jobs);
  await listen("jobs", (e) => setJobs(e.payload));
  await listen("job", (e) => {
    const job = e.payload;
    const before = jobs.get(job.id);
    jobs.set(job.id, job);
    if (!order.includes(job.id)) order.push(job.id);
    if (before && before.state.kind !== "done" && job.state.kind === "done") {
      // An engine may have arrived: what is reachable and what must be fetched change.
      targetCache.clear();
      announce(t("announce.done", { name: job.name }));
    }
    if (before && before.state.kind !== "failed" && job.state.kind === "failed") {
      announce(t("announce.failed", { name: job.name }));
    }
    updateRow(job);
    if (job.id === selected) renderDeck();
  });
  await listen("drag", (e) => { $("veil").hidden = !e.payload; });
  await listen("added", (e) => reportAdded(e.payload));
  document.body.dataset.ready = "1";
}

start();
