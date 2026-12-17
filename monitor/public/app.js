// Models monitor: draws /api/live (GPU, llama-swap, processes) every 2 s and /api/files (model files).
// The page: the GPU bay on top (what holds it, the VRAM gauge, the queue, the vitals), then three
// views in tabs (Models, Files, Processes) with the requests beside them, and a drawer for the
// details of a model, a file or a request. A part is redrawn only when its data changed, so the
// drawer, logs and focus stay put.

const $ = (id) => document.getElementById(id);
const state = {
  live: null, files: null, access: { full: false, act: false },
  paused: false, tab: "models", modelKind: "all", modelCensor: "all", fileKind: "all", search: "",
  drawer: null, // { type: "model" | "file" | "request", id }
  logs: {}, drawn: {}, reqs: {},
  hist: { busy: [], temp: [], power: [], ram: [], gtt: [] }, // the last 5 minutes, for the sparklines
};

// Above ~15.4 GB of VRAM used, Hyprland crashes (text models keep 4 GiB free with --fit-target)
const DANGER = 15.4e9;
const HIST = 150; // samples, one every 2 s

// ---------- Formatting ----------

const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
function bytes(n, digits = 1) {
  if (n == null) return "?";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i >= 3 ? digits : 0)} ${units[i]}`;
}
const gib = (n) => (n / 2 ** 30).toFixed(1);
function count(n) {
  if (n == null) return "?";
  if (n >= 1e9) return `${(n / 1e9).toFixed(n >= 1e10 ? 0 : 1)} B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(0)} M`;
  return String(n);
}
function duration(s) {
  if (s == null) return "?";
  s = Math.max(0, Math.round(s));
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.round(s / 60)} min`;
  const h = Math.floor(s / 3600);
  return `${h} h ${Math.round((s % 3600) / 60)} min`;
}
const ago = (t) => (t ? `${duration(Date.now() / 1000 - t)} ago` : "never");
const home = (p) => (state.live?.home && p ? String(p).replace(state.live.home, "~") : p);
const tag = (text, tone = "") => `<span class="tag"${tone ? ` data-tone="${tone}"` : ""}>${esc(text)}</span>`;
function facts(pairs) {
  const items = pairs.filter(([, v]) => v != null && v !== "" && v !== false);
  return `<dl class="facts">${items.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${v}</dd></div>`).join("")}</dl>`;
}
const kindTone = (kind) => (kind === "image" ? "sky" : "violet");

// What a request is, from its path
function action(path) {
  if (!path) return "request";
  if (path.includes("chat/completions") || path.endsWith("/messages") || path.includes("/responses")) return "chat";
  if (path.includes("txt2img") || path.includes("images/generations") || path.includes("img_gen")) return "picture";
  if (path.includes("img2img") || path.includes("images/edits")) return "picture edit";
  if (path.includes("embeddings")) return "embedding";
  if (path.includes("/completions")) return "completion";
  if (path === "/" || path.endsWith("/upstream/")) return "load";
  return path;
}

// ---------- Data ----------

async function api(path, body) {
  const res = await fetch(path, body === undefined ? {} : {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && data.signin) toSignIn();
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

// Signed out, nothing is shown: off to the portal's sign-in, which sends back here (it wants the
// raw path). Sent there less than 30 s ago and still signed out: say so instead of looping.
function toSignIn() {
  if (toSignIn.done) return;
  toSignIn.done = true;
  let last = 0;
  try { last = Number(sessionStorage.getItem("signin-at")) || 0; } catch {}
  if (Date.now() - last < 30000) {
    $("alert").textContent = "Sign in on the portal to open the Models monitor (the sign-in didn't come through: try again from the portal).";
    $("alert").hidden = false;
    return;
  }
  try { sessionStorage.setItem("signin-at", String(Date.now())); } catch {}
  location.replace(`/?signin=${location.pathname}`);
}

function toast(text, error = false) {
  const t = $("toast");
  t.textContent = text;
  t.toggleAttribute("data-error", error);
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { t.hidden = true; }, error ? 6000 : 3000);
}

async function act(path, body, done) {
  try {
    await api(path, body);
    if (done) toast(done);
    refresh();
  } catch (e) { toast(e.message, true); }
}

// ---------- Top right: the portal's account, drawn like the portal's own header ----------
// Through the portal: Sign in, or the round avatar and its menu. Straight on this PC (port 8480)
// there's no portal session: neither.

const TINTS = ["violet", "sky", "amber", "emerald", "rose"]; // the portal's, same pick per name
const initial = (name) => (name.match(/[a-z0-9]/i) || ["?"])[0].toUpperCase();

// The line under the name: what this account may do here
function roleText() {
  if (state.access.act) return "Can load, unload and add models";
  if (state.access.full) return "Can see everything, not change it";
  return "No permissions here: you see what visitors see";
}

function drawAccount() {
  const proxied = location.port !== "8480";
  const login = proxied ? state.access.login : null;
  const account = $("account");
  $("sign-in").hidden = !proxied || !!login;
  account.hidden = !login;
  // Signed in, the theme moves into the account menu (as on the portal)
  $("theme-toggle").hidden = !!login;
  if (!login || account.dataset.login === login + roleText()) return;
  account.dataset.login = login + roleText();
  const tint = TINTS[[...login].reduce((h, c) => h + c.codePointAt(0), 0) % TINTS.length];
  account.querySelectorAll(".avatar").forEach((a) => { a.textContent = initial(login); a.dataset.tint = tint; });
  account.querySelector(".account__name").textContent = login;
  account.querySelector(".account__name").title = login;
  account.querySelector(".account__role").textContent = roleText();
  account.querySelector("summary").title = login;
}

// The portal signs in, then sends back here: it wants the raw path (/models-monitor/)
$("sign-in").addEventListener("click", () => { location.href = `/?signin=${location.pathname}`; });
$("open-settings").href = `/account.html?${new URLSearchParams({ return: location.pathname })}`;

$("sign-out").addEventListener("click", async () => {
  try {
    const res = await fetch("/api/auth/logout", { method: "POST" });
    if (!res.ok) throw new Error(`the portal answered ${res.status}`);
    location.reload();
  } catch (e) { toast(`Can't sign out: ${e.message}`, true); }
});

// The menu is animated like the portal's (account-motion.js); closes on a click outside it, and on Escape
accountMotion($("account"));

// ---------- Refresh ----------

async function refresh() {
  try {
    const data = await api("api/live");
    state.live = data;
    state.access = data.access;
    $("alert").hidden = true;
    sample();
    draw();
  } catch (e) {
    $("alert").textContent = `The monitor's server is not answering (${e.message}). Start it again from the portal.`;
    $("alert").hidden = false;
  }
}

async function loadFiles(refreshScan = false) {
  try {
    const data = await api(`api/files${refreshScan ? "?refresh=1" : ""}`);
    state.files = data;
    state.access = data.access;
    state.drawn.files = state.drawn.models = state.drawn.drawer = null;
    if (state.live) draw();
  } catch (e) { toast(e.message, true); }
}

// One point per refresh for the sparklines
function sample() {
  const l = state.live;
  const g = l.gpus[0];
  const push = (k, v) => {
    const h = state.hist[k];
    h.push(v ?? null);
    if (h.length > HIST) h.shift();
  };
  push("busy", g?.busy);
  push("temp", g && gpuTemp(g));
  push("power", g?.power);
  push("gtt", g?.gtt_used);
  push("ram", l.ram.total ? l.ram.total - l.ram.available : null);
}

// Draws a part only when what it shows changed
function once(key, value, fn) {
  const sig = JSON.stringify(value);
  if (state.drawn[key] === sig) return;
  state.drawn[key] = sig;
  fn();
}

function draw() {
  const l = state.live;
  $("unload-all").hidden = !state.access.act;
  $("add-model").hidden = !state.access.act;
  $("rescan").hidden = !state.access.act;
  drawAccount();
  const swap = l.swap;
  if (!swap.running) {
    $("alert").textContent = "llama-swap is not running: systemctl --user start llama-swap";
    $("alert").hidden = false;
  } else if (!swap.connected) {
    $("alert").textContent = `Can't read llama-swap's events on ${swap.url} (${swap.error || "no answer"}).`;
    $("alert").hidden = false;
  }
  drawTabs();
  drawNow();
  drawMeter();
  drawQueue();
  drawVitals();
  drawModels();
  once("requests", [swap.activity.map((a) => a.key), state.access.full, state.drawer, new Date().toDateString()], drawRequests);
  once("outside", [l.outside.map((p) => [p.pid, Math.round(p.vram / 2 ** 24), p.props]), l.units], drawOutside);
  once("gpu", l.gpu_procs.map((p) => [p.pid, Math.round(p.vram / 2 ** 22), p.role]), drawGpuProcs);
  once("downloads", l.downloads, drawDownloads);
  if (state.files) drawFiles();
  drawDrawer();
  $("info").textContent = `Updated ${new Date(l.time * 1000).toLocaleTimeString()}`;
}

// ---------- Tabs ----------

const TABS = ["models", "files", "processes"];

function drawTabs() {
  const l = state.live;
  const loaded = l.swap.models.filter((m) => m.state !== "stopped").length;
  $("models-count").textContent = loaded ? `${loaded} of ${l.swap.models.length} loaded` : l.swap.models.length;
  const active = (l.downloads || []).filter((d) => ["waiting", "downloading"].includes(d.state)).length;
  $("files-count").textContent = [state.files?.files.length, active && `${active} downloading`].filter(Boolean).join(", ");
  $("processes-count").textContent = l.gpu_procs.length;
}

function showTab(tab) {
  if (!TABS.includes(tab)) tab = "models";
  state.tab = tab;
  for (const t of TABS) {
    const b = $(`tab-${t}`);
    b.setAttribute("aria-selected", String(t === tab));
    b.tabIndex = t === tab ? 0 : -1;
    $(`view-${t}`).hidden = t !== tab;
  }
}

// ---------- The GPU bay ----------

const gpuTemp = (g) => g.temps && (g.temps.junction ?? g.temps.edge ?? Object.values(g.temps)[0]);

function holders() {
  const l = state.live;
  const g = l.gpus[0];
  const segs = [];
  let accounted = 0;
  for (const m of l.swap.models) {
    if (m.state === "stopped") continue;
    const vram = m.process?.vram || 0;
    accounted += vram;
    // Generating: a request past the queue (reading the prompt or streaming tokens) on a loaded model
    const generating = m.state === "ready" && l.swap.inflight.some((r) => r.model === m.id && r.phase !== "waiting");
    segs.push({ role: m.kind === "image" ? "image" : "text", name: m.name, vram, loading: m.state === "starting", generating });
  }
  for (const p of l.outside) {
    if (!p.vram) continue;
    accounted += p.vram;
    segs.push({ role: "outside", name: p.unit ? p.unit.replace(/\.service$/, "") : `${p.name} :${p.port ?? "?"}`, vram: p.vram });
  }
  const desktop = l.gpu_procs.filter((p) => p.role === "other");
  const desk = desktop.reduce((s, p) => s + p.vram, 0);
  accounted += desk;
  if (desk) segs.push({ role: "desktop", name: "Desktop and apps", vram: desk, title: desktop.slice(0, 8).map((p) => `${p.name} ${bytes(p.vram)}`).join("\n") });
  const driver = (g?.vram_used || 0) - accounted;
  if (driver > 64 * 2 ** 20) segs.push({ role: "driver", name: "Driver, other users", vram: driver });
  return segs;
}

// The headline: what holds the GPU right now
function drawNow() {
  const l = state.live;
  const swap = l.swap;
  const loaded = swap.models.filter((m) => m.state !== "stopped");
  const outside = l.outside.filter((p) => p.vram > 256 * 2 ** 20);
  const g = l.gpus[0];
  const sig = [loaded.map((m) => [m.id, m.state, m.in_use, m.ready_since && Math.round((l.time - m.ready_since) / 30),
    m.unload_at && Math.round((m.unload_at - l.time) / 30), swap.inflight.filter((r) => r.model === m.id).map((r) => r.client)]),
    outside.map((p) => p.pid), !!g, state.access.act];
  once("now", sig, () => {
    const bay = $("bay");
    bay.dataset.holder = loaded.length ? (loaded[0].kind === "image" ? "image" : "text") : outside.length ? "outside" : "";
    if (!g) { $("now").innerHTML = `<p class="muted">No AMD GPU found in /sys/class/drm.</p>`; return; }
    if (!loaded.length && !outside.length) {
      $("now").innerHTML = `<div><div class="now__state"><span class="dot" data-state="idle"></span>Idle</div>
        <p class="now__name now__name--idle">Nothing loaded</p>
        <div class="now__line">The next request loads its model.</div></div>`;
      return;
    }
    const parts = loaded.map((m) => {
      const users = [...new Set(swap.inflight.filter((r) => r.model === m.id).map((r) => r.client))];
      let st, dot, line;
      if (m.state === "starting") { st = "Loading"; dot = "starting"; line = "Reading the weights into the VRAM…"; }
      else if (m.state === "stopping") { st = "Unloading"; dot = "stopping"; line = "Freeing the VRAM…"; }
      else if (users.length) { st = `Answering ${users.join(", ")}`; dot = "busy"; line = m.ready_since ? `Loaded ${ago(m.ready_since)}.` : ""; }
      else {
        st = "Idle"; dot = "ready";
        line = [m.ready_since && `Loaded ${ago(m.ready_since)}.`, m.unload_at && `Unloads in <b>${esc(duration(m.unload_at - l.time))}</b> unless a request comes.`].filter(Boolean).join(" ");
      }
      const btn = state.access.act ? `<button class="btn btn-danger btn-small" data-unload="${esc(m.id)}">Unload</button>` : "";
      return `<div class="now__more bay__now"><div>
          <div class="now__state"><span class="dot" data-state="${dot}"></span>${esc(m.kind === "image" ? "Image model" : "Text model")}, ${esc(st[0].toLowerCase() + st.slice(1))}</div>
          <button class="row__title" type="button" data-open="model" data-id="${esc(m.id)}"><span class="now__name">${esc(m.name)}</span></button>
          <div class="now__line">${line}</div></div>${btn}</div>`;
    });
    for (const p of outside) {
      parts.push(`<div class="now__more"><div class="now__state"><span class="dot" data-state="ready"></span>Outside llama-swap</div>
        <p class="now__name">${esc(p.unit ? p.unit.replace(/\.service$/, "") : p.name)}</p>
        <div class="now__line">${esc(p.files.map((f) => f.split("/").pop()).join(", ") || p.name)}: llama-swap's text models fall back to the CPU while it holds the VRAM.</div></div>`);
    }
    $("now").innerHTML = `<div style="flex:1;min-width:0">${parts.join("")}</div>`;
  });
}

// The VRAM gauge
function drawMeter() {
  const l = state.live;
  const g = l.gpus[0];
  if (!g) { $("meter").innerHTML = ""; return; }
  const segs = holders();
  const sig = [segs.map((s) => [s.role, s.name, Math.round(s.vram / 2 ** 24), s.loading, s.generating]), Math.round(g.vram_used / 2 ** 24)];
  once("meter", sig, () => {
    const total = g.vram_total;
    const pct = (n) => Math.min(100, (n / total) * 100);
    const bar = segs.map((s) => {
      const p = pct(s.vram);
      const label = p > 9 ? `<b>${esc(s.name)}</b><small>${gib(s.vram)} GiB</small>` : "";
      return `<div class="seg${s.loading ? " loading" : s.generating ? " generating" : ""}" data-role="${s.role}" style="flex:0 0 ${p.toFixed(2)}%" title="${esc(`${s.name}: ${bytes(s.vram)}${s.title ? `\n${s.title}` : ""}`)}">${label}</div>`;
    }).join("");
    const danger = pct(DANGER);
    const ticks = [];
    for (let i = 0; i * 4 * 2 ** 30 < total - 2 ** 30; i++) ticks.push(`<span style="left:${pct(i * 4 * 2 ** 30).toFixed(2)}%">${i * 4}</span>`);
    ticks.push(`<span class="end" style="left:100%">${gib(total)} GiB</span>`);
    const roles = [...new Set(segs.map((s) => s.role))];
    const names = { text: "Text model", image: "Image model", outside: "Outside llama-swap", desktop: "Desktop and apps", driver: "Driver, other users" };
    const legend = roles.map((r) => `<span data-role="${r}"><i></i>${names[r]}</span>`).join("")
      + `<span data-role="danger"><i></i>Hyprland crashes past ${gib(DANGER)} GiB</span>`;
    $("meter").innerHTML = `<div class="meter">
      <div class="meter__head"><span>${esc(g.name || g.card)}</span><span><b>${gib(g.vram_used)}</b> of ${gib(total)} GiB used, <b>${gib(total - g.vram_used)}</b> free</span></div>
      <div class="meter__track">
        <div class="bar" role="img" aria-label="${esc(segs.map((s) => `${s.name} ${gib(s.vram)} GiB`).join(", "))}">${bar}</div>
        <div class="danger-zone" style="left:${danger.toFixed(2)}%"></div>
        <div class="danger-line" style="left:${danger.toFixed(2)}%" title="Above ${gib(DANGER)} GiB used, Hyprland crashes"></div>
      </div>
      <div class="scale" aria-hidden="true">${ticks.join("")}</div>
      <div class="legend">${legend}</div></div>`;
  });
}

// Requests running or waiting for the GPU
function drawQueue() {
  const swap = state.live.swap;
  once("queue", [swap.inflight.map((r) => [r.id, r.phase, Math.round(r.elapsed || 0), r.model]), state.access.act], () => {
    $("queue").innerHTML = swap.inflight.length ? `<ul class="queue">${swap.inflight.map((r) => {
      const phase = { answering: "answering", running: "working", waiting: "waiting for the GPU" }[r.phase] || r.phase;
      const model = swap.models.find((m) => m.id === r.model)?.name || r.model;
      const cancel = state.access.act ? `<button class="btn btn-ghost btn-small" data-cancel="${esc(r.id)}" title="Cut this request">Cancel</button>` : "<span></span>";
      return `<li><span class="dot" data-state="${r.phase === "waiting" ? "starting" : "busy"}"></span><span class="who">${esc(r.client)}</span>
        <span class="what">${esc(action(r.path))} with ${esc(model)}, ${esc(phase)}</span><span class="time">${duration(r.elapsed)}</span>${cancel}</li>`;
    }).join("")}</ul>` : "";
  });
}

function spark(values, lo, hi) {
  const pts = values.map((v, i) => [i, v]).filter(([, v]) => v != null);
  if (pts.length < 2) return `<svg class="spark" aria-hidden="true"></svg>`;
  // Stretched over the whole width until there are 5 minutes of samples
  const x = (i) => ((i / (values.length - 1)) * (HIST - 1)).toFixed(1);
  const y = (v) => (26 - ((Math.min(hi, Math.max(lo, v)) - lo) / (hi - lo || 1)) * 24 - 1).toFixed(1);
  const line = pts.map(([i, v]) => `${x(i)},${y(v)}`).join(" ");
  return `<svg class="spark" viewBox="0 0 ${HIST - 1} 26" preserveAspectRatio="none" aria-hidden="true">
    <polygon points="${x(pts[0][0])},26 ${line} ${x(pts.at(-1)[0])},26"/><polyline points="${line}"/></svg>`;
}

function drawVitals() {
  const l = state.live;
  const g = l.gpus[0];
  const h = state.hist;
  const temp = g && gpuTemp(g);
  const items = [
    g?.busy != null && { label: "GPU busy", tone: "violet", value: `${g.busy}<small>%</small>`, spark: spark(h.busy, 0, 100) },
    temp != null && { label: g.temps.junction != null ? "Hotspot" : "Temperature", tone: temp >= 90 ? "rose" : "amber", value: `${Math.round(temp)}<small>°C</small>`, spark: spark(h.temp, 30, 100) },
    g?.power != null && { label: "Power", tone: "amber", value: `${Math.round(g.power)}<small>W${g.power_cap ? ` of ${Math.round(g.power_cap)}` : ""}</small>`, spark: spark(h.power, 0, g.power_cap || 300) },
    g?.gtt_used != null && { label: "Shared memory", tone: "sky", value: `${gib(g.gtt_used)}<small>GiB</small>`, spark: spark(h.gtt, 0, g.gtt_total || 2 ** 34) },
    l.ram.total && { label: "RAM", tone: "teal", value: `${gib(l.ram.total - l.ram.available)}<small>of ${gib(l.ram.total)} GiB</small>`, spark: spark(h.ram, 0, l.ram.total) },
  ].filter(Boolean);
  $("vitals").innerHTML = items.map((v) => `<div class="vital" data-tone="${v.tone}">
    <span class="vital__label">${v.label}</span><span class="vital__value">${v.value}</span>${v.spark}</div>`).join("");
}

// ---------- Models (llama-swap's) ----------

const STATE_TEXT = { ready: "Loaded", starting: "Loading", stopping: "Unloading", stopped: "Not loaded", shutdown: "Shut down" };

// Uncensored (abliterated, heretic…) models and files, told apart by their name
const UNCENSORED = /uncensor|abliterat|heretic|unfilter|nsfw/i;
const isUncensored = (m) => [m.name, m.id, ...(m.files || [])].some((v) => v && UNCENSORED.test(v));

function fileSize(path) {
  const f = state.files?.files.find((f) => f.path === path || f.links.includes(path));
  return f?.size;
}

// A model's size on the VRAM scale, with the danger line: does it fit?
function fit(m) {
  const total = state.live.gpus[0]?.vram_total;
  const disk = m.files.reduce((s, f) => s + (fileSize(f) || 0), 0);
  const n = m.process?.vram || disk;
  if (!total || !n) return `<span></span>`;
  const over = n > DANGER;
  return `<div class="fit" title="${esc(over ? "Bigger than the VRAM that's safe to use: part of it runs on the CPU" : "Fits in the VRAM")}">
    <div class="fit__label"><span><b>${gib(n)} GiB</b> ${m.process ? "in VRAM" : "on disk"}</span>${m.last_use ? `<span>used ${esc(ago(m.last_use))}</span>` : ""}</div>
    <div class="fit__track"${over ? " data-over" : ""}><div class="fit__fill" style="width:${Math.min(100, (n / total) * 100).toFixed(1)}%"></div>
      <div class="fit__line" style="left:${((DANGER / total) * 100).toFixed(1)}%"></div></div></div>`;
}

function modelDot(m) {
  const waiting = m.in_use && m.state !== "ready"; // a request for a model not loaded yet waits for the GPU
  return waiting ? "starting" : m.in_use ? "busy" : m.state;
}

function drawModels() {
  const l = state.live;
  const kinds = [["all", "All"], ["text", "Text"], ["image", "Image"]];
  const censors = [["all", "All"], ["uncensored", "Uncensored"], ["censored", "Censored"]];
  once("model-kinds", [state.modelKind, state.modelCensor], () => {
    $("model-kinds").innerHTML = kinds.map(([k, t]) => `<button type="button" data-kind="${k}" aria-pressed="${state.modelKind === k}">${t}</button>`).join("");
    $("model-censor").innerHTML = censors.map(([k, t]) => `<button type="button" data-censor="${k}" aria-pressed="${state.modelCensor === k}">${t}</button>`).join("");
  });
  const order = { ready: 0, starting: 0, stopping: 1, stopped: 2 };
  const models = l.swap.models.filter((m) => (state.modelKind === "all" || m.kind === state.modelKind)
      && (state.modelCensor === "all" || isUncensored(m) === (state.modelCensor === "uncensored")))
    .sort((a, b) => (order[a.state] ?? 3) - (order[b.state] ?? 3) || a.name.localeCompare(b.name));
  const sig = [models.map((m) => [m.id, m.state, m.in_use, m.missing?.length, Math.round(m.process?.vram / 2 ** 24 || 0), m.last_use && ago(m.last_use)]),
    !!state.files, state.access.act];
  once("models", sig, () => {
    if (!models.length) {
      $("models").innerHTML = `<div class="rows"><p class="empty">${l.swap.running ? "No model of this kind in llama-swap's list (config/models.yaml in ~/dev/ai/hearth-inference)." : "llama-swap is not running."}</p></div>`;
      return;
    }
    const groups = [["text", "Text models"], ["image", "Image models"]]
      .map(([k, title]) => [k, title, models.filter((m) => (m.kind === "image" ? "image" : "text") === k)])
      .filter(([, , ms]) => ms.length);
    $("models").innerHTML = groups.map(([k, title, ms]) => `<div class="group" data-kind="${k}">
      <div class="group__head"><i></i>${title} <span class="count">${ms.length}</span></div>
      <div class="rows">${ms.map((m) => {
        const live = m.state !== "stopped";
        const side = !state.access.act
          ? `<span class="row__side">${esc(m.in_use && m.state === "stopped" ? "Waiting" : STATE_TEXT[m.state] || m.state)}</span>`
          : `<span class="row__actions">${live
            ? `<button class="btn btn-small" data-unload="${esc(m.id)}">Unload</button>`
            : `<button class="btn btn-small" data-load="${esc(m.id)}">Load</button>`}</span>`;
        return `<div class="row row--model${live ? " row--live" : ""}">
          <span class="dot" data-state="${esc(modelDot(m))}" title="${esc(STATE_TEXT[m.state] || m.state)}"></span>
          <button class="row__title" type="button" data-open="model" data-id="${esc(m.id)}">
            <b>${esc(m.name)}</b> ${isUncensored(m) ? tag("uncensored", "outline") : ""}${m.missing?.length ? tag("file missing", "amber") : ""}
            <small>${esc(m.id)}</small></button>
          ${fit(m)}${side}</div>`;
      }).join("")}</div></div>`).join("");
  });
}

function modelDrawer(m) {
  const p = m.process;
  const btn = !state.access.act ? "" : m.state === "stopped"
    ? `<button class="btn btn-primary" data-load="${esc(m.id)}">Load</button>`
    : `<button class="btn btn-danger" data-unload="${esc(m.id)}">Unload</button>`;
  return {
    title: m.name,
    sub: `${tag(m.kind === "image" ? "image model" : "text model", kindTone(m.kind))}${tag(m.in_use ? "answering" : STATE_TEXT[m.state] || m.state, m.state === "stopped" ? "" : "emerald")}${isUncensored(m) ? tag("uncensored", "outline") : ""}<code>${esc(m.id)}</code>`,
    body: `${btn ? `<div class="drawer__actions">${btn}</div>` : ""}
      ${facts([
        ["Loaded", m.ready_since && esc(ago(m.ready_since))],
        ["Last request", m.last_use && esc(ago(m.last_use))],
        ["Unloads after", m.ttl ? esc(`${duration(m.ttl)} idle`) : "never"],
        ["VRAM", p && esc(bytes(p.vram))],
        ["RAM", p && esc(bytes(p.rss))],
        ["CPU", p?.cpu != null && esc(`${p.cpu} %`)],
        ["Process", p && esc(`pid ${p.pid}, port ${p.port ?? "?"}`)],
      ])}
      <h3>Files</h3>
      ${m.missing?.length ? `<p class="hint">A file of this model isn't on disk any more: fix or remove its entry in config/models.yaml (entries are never removed on their own).</p>` : ""}
      <ul class="paths">${m.files.map((f) => `<li><code>${esc(home(f))}</code> <span class="muted small">${m.missing?.includes(f) ? "not on disk" : fileSize(f) ? esc(bytes(fileSize(f))) : ""}</span></li>`).join("") || "<li>?</li>"}</ul>
      ${m.argv.length ? `<h3>Command</h3><code class="cmd">${esc(home(m.argv.join(" ")))}</code>` : ""}
      ${state.access.full ? `<h3>Log</h3>${state.logs[m.id] != null
        ? `<pre class="log">${esc(state.logs[m.id] || "(empty: the model hasn't run since llama-swap started)")}</pre>
           <button class="btn btn-small" data-log="${esc(m.id)}" style="margin-top:8px">Read again</button>`
        : `<button class="btn btn-small" data-log="${esc(m.id)}">Show the log</button>`}` : ""}`,
  };
}

// ---------- Requests ----------

function when(t) {
  if (!t) return "?";
  return new Date(t * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}
function dayOf(t) {
  const d = new Date(t * 1000);
  const today = new Date();
  const yesterday = new Date(Date.now() - 864e5);
  if (d.toDateString() === today.toDateString()) return "Today";
  if (d.toDateString() === yesterday.toDateString()) return "Yesterday";
  return d.toLocaleDateString([], { weekday: "long", day: "numeric", month: "long" });
}
const modelName = (id) => state.live.swap.models.find((m) => m.id === id)?.name || id;

function drawRequests() {
  const rows = state.live.swap.activity;
  const saved = state.live.swap.history;
  $("requests-count").textContent = saved ? `${saved} saved` : "";
  if (!rows.length) { $("requests").innerHTML = `<p class="empty">No request yet. Apps send theirs to llama-swap on port 8094.</p>`; return; }
  let day = null;
  const items = [];
  for (const a of rows) {
    const d = dayOf(a.time);
    if (d !== day) { items.push(`<li class="feed__day">${esc(d)}</li>`); day = d; }
    const ok = a.status >= 200 && a.status < 300;
    const t = a.tokens || {};
    const el = state.access.full ? "button" : "div";
    const current = state.drawer?.type === "request" && state.drawer.id === a.key;
    const detail = [esc(action(a.path)), esc(duration((a.duration || 0) / 1000)), t.tokens_per_second > 0 && `${t.tokens_per_second.toFixed(0)} tok/s`].filter(Boolean).join(", ");
    items.push(`<li><${el} class="req"${el === "button" ? ` type="button" data-open="request" data-id="${a.key}" aria-current="${current}"` : ""}>
      <span class="req__time">${esc(when(a.time))}</span>
      <span class="req__who">${esc(a.who || "?")} <span>with ${esc(modelName(a.model))}</span></span>
      <span class="req__num">${t.output_tokens > 0 ? `<b>${esc(t.output_tokens)}</b> tok` : ""}</span>
      <span class="req__line">${ok ? "" : tag(a.status === 502 ? "cut" : `error ${a.status}`, "rose")}${detail}</span>
    </${el}></li>`);
  }
  $("requests").innerHTML = `<ul class="feed">${items.join("")}</ul>`;
}

function requestDrawer(key) {
  const a = state.live.swap.activity.find((x) => x.key === key);
  const r = state.reqs[key];
  const title = a ? `${a.who || "?"}, ${action(a.path)}` : "Request";
  const sub = a ? `${tag(modelName(a.model), "violet")}${esc(new Date(a.time * 1000).toLocaleString())}` : "";
  if (!r) return { title, sub, body: `<p class="empty">Loading…</p>` };
  if (r.error) return { title, sub, body: `<p class="empty">${esc(r.error)}</p>` };
  const t = (k) => (r[k] > 0 ? r[k] : null);
  const headers = (h) => h ? `<table class="meta">${Object.entries(h).map(([k, v]) =>
    `<tr><td>${esc(k)}</td><td>${esc(v)}</td></tr>`).join("")}</table>` : "";
  const body = (heading, text) => text == null ? "" : `<h3>${heading}</h3><pre class="log">${esc(text)}</pre>`;
  return {
    title, sub,
    body: `${facts([
      ["Status", esc(r.status)], ["Took", esc(duration((r.duration_ms || 0) / 1000))],
      ["Tokens in", esc(t("input_tokens"))], ["Cached", esc(t("cache_tokens"))], ["Tokens out", esc(t("output_tokens"))],
      ["Prompt speed", t("prompt_per_second") && esc(`${r.prompt_per_second.toFixed(0)} tok/s`)],
      ["Speed", t("tokens_per_second") && esc(`${r.tokens_per_second.toFixed(1)} tok/s`)],
      ["Drafted", t("draft_tokens") && esc(`${r.draft_acc_tokens} / ${r.draft_tokens} accepted`)],
      ["App", esc(r.who)], ["From", esc(r.src)], ["Path", esc(r.path)], ["llama-swap id", esc(r.swap_id)],
    ])}
    ${r.user_agent ? `<h3>User-Agent</h3><code class="cmd">${esc(r.user_agent)}</code>` : ""}
    ${r.has_capture ? `${body("Request", r.req_body)}${body("Response", r.resp_body)}
      <details class="more"><summary>Request headers</summary>${headers(r.req_headers)}</details>
      <details class="more"><summary>Response headers</summary>${headers(r.resp_headers)}</details>`
      : `<p class="hint" style="margin-top:16px">llama-swap kept no capture of this one (too big for its capture buffer), only its numbers.</p>`}`,
  };
}

// ---------- Files ----------

const FILE_KINDS = [
  ["all", "All"], ["llm", "Language"], ["mmproj", "Vision"], ["diffusion", "Diffusion"], ["checkpoint", "Checkpoint"],
  ["encoder", "Text encoder"], ["vae", "VAE"], ["lora", "LoRA"], ["upscaler", "Upscaler"], ["other", "Other"],
];
const KIND_LABEL = Object.fromEntries(FILE_KINDS);
const ADD_KINDS = [["llm", "Language model (.gguf)"], ["lora", "LoRA"], ["checkpoint", "Checkpoint (SD, SDXL…)"],
  ["diffusion", "Diffusion model"], ["encoder", "Text encoder"], ["vae", "VAE"], ["upscaler", "Upscaler"]];
const ADD_FOLDER = { lora: "loras", checkpoint: "checkpoints", diffusion: "diffusion_models", encoder: "text_encoders", vae: "vae", upscaler: "upscale_models" };

function usedBy(f) {
  const l = state.live;
  if (!l) return [];
  const same = (p) => p === f.path || f.links.includes(p);
  const out = [];
  for (const m of l.swap.models) if (m.files.some(same)) out.push({ text: m.id, tone: m.state === "stopped" ? "" : "emerald" });
  for (const u of l.units) if ((u.files || []).some(same)) out.push({ text: u.unit.replace(/\.service$/, ""), tone: u.state === "active" ? "amber" : "" });
  return out;
}

function fileTags(f) {
  const tags = [tag(KIND_LABEL[f.kind] || f.kind, f.kind === "lora" ? "amber" : "")];
  if (f.family) tags.push(tag(f.family, "sky"));
  if (f.quant) tags.push(tag(f.quant));
  if (UNCENSORED.test(f.file)) tags.push(tag("uncensored", "outline"));
  if (f.broken) tags.push(tag("unreadable", "rose"));
  return tags.join("");
}

function drawFiles() {
  const data = state.files;
  const present = new Set(data.files.map((f) => f.kind));
  once("file-kinds", [state.fileKind, [...present]], () => {
    $("file-kinds").innerHTML = FILE_KINDS.filter(([k]) => k === "all" || present.has(k))
      .map(([k, t]) => `<button type="button" data-fkind="${k}" aria-pressed="${state.fileKind === k}">${t}</button>`).join("");
  });
  const q = state.search.trim().toLowerCase();
  const order = Object.fromEntries(FILE_KINDS.map(([k], i) => [k, i]));
  const files = data.files.filter((f) => (state.fileKind === "all" || f.kind === state.fileKind)
    && (!q || [f.name, f.file, f.family, f.quant, f.arch, KIND_LABEL[f.kind]].some((v) => v && String(v).toLowerCase().includes(q))))
    .sort((a, b) => (order[a.kind] ?? 99) - (order[b.kind] ?? 99) || a.name.localeCompare(b.name));
  const total = data.files.reduce((s, f) => s + f.size, 0);
  const sig = [files.map((f) => f.path), q, data.files.map(usedBy).flat().map((u) => u.text + u.tone), total];
  once("files", sig, () => {
    if (!files.length) {
      $("files").innerHTML = `<p class="empty">${data.files.length ? "No file matches." : `No model file yet. Add one, or put .gguf files under ${esc(home(data.roots.llm[0]))}.`}</p>`;
      return;
    }
    $("files").innerHTML = files.map((f) => `<div class="row">
        <span></span>
        <button class="row__title" type="button" data-open="file" data-id="${esc(f.path)}">
          <b>${esc(f.name)}</b> ${fileTags(f)}<small>${esc(f.file)}</small></button>
        <span class="row__side">${esc(bytes(f.size))}${f.params ? `<br>${esc(count(f.params))} params` : ""}</span>
        <span class="row__actions">${usedBy(f).map((u) => tag(u.text, u.tone)).join("")}</span></div>`).join("")
      + `<p class="empty small">${data.files.length} files, ${gib(total)} GiB in all.</p>`;
  });
}

function fileDrawer(f) {
  const sub = fileTags(f);
  if (f.broken) return { title: f.name, sub, body: `<p>Can't read this file: ${esc(f.broken)}</p><code>${esc(home(f.path))}</code>` };
  const pairs = [
    ["Size", esc(bytes(f.size))],
    ["Format", esc(f.format)],
    ["Architecture", f.arch && f.arch !== "?" && esc(f.arch)],
    ["Size label", f.size_label && esc(f.size_label)],
    ["Parameters", f.params && esc(count(f.params))],
    ["Context", f.context_length && esc(Number(f.context_length).toLocaleString())],
    ["Layers", f.layers && esc(f.layers)],
    ["Experts", f.experts && esc(`${f.experts_used ?? "?"} of ${f.experts} used`)],
    ["Vocabulary", f.vocab && esc(Number(f.vocab).toLocaleString())],
    ["Chat template", f.chat_template && esc([f.tools && "tools", f.thinking && "thinking"].filter(Boolean).join(", ") || "yes")],
    ["Base model", f.base_model && esc(f.base_model)],
    ["License", f.license && esc(f.license)],
    ["Author", f.author && esc(f.author)],
    ["Tensors", f.tensors && esc(f.tensors)],
    ["Changed", esc(new Date(f.mtime * 1000).toLocaleDateString())],
  ];
  for (const [k, v] of Object.entries(f.details || {})) pairs.push([k, esc(v)]);
  const types = Object.entries(f.tensor_types || {});
  const totalT = types.reduce((s, [, n]) => s + n, 0) || 1;
  const meta = Object.entries(f.meta || {});
  const used = usedBy(f);
  const shown = (v) => typeof v === "object" ? (v.array_len != null ? `[${v.array_len} items]` : JSON.stringify(v.array ?? v).slice(0, 300)) : String(v).slice(0, 600);
  return {
    title: f.name, sub,
    body: `${facts(pairs)}
      ${used.length ? `<h3>Used by</h3><p style="margin:0">${used.map((u) => tag(u.text, u.tone)).join("")}</p>` : ""}
      ${types.length ? `<h3>Weights by type</h3><p style="margin:0">${types.map(([t, n]) => tag(`${t} ${Math.round((n / totalT) * 100)} %`)).join("")}</p>` : ""}
      <h3>Where</h3><ul class="paths"><li><code>${esc(home(f.path))}</code></li>${f.links.map((p) => `<li><code>${esc(home(p))}</code> <span class="muted small">link</span></li>`).join("")}</ul>
      ${f.repo ? `<p><a href="${esc(f.repo)}" rel="noreferrer noopener" target="_blank">Source repository</a></p>` : ""}
      ${f.chat_template ? `<details class="more"><summary>Chat template</summary><pre class="log">${esc(f.chat_template)}</pre></details>` : ""}
      ${meta.length ? `<details class="more"><summary>All metadata (${meta.length})</summary><table class="meta">${meta.map(([k, v]) => `<tr><td>${esc(k)}</td><td>${esc(shown(v))}</td></tr>`).join("")}</table></details>` : ""}`,
  };
}

// ---------- Downloads ----------

function drawDownloads() {
  const items = state.live.downloads || [];
  $("downloads").innerHTML = items.length ? `<div class="rows">${items.map((d) => {
    const pct = d.total ? (d.done / d.total) * 100 : 0;
    const what = { waiting: "Starting…", downloading: `${bytes(d.done)} of ${d.total ? bytes(d.total) : "?"}${d.speed ? `, ${bytes(d.speed)}/s` : ""}${d.speed && d.total ? `, ${duration((d.total - d.done) / d.speed)} left` : ""}`,
      done: d.model_id ? `Done, in llama-swap as ${d.model_id}` : d.register_error ? `Done, not added to llama-swap: ${d.register_error}` : "Done", failed: `Failed: ${d.error}`, cancelled: "Stopped (give the same link again to resume)" }[d.state];
    const btn = ["waiting", "downloading"].includes(d.state) ? "Stop" : "Clear";
    return `<div class="row"><span class="dot" data-state="${d.state === "done" ? "ready" : d.state === "failed" ? "failed" : "starting"}"></span>
      <div class="row__title"><b>${esc(d.file)}</b><small>${esc(what)}</small>
      ${d.state === "downloading" ? `<div class="progress"><div style="width:${pct.toFixed(1)}%"></div></div>` : ""}</div>
      <span class="row__side">${esc(home(d.folder))}</span>
      <span class="row__actions"><button class="btn btn-small" data-dl="${d.id}">${btn}</button></span></div>`;
  }).join("")}</div>` : "";
  if (items.some((d) => d.state === "done") && !drawDownloads.rescanned) { drawDownloads.rescanned = true; loadFiles(); }
  if (!items.some((d) => d.state === "done")) drawDownloads.rescanned = false;
}

function updateAddDest() {
  const k = $("add-kind").value;
  const r = state.files?.roots;
  if (!r) return;
  const folder = k === "llm" ? r.llm_downloads : `${r.image}/${ADD_FOLDER[k]}`;
  const reg = ["llm", "checkpoint"].includes(k);
  $("add-register-label").hidden = !reg;
  $("add-dest").textContent = `Saved in ${home(folder)}.${reg ? ` With the box ticked it joins llama-swap with the shared flags: tune its line in ${home(r.models_yaml || "config/models.yaml")} afterwards (context size…).` : " Not added to llama-swap on its own: use it in a model's line in models.yaml."}`
    + ` Paste a Hugging Face link (the file's page or its download link) to a .gguf or .safetensors file. A split GGUF (-00001-of-00003) brings all its parts; a stopped download resumes when the link is given again.`;
}

// ---------- Processes ----------

function drawOutside() {
  const l = state.live;
  const rows = [];
  const running = new Set();
  for (const p of l.outside) {
    if (p.unit) running.add(p.unit);
    const extra = p.props ? `${p.props.n_ctx ? `${Number(p.props.n_ctx).toLocaleString()} context` : ""}${p.props.sleeping ? ", sleeping" : ""}` : p.api_error ? "API not answering" : "";
    rows.push(`<div class="row"><span class="dot" data-state="ready"></span>
      <div class="row__title"><b>${esc(p.unit ? p.unit.replace(/\.service$/, "") : p.name)}</b> ${tag(p.name)}
      <small>${esc(p.files.map((f) => f.split("/").pop()).join(", ") || home(p.argv.join(" ")))}</small></div>
      <span class="row__side">${esc(`${gib(p.vram)} GiB VRAM, port ${p.port ?? "?"}`)}${extra ? `<br>${esc(extra)}` : ""}</span><span></span></div>`);
  }
  for (const u of l.units) {
    if (running.has(u.unit)) continue;
    rows.push(`<div class="row"><span class="dot" data-state="${u.state === "active" ? "ready" : u.state === "failed" ? "failed" : "stopped"}"></span>
      <div class="row__title"><b>${esc(u.unit.replace(/\.service$/, ""))}</b> ${tag(u.state === "active" ? "running" : u.state || "?", u.state === "failed" ? "rose" : "")}
      <small>${esc(u.description || "")}${u.files?.length ? ` (${esc(u.files.map((f) => f.split("/").pop()).join(", "))})` : ""}</small></div>
      <span class="row__side"></span><span></span></div>`);
  }
  $("outside").innerHTML = rows.join("") || `<p class="empty">None: every model goes through llama-swap.</p>`;
}

function drawGpuProcs() {
  const procs = state.live.gpu_procs;
  const role = (p) => p.role === "swap" ? tag(`llama-swap: ${p.model}`, "violet") : p.role === "outside" ? tag("outside llama-swap", "amber") : "";
  $("gpu-procs").innerHTML = `<table class="list"><thead><tr><th>Process</th><th></th><th class="num">VRAM</th><th class="num">Shared</th></tr></thead><tbody>
    ${procs.map((p) => `<tr><td title="${esc(p.cmd || "")}">${esc(p.name)} <span class="mono muted">${esc(p.pid)}</span></td><td>${role(p)}</td>
      <td class="num">${esc(bytes(p.vram))}</td><td class="num">${p.gtt ? esc(bytes(p.gtt)) : ""}</td></tr>`).join("")}</tbody></table>`;
}

// ---------- The drawer ----------

function openDrawer(type, id) {
  state.drawer = { type, id };
  state.drawn.drawer = null;
  if (!$("drawer").open) $("drawer").showModal();
  draw();
  if (type === "request" && !state.reqs[id]) {
    api(`api/request?key=${id}`)
      .then((r) => { state.reqs[id] = r; })
      .catch((err) => { state.reqs[id] = { error: err.message }; })
      .finally(() => { state.drawn.drawer = null; draw(); });
  }
}

function drawDrawer() {
  const d = state.drawer;
  if (!d) return;
  let sig, content;
  if (d.type === "model") {
    const m = state.live.swap.models.find((x) => x.id === d.id);
    sig = m && [m.state, m.in_use, m.ready_since, m.last_use, m.process && [m.process.pid, Math.round(m.process.vram / 2 ** 24), Math.round(m.process.rss / 2 ** 24), m.process.cpu],
      state.logs[d.id], !!state.files, state.access];
    content = () => (m ? modelDrawer(m) : { title: d.id, sub: "", body: `<p class="empty">This model left llama-swap's list.</p>` });
  } else if (d.type === "file") {
    const f = state.files?.files.find((x) => x.path === d.id);
    sig = [f?.mtime, f && usedBy(f)];
    content = () => (f ? fileDrawer(f) : { title: "File", sub: "", body: `<p class="empty">This file isn't on disk any more.</p>` });
  } else {
    sig = [!!state.reqs[d.id], !!state.live.swap.activity.find((x) => x.key === d.id)];
    content = () => requestDrawer(d.id);
  }
  once("drawer", [d, sig], () => {
    const c = content();
    $("drawer-title").textContent = c.title;
    $("drawer-sub").innerHTML = c.sub;
    $("drawer-body").innerHTML = c.body;
    for (const pre of $("drawer-body").querySelectorAll("pre.log")) if (d.type === "model") pre.scrollTop = pre.scrollHeight;
  });
}

$("drawer-close").addEventListener("click", () => $("drawer").close());
$("drawer").addEventListener("click", (e) => { if (e.target === $("drawer")) $("drawer").close(); }); // the backdrop
$("drawer").addEventListener("close", () => {
  state.drawer = null;
  state.drawn.drawer = null;
  if (state.live) draw();
});

// ---------- Events ----------

document.addEventListener("click", async (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  const d = b.dataset;
  if (d.open) {
    openDrawer(d.open, d.open === "request" ? Number(d.id) : d.id);
  } else if (d.tab) {
    showTab(d.tab);
    history.replaceState(null, "", `#${d.tab}`);
  } else if (d.load) {
    b.disabled = true;
    act("api/model", { action: "load", model: d.load }, "Loading… (the model loaded before is unloaded first)");
  } else if (d.unload) {
    b.disabled = true;
    act("api/model", { action: "unload", model: d.unload }, "Unloaded");
  } else if (d.cancel) {
    b.disabled = true;
    act("api/request/cancel", { id: d.cancel }, "Request cancelled");
  } else if (d.log) {
    b.disabled = true;
    try { state.logs[d.log] = (await api(`api/log?model=${encodeURIComponent(d.log)}`)).log; } catch (err) { toast(err.message, true); }
    draw();
  } else if (d.kind) {
    state.modelKind = d.kind;
    draw();
  } else if (d.censor) {
    state.modelCensor = d.censor;
    draw();
  } else if (d.fkind) {
    state.fileKind = d.fkind;
    drawFiles();
  } else if (d.dl) {
    act("api/download", { cancel: Number(d.dl) });
  }
});

// Arrow keys move between the tabs
$("tab-models").parentElement.addEventListener("keydown", (e) => {
  if (!["ArrowLeft", "ArrowRight"].includes(e.key)) return;
  const i = (TABS.indexOf(state.tab) + (e.key === "ArrowRight" ? 1 : TABS.length - 1)) % TABS.length;
  showTab(TABS[i]);
  history.replaceState(null, "", `#${TABS[i]}`);
  $(`tab-${TABS[i]}`).focus();
});

$("unload-all").addEventListener("click", () => act("api/unload-all", {}, "Every model unloaded"));
$("rescan").addEventListener("click", () => loadFiles(true));
$("search").addEventListener("input", (e) => { state.search = e.target.value; drawFiles(); });
$("add-model").addEventListener("click", () => {
  const form = $("add-form");
  form.hidden = !form.hidden;
  $("add-model").setAttribute("aria-expanded", String(!form.hidden));
  if (!form.hidden) { updateAddDest(); $("add-url").focus(); }
});
$("add-kind").innerHTML = ADD_KINDS.map(([k, t]) => `<option value="${k}">${esc(t)}</option>`).join("");
$("add-kind").addEventListener("change", updateAddDest);
$("add-url").addEventListener("input", () => {
  // A .safetensors link is never a language model here: suggest LoRA
  if (/\.safetensors(\?|$)/i.test($("add-url").value) && $("add-kind").value === "llm") { $("add-kind").value = "lora"; updateAddDest(); }
});
$("add-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    await api("api/download", { url: $("add-url").value, kind: $("add-kind").value,
      register: !$("add-register-label").hidden && $("add-register").checked });
    $("add-url").value = "";
    toast("Download started");
    refresh();
  } catch (err) { toast(err.message, true); }
});

// Theme: light, dark, or the system's (nothing saved), as on the portal, which shares the address
// and so this choice. Visitors get the toggle, signed-in accounts the three choices in the menu.
const systemDark = matchMedia("(prefers-color-scheme: dark)");
const savedTheme = () => { try { return localStorage.getItem("theme"); } catch { return null; } };
// From a click: the new theme spreads from the clicked button (account-motion.js)
function setTheme(choice, button) {
  try {
    if (choice === "system") localStorage.removeItem("theme");
    else localStorage.setItem("theme", choice);
  } catch {}
  const next = choice === "system" ? (systemDark.matches ? "dark" : "light") : choice;
  if (next === document.documentElement.dataset.theme) return applyTheme();
  revealTheme(button, applyTheme);
}
function applyTheme() {
  const choice = savedTheme() || "system";
  document.documentElement.dataset.theme = choice === "system" ? (systemDark.matches ? "dark" : "light") : choice;
  document.querySelectorAll("[data-theme-choice]").forEach((b) => b.setAttribute("aria-checked", b.dataset.themeChoice === choice));
}
$("theme-toggle").addEventListener("click", () => setTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark", $("theme-toggle")));
document.querySelectorAll("[data-theme-choice]").forEach((b) => b.addEventListener("click", () => setTheme(b.dataset.themeChoice, b)));
systemDark.addEventListener("change", applyTheme);
applyTheme();
$("pause").addEventListener("click", () => {
  state.paused = !state.paused;
  $("pause").setAttribute("aria-pressed", String(state.paused));
  $("pause-label").textContent = state.paused ? "Paused" : "Live";
  if (!state.paused) refresh();
});

showTab(location.hash.slice(1));
window.addEventListener("hashchange", () => showTab(location.hash.slice(1)));
refresh();
loadFiles();
setInterval(() => { if (!state.paused && !document.hidden) refresh(); }, 2000);
document.addEventListener("visibilitychange", () => { if (!document.hidden && !state.paused) refresh(); });
