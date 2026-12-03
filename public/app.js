// llama-monitor: draws /api/live (GPU, servers, every GPU user) every 2 s and /api/models (the GGUFs).

const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const LIVE_EVERY = 2000;
const MODELS_EVERY = 60000;
const HISTORY = 150; // samples kept for the sparklines (5 min at 2 s)

let live = null;    // last /api/live answer
let models = null;  // last /api/models answer
let paused = false;
let kind = "all";
let query = "";
const history = []; // { t, vram, busy }
const open = new Set(); // keys of the expanded rows (kept across redraws)
const drawn = {};       // last HTML per container: only touch the DOM when it changed

// ---------- Formatting ----------

const GiB = 1024 ** 3, MiB = 1024 ** 2;
const bytes = (b) => (b == null ? "–" : b >= GiB ? `${(b / GiB).toFixed(b >= 10 * GiB ? 1 : 2)} GiB` : b >= MiB ? `${Math.round(b / MiB)} MiB` : `${Math.round(b / 1024)} KiB`);
const isNum = (n) => typeof n === "number" && Number.isFinite(n);
// A number from the server, else its escaped text: never raw HTML in the page
const numOr = (n, dash = "–") => (n == null ? dash : isNum(n) ? n.toLocaleString("en") : esc(n));
const count = (n) => (n == null ? "–" : !isNum(n) ? esc(n) : n >= 1e9 ? `${(n / 1e9).toFixed(2)} B` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} M` : n.toLocaleString("en"));
const tokens = (n) => (n == null ? "–" : !isNum(n) ? esc(n) : n >= 1024 && n % 1024 === 0 ? `${n / 1024}k` : n.toLocaleString("en"));
const pct = (a, b) => (a != null && b ? Math.round((100 * a) / b) : null);
const tilde = (p) => (live && p && p.startsWith(live.home) ? "~" + p.slice(live.home.length) : p || "");
const canAct = () => live?.access?.act === true;
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

function since(unix) {
  const s = Math.max(0, Date.now() / 1000 - unix);
  if (s < 60) return `${Math.round(s)} s`;
  if (s < 3600) return `${Math.floor(s / 60)} min`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`;
  return `${Math.floor(s / 86400)} d ${Math.floor((s % 86400) / 3600)} h`;
}

// A per-layer array (some models change the head count per layer): "8" or "4–16"
function layers(v) {
  if (v == null) return "–";
  if (typeof v === "object" && Array.isArray(v.array) && v.array.every(isNum)) {
    const vals = v.array, lo = Math.min(...vals), hi = Math.max(...vals);
    return lo === hi ? String(lo) : `${lo}–${hi}`;
  }
  if (typeof v === "object" && isNum(v.array_len)) return `${v.array_len} values`;
  return Array.isArray(v) ? layers({ array: v }) : esc(isNum(v) ? v : JSON.stringify(v));
}

function toast(msg) {
  const t = $("#toast");
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (t.hidden = true), 2800);
}

function paint(id, html) {
  if (drawn[id] === html) return;
  drawn[id] = html;
  // Keep what's being typed in a field of this panel across the redraw
  const el = $(id), active = document.activeElement;
  const typing = active?.id && active.matches("input") && el.contains(active) ? { id: active.id, value: active.value } : null;
  el.innerHTML = html;
  if (typing) {
    const input = document.getElementById(typing.id);
    if (input) { input.value = typing.value; input.focus(); }
  }
}

// A collapsible box that stays open across redraws
const more = (key, summary, content) =>
  `<details class="more" data-key="${esc(key)}" ${open.has(key) ? "open" : ""}><summary>${summary}</summary>${content}</details>`;

// ---------- Derived ----------

// Every path a model is seen at (the file and its symlinks)
const pathsOf = (m) => [m.path, ...(m.links || [])];

const serverModel = (s) => s.props?.model_path || (typeof s.args.model === "string" ? s.args.model : null);
const serverName = (s) => {
  if (s.parent) return s.props?.model_alias || s.args.alias || `child :${s.port}`;
  if (s.unit && !s.unit.endsWith(".scope")) return s.unit.replace(/\.service$/, "");
  return `llama-server${s.port ? ` :${s.port}` : ""}`;
};

function serverState(s) {
  if (!s.port) return { tone: "amber", label: "starting" };
  if (!s.health && s.api_error) {
    return /load/i.test(s.api_error) ? { tone: "amber", label: "loading" } : { tone: "rose", label: "not answering" };
  }
  if (s.role === "router") return { tone: "sky", label: "router" };
  if (s.props?.is_sleeping) return { tone: "amber", label: "sleeping" };
  if (s.slots?.some((x) => x.busy)) return { tone: "violet", label: "working" };
  return { tone: "emerald", label: "ready" };
}

// Who uses a model: running servers, router presets, unit files
function usage(m) {
  const paths = pathsOf(m);
  const out = { running: [], presets: [], units: [] };
  if (!live) return out;
  for (const s of live.servers) {
    if (paths.includes(serverModel(s))) out.running.push({ s, as: "model" });
    else if (paths.includes(s.args.mmproj)) out.running.push({ s, as: "mmproj" });
    if (s.preset) {
      for (const [id, sec] of Object.entries(s.preset)) {
        if (id !== "*" && (paths.includes(sec.model) || paths.includes(sec.mmproj))) {
          out.presets.push({ router: s, id, settings: { ...(s.preset["*"] || {}), ...sec }, own: sec });
        }
      }
    }
  }
  for (const u of live.units) {
    const i = u.argv.findIndex((a) => a === "-m" || a === "--model" || a === "--mmproj" || a === "-mm");
    if (i >= 0 && paths.includes(u.argv[i + 1])) out.units.push(u);
  }
  return out;
}

const loadedVram = (m) => usage(m).running.filter((r) => r.as === "model").reduce((a, r) => a + (r.s.vram || 0), 0);

// ---------- Stats + VRAM ----------

function drawStats() {
  const g = live.gpus[0];
  const tiles = [];
  const tile = (label, value, sub, tone = "slate") =>
    tiles.push(`<div class="stat" data-tone="${tone}"><span class="stat__count">${value}</span><span class="stat__label">${label}</span>${sub ? `<span class="stat__sub">${sub}</span>` : ""}</div>`);
  if (g) {
    const used = pct(g.vram_used, g.vram_total);
    tile("VRAM used", bytes(g.vram_used), `${used}% of ${bytes(g.vram_total)}`, used > 90 ? "rose" : used > 75 ? "amber" : "violet");
    tile("VRAM free", bytes(g.vram_total - g.vram_used), "", "emerald");
    tile("GPU busy", `${g.busy ?? "–"}%`, g.clocks?.sclk ? `${Math.round(g.clocks.sclk)} MHz` : "", g.busy > 80 ? "amber" : "sky");
    const t = g.temps?.junction ?? g.temps?.edge;
    tile("Temperature", t != null ? `${Math.round(t)}°` : "–", g.temps?.mem != null ? `VRAM ${Math.round(g.temps.mem)}°` : "", t > 90 ? "rose" : t > 75 ? "amber" : "slate");
    tile("Power", g.power != null ? `${Math.round(g.power)} W` : "–", g.power_cap ? `of ${Math.round(g.power_cap)} W${g.fan_rpm != null ? ` · fan ${g.fan_rpm} rpm` : ""}` : "");
    tile("Shared (GTT)", bytes(g.gtt_used), `of ${bytes(g.gtt_total)}`);
  } else {
    tile("GPU", "none", "no amdgpu card found");
  }
  const r = live.ram;
  tile("RAM used", bytes(r.total - r.available), `of ${bytes(r.total)} · load ${live.load[0]}`, pct(r.total - r.available, r.total) > 90 ? "rose" : "slate");
  const loaded = live.servers.filter((s) => s.role !== "router" && serverModel(s));
  tile("Loaded models", loaded.length, `${plural(live.servers.length, "llama-server")}`, loaded.length ? "emerald" : "slate");
  paint("#stats", tiles.join(""));
}

const LLAMA_TINTS = ["#8b5cf6", "#d946ef", "#6366f1", "#ec4899", "#a855f7"];
const APP_TINTS = ["#0ea5e9", "#14b8a6", "#64748b", "#f59e0b", "#94a3b8"];

function drawVram() {
  const g = live.gpus[0];
  if (!g) return paint("#vram", `<p class="hint">No GPU with VRAM info in /sys/class/drm.</p>`);
  const procs = live.gpu_procs.filter((p) => p.pdev === g.pdev);
  const segs = [];
  let listed = 0;
  procs.filter((p) => p.llama && p.vram > 16 * MiB).forEach((p, i) => {
    const s = live.servers.find((x) => x.pid === p.pid);
    segs.push({ label: s ? serverName(s) : "llama-server", size: p.vram, tint: LLAMA_TINTS[i % LLAMA_TINTS.length] });
    listed += p.vram;
  });
  const apps = procs.filter((p) => !p.llama);
  apps.slice(0, 4).forEach((p, i) => {
    segs.push({ label: p.name, size: p.vram, tint: APP_TINTS[i] });
    listed += p.vram;
  });
  const rest = apps.slice(4).reduce((a, p) => a + p.vram, 0);
  if (rest) { segs.push({ label: `${apps.length - 4} other apps`, size: rest, tint: APP_TINTS[4] }); listed += rest; }
  const unknown = g.vram_used - listed;
  if (unknown > 32 * MiB) segs.push({ label: "driver, other users", size: unknown, tint: "#94a3b8", hatch: true });

  // --fit-target: the VRAM llama.cpp leaves free (the highest one asked by a running server)
  const fit = Math.max(0, ...live.servers.filter((s) => s.args.fit === "on" || s.args.fit === true)
    .map((s) => Number(s.args["fit-target"] ?? 1024) * MiB));
  const mark = fit ? `<span class="bar-mark" style="left:${(100 * (g.vram_total - fit)) / g.vram_total}%" title="--fit-target ${fit / MiB} MiB: llama.cpp keeps this much free"></span>` : "";

  const free = g.vram_total - g.vram_used;
  paint("#vram", `
    <div class="panel__head">
      <h2>${esc(g.name || g.card)}</h2>
      <span>${bytes(g.vram_used)} used · ${bytes(free)} free · ${bytes(g.vram_total)}</span>
    </div>
    <div class="bar-wrap">
      <div class="bar">${segs.map((s) => `<span class="bar__seg" style="--tint:${s.tint};flex:0 0 ${(100 * s.size) / g.vram_total}%" ${s.hatch ? "data-hatch" : ""} title="${esc(s.label)}: ${bytes(s.size)}"></span>`).join("")}</div>
      ${mark}
    </div>
    <ul class="legend">
      ${segs.map((s) => `<li><span class="dot" style="background:${s.tint}"></span>${esc(s.label)} <b>${bytes(s.size)}</b></li>`).join("")}
      <li><span class="dot" style="background:var(--raised);box-shadow:inset 0 0 0 1px var(--line)"></span>free <b>${bytes(free)}</b></li>
      ${fit ? `<li><span class="dot" style="background:var(--rose);width:3px"></span>--fit-target <b>${bytes(fit)}</b></li>` : ""}
    </ul>
    <div class="spark">
      ${spark("VRAM used", history.map((h) => h.vram), "%", "violet")}
      ${spark("GPU busy", history.map((h) => h.busy), "%", "sky")}
    </div>`);
}

function spark(label, vals, unit, tone) {
  const n = HISTORY - 1;
  if (vals.length < 2) vals = [];
  const pts = vals.map((v, i) => [(100 * (n - (vals.length - 1 - i))) / n, 40 - (40 * Math.min(100, v ?? 0)) / 100]);
  const line = pts.map((p, i) => `${i ? "L" : "M"}${p[0].toFixed(2)},${p[1].toFixed(2)}`).join("");
  const area = pts.length ? `${line}L${pts.at(-1)[0]},40L${pts[0][0]},40Z` : "";
  const now = vals.at(-1);
  return `<figure data-tone="${tone}">
    <figcaption><span>${label} · last 5 min</span><span>${now != null ? Math.round(now) + unit : "–"}</span></figcaption>
    <svg viewBox="0 0 100 40" preserveAspectRatio="none" aria-hidden="true"><path class="area" d="${area}"/><path class="line" d="${line}"/></svg>
  </figure>`;
}

// ---------- Servers ----------

const HIDDEN_ARGS = new Set(["host", "port", "model", "alias", "log-colors", "mmproj", "models-preset"]);

function chips(obj, from) {
  const entries = Object.entries(obj).filter(([k]) => !HIDDEN_ARGS.has(k));
  if (!entries.length) return `<p class="hint">Defaults only.</p>`;
  return `<div class="chips">${entries.map(([k, v]) =>
    `<span class="chip" ${from?.[k] ? 'data-from="preset"' : ""}><span>${esc(k)}</span>${v === true ? "on" : esc(v)}</span>`).join("")}</div>`;
}

function serverHtml(s, child = false) {
  const st = serverState(s);
  const key = `server:${s.pid}`;
  const model = serverModel(s);
  const p = s.props || {};
  const badges = [`<span class="badge" data-tone="${st.tone}"><span class="dot"></span>${st.label}</span>`];
  if (s.vram > 16 * MiB) badges.push(`<span class="badge" data-tone="violet">${bytes(s.vram)} VRAM</span>`);
  if (s.rss > 256 * MiB) badges.push(`<span class="badge" data-tone="slate">${bytes(s.rss)} RAM</span>`);
  if (s.cpu != null && s.cpu >= 5) badges.push(`<span class="badge" data-tone="amber">CPU ${Math.round(s.cpu)}%</span>`);
  const kids = live.servers.filter((x) => x.parent === s.pid);
  const loadedKids = kids.map((x) => x.props?.model_alias || x.args.alias).filter(Boolean);

  const facts = [
    ["Port", s.port ? `<a href="http://localhost:${s.port}" target="_blank" rel="noopener">${s.port}</a>` : "–"],
    ["PID", s.pid],
    ["Unit", s.unit ? `<code>${esc(s.unit)}</code>` : "–"],
    ["Up for", since(s.started)],
    ...(s.role === "router" ? [
      ["Models at once", numOr(p.max_instances)],
      ["Autoload", p.autoload ? "yes" : "no"],
    ] : [
      ["Model", model ? `<code>${esc(model.split("/").pop())}</code>` : "–"],
      ["Context", p.n_ctx ? `${tokens(p.n_ctx)} tokens${p.total_slots > 1 ? ` · ${numOr(p.total_slots)} slots` : ""}` : "–"],
      ["Quant", esc(p.model_ftype || "–")],
      ["Vision", p.modalities?.vision ? "yes" : "no"],
    ]),
    ["VRAM", bytes(s.vram)],
    ["Shared (GTT)", bytes(s.gtt)],
    ["RAM", bytes(s.rss)],
    ["CPU", s.cpu != null ? `${s.cpu}%` : "…"],
    ["Build", esc(p.build || "–")],
  ];

  let body = `<dl class="kv">${facts.map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join("")}</dl>`;
  if (s.api_error && !s.health) body += `<p class="error">API: ${esc(s.api_error)}</p>`;
  body += `<div class="section"><h3>Settings</h3>${chips(s.args)}</div>`;

  if (s.role === "router") {
    if (s.preset?.["*"]) body += `<div class="section"><h3>Preset for every model <small class="muted">[*]</small></h3>${chips(s.preset["*"])}</div>`;
    if (s.preset && canAct()) {
      const set = s.preset["*"]?.["fit-target"];
      body += `<div class="section"><h3>VRAM left free <small class="muted">--fit-target</small></h3>
        <form class="fit-form" data-fit="${s.port}">
          <label class="field"><input id="fit-${s.port}" type="number" min="0" step="256" value="${esc(set ?? 1024)}" aria-label="fit-target in MiB"><span>MiB</span></label>
          <button class="btn btn-small" type="submit">Apply</button>
          ${set != null ? `<button class="btn btn-small btn-ghost" type="button" data-fit-reset>Default (1024)</button>` : `<span class="muted">llama.cpp's default</span>`}
        </form>
        <p class="hint">--fit fills the VRAM but keeps this much free. Applying it unloads the loaded model and loads it again with the new value.</p></div>`;
    }
  } else {
    const caps = p.template_caps || {};
    const capList = [["tools", caps.supports_tools], ["parallel tool calls", caps.supports_parallel_tool_calls],
      ["system role", caps.supports_system_role], ["reasoning effort", caps.supports_reasoning_effort]];
    body += `<div class="section"><h3>Chat template</h3><div class="chips">${capList.map(([k, v]) =>
      `<span class="chip"><span>${k}</span>${v ? "yes" : "no"}</span>`).join("")}</div></div>`;
    if (s.sampling && Object.keys(s.sampling).length) {
      body += `<div class="section"><h3>Default sampling</h3><div class="chips">${Object.entries(s.sampling).map(([k, v]) =>
        `<span class="chip"><span>${esc(k)}</span>${typeof v === "number" ? +v.toFixed(3) : esc(v)}</span>`).join("")}</div></div>`;
    }
    if (s.slots) {
      body += `<div class="section"><h3>Slots</h3><div class="slots">${s.slots.map((x) =>
        `<span class="slot" data-tone="${x.busy ? "violet" : "slate"}">#${numOr(x.id)} ${x.busy ? "working" : "idle"}${x.prompt_tokens ? ` · ${tokens(x.prompt_tokens)} prompt tokens` : ""}${x.busy && x.decoded ? ` · ${numOr(x.decoded)} out` : ""}</span>`).join("")}</div></div>`;
    } else if (!p.is_sleeping && s.props) {
      body += `<p class="hint">Slots aren't polled: asking for them counts as activity and would keep this model from sleeping (<code>--sleep-idle-seconds ${esc(s.args["sleep-idle-seconds"])}</code>).</p>`;
    }
  }
  body += more(`${key}:cmd`, "Full command", `<pre>${esc(s.argv.join(" "))}</pre>`);

  return `
    <details class="repo${child ? " child" : ""}" data-key="${key}" ${open.has(key) ? "open" : ""}>
      <summary class="repo__head">
        <span class="dot" data-tone="${st.tone}"></span>
        <span class="repo__title">
          <span class="repo__name">${esc(serverName(s))}${s.port ? `<small>:${s.port}</small>` : ""}</span>
          <span class="repo__meta">
            ${s.role === "router"
              ? `<span>${plural((s.router_models || []).length, "model")}${loadedKids.length ? ` · loaded: ${esc(loadedKids.join(", "))}` : " · none loaded"}</span>`
              : `<code class="path">${esc(tilde(model) || "no model")}</code>${p.n_ctx ? `<span>${tokens(p.n_ctx)} ctx</span>` : ""}`}
            <span>up ${since(s.started)}</span>
          </span>
        </span>
        <span class="badges">${badges.join("")}</span>
        ${s.role === "router" ? routerModelsHtml(s) : ""}
      </summary>
      <div class="repo__body">${body}</div>
    </details>`;
}

// A router's models with their Load / Unload buttons: on the router's row itself, always shown
// (not in its folded details). Clicks on them don't fold the row (the handler preventDefaults).
function routerModelsHtml(s) {
  const rm = s.router_models || [];
  return `<div class="router-models router-models--head">${rm.map((m) => {
      const tone = m.status === "loaded" ? "emerald" : m.status === "loading" ? "amber" : m.failed ? "rose" : "slate";
      const btn = !canAct() ? "" : m.status === "loaded" || m.status === "loading"
        ? `<button class="btn btn-small" data-router="${s.port}" data-action="unload" data-model="${esc(m.id)}">Unload</button>`
        : `<button class="btn btn-small" data-router="${s.port}" data-action="load" data-model="${esc(m.id)}">Load</button>`;
      return `<div class="router-model"><span class="dot" data-tone="${tone}"></span><code>${esc(m.id)}</code><span class="muted">${esc(m.status || "?")}${m.failed ? " (failed)" : ""}</span>${btn}</div>`;
    }).join("") || `<p class="hint">None.</p>`}</div>`;
}

function unitHtml(u) {
  const key = `unit:${u.unit}`;
  const i = u.argv.findIndex((a) => a === "-m" || a === "--model");
  const model = i >= 0 ? u.argv[i + 1] : null;
  const portI = u.argv.findIndex((a) => a === "--port");
  const transient = u.file.includes("/transient/") || u.file.startsWith("/run/");
  return `
    <details class="repo" data-key="${esc(key)}" ${open.has(key) ? "open" : ""}>
      <summary class="repo__head">
        <span class="dot" data-tone="slate"></span>
        <span class="repo__title">
          <span class="repo__name">${esc(u.unit.replace(/\.service$/, ""))}${portI >= 0 ? `<small>:${esc(u.argv[portI + 1])}</small>` : ""}</span>
          <span class="repo__meta">${model ? `<code class="path">${esc(tilde(model))}</code>` : ""}<span>${esc(u.description)}</span></span>
        </span>
        <span class="badges"><span class="badge" data-tone="slate">${esc(u.state || "stopped")}</span></span>
      </summary>
      <div class="repo__body">
        <p class="hint">Not running. ${transient ? "Written by the script that starts it (it starts it again)." : `Start it with <code>systemctl --user start ${esc(u.unit)}</code>.`} Unit file: <code>${esc(tilde(u.file))}</code></p>
        <div class="section"><h3>Settings</h3>${chips(argsOf(u.argv))}</div>
        ${more(`${key}:cmd`, "Full command", `<pre>${esc(u.argv.join(" "))}</pre>`)}
      </div>
    </details>`;
}

// Same as the server's parse_args, for unit files
function argsOf(argv) {
  const out = {};
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("-")) continue;
    const next = argv[i + 1];
    if (next != null && (!next.startsWith("-") || /^-\d/.test(next))) { out[a.replace(/^-+/, "")] = next; i++; }
    else out[a.replace(/^-+/, "")] = true;
  }
  return out;
}

function drawServers() {
  const tops = live.servers.filter((s) => !s.parent).sort((a, b) => (a.port || 0) - (b.port || 0));
  const runningUnits = new Set(live.servers.map((s) => s.unit));
  const idle = live.units.filter((u) => !runningUnits.has(u.unit) && u.state !== "active");
  let html = "";
  for (const s of tops) {
    html += serverHtml(s);
    for (const c of live.servers.filter((x) => x.parent === s.pid)) html += serverHtml(c, true);
  }
  html += idle.map(unitHtml).join("");
  $("#servers-count").textContent = `${live.servers.filter((s) => !s.parent).length} running${idle.length ? ` · ${idle.length} stopped` : ""}`;
  paint("#servers", html ? `<div class="list">${html}</div>` : `<div class="empty">No llama-server running and no llama-server unit found.</div>`);
}

// ---------- Models ----------

const KINDS = { all: "All", llm: "LLMs", mmproj: "Vision projectors", other: "Other" };
const TYPE_TINTS = { F32: "#64748b", F16: "#94a3b8", BF16: "#94a3b8", Q8_0: "#0ea5e9", Q6_K: "#14b8a6", Q5_K: "#10b981", Q4_K: "#8b5cf6", Q3_K: "#d946ef", Q2_K: "#f43f5e", MXFP4: "#f59e0b" };

function modelHtml(m) {
  const key = `model:${m.path}`;
  const use = usage(m);
  const vram = loadedVram(m);
  const runningAs = use.running.length;
  const tone = runningAs ? "emerald" : use.presets.length || use.units.length ? "violet" : "slate";
  const badges = [];
  // Rounded: the exact number moves every sample, and each change redraws the list
  if (vram) badges.push(`<span class="badge" data-tone="emerald"><span class="dot"></span>In VRAM ${(vram / GiB).toFixed(1)} GiB</span>`);
  else if (use.running.some((r) => r.as === "mmproj")) badges.push(`<span class="badge" data-tone="emerald"><span class="dot"></span>Loaded</span>`);
  for (const p of use.presets) badges.push(`<span class="badge" data-tone="violet">${esc(p.id)}</span>`);
  if (m.kind === "mmproj") badges.push(`<span class="badge" data-tone="sky">vision</span>`);
  if (m.kind === "broken") badges.push(`<span class="badge" data-tone="rose">unreadable</span>`);
  badges.push(`<span class="badge" data-tone="slate">${bytes(m.size)}</span>`);

  return `
    <details class="repo" data-key="${esc(key)}" ${open.has(key) ? "open" : ""}>
      <summary class="repo__head">
        <span class="dot" data-tone="${tone}"></span>
        <span class="repo__title">
          <span class="repo__name">${esc(m.name)}${m.size_label ? `<small>${esc(m.size_label)}</small>` : ""}</span>
          <span class="repo__meta">
            <code class="path">${esc(m.file)}</code>
            ${m.arch ? `<span>${esc(m.arch)}</span>` : ""}${m.quant ? `<span>${esc(m.quant)}</span>` : ""}
            ${m.context_length ? `<span>${tokens(m.context_length)} ctx</span>` : ""}
          </span>
        </span>
        <span class="badges">${badges.join("")}</span>
      </summary>
      ${open.has(key) ? `<div class="repo__body">${modelBody(m, use)}</div>` : ""}
    </details>`;
}

function modelBody(m, use) {
  if (m.kind === "broken") return `<p class="error">${esc(m.error)}</p><p class="hint"><code>${esc(m.path)}</code></p>`;
  const bpw = m.params ? (m.size * 8) / m.params : null;
  const facts = [
    ["Parameters", count(m.params)],
    ["Quantization", `${esc(m.quant || "–")}${bpw ? ` · ${bpw.toFixed(2)} bits/weight` : ""}`],
    ["File size", bytes(m.size)],
    ["Architecture", `<code>${esc(m.arch)}</code>`],
    ["Trained context", m.context_length ? `${tokens(m.context_length)} tokens` : "–"],
    ["Layers", numOr(m.layers)],
    ["Embedding", numOr(m.embedding)],
    ["Feed forward", layers(m.feed_forward)],
    ["Heads / KV heads", m.heads != null ? `${layers(m.heads)} / ${layers(m.kv_heads)}` : "–"],
    ["Head size", numOr(m.key_length)],
    ...(m.experts ? [["Experts", `${numOr(m.experts_used, "?")} active of ${numOr(m.experts)}`]] : []),
    ...(m.sliding_window ? [["Sliding window", `${tokens(m.sliding_window)} tokens`]] : []),
    ["Vocabulary", m.vocab ? `${numOr(m.vocab)} (${esc(m.tokenizer)})` : "–"],
    ...(m.rope_base ? [["RoPE base", numOr(m.rope_base)]] : []),
    ["Licence", esc(m.license || "–")],
    ...(m.author ? [["Author", esc(m.author)]] : []),
    ...(m.quantized_by ? [["Quantized by", esc(m.quantized_by)]] : []),
    ...(m.base_model ? [["Base model", /^https:\/\//i.test(m.base_model_repo || "") ? `<a href="${esc(m.base_model_repo)}" target="_blank" rel="noopener">${esc(m.base_model)}</a>` : esc(m.base_model)]] : []),
    ["Modified", new Date(m.mtime * 1000).toLocaleDateString()],
    ["Tensors", `${numOr(m.tensors)} · GGUF v${numOr(m.gguf_version)}`],
  ];
  let html = `<dl class="kv">${facts.map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join("")}</dl>`;

  // Where it's used, and with which settings
  const parts = [];
  for (const { s, as } of use.running) {
    parts.push(`<div><p class="hint"><b>Running</b> in ${esc(serverName(s))}${s.port ? ` (:${s.port})` : ""}${as === "mmproj" ? " as its vision projector" : ""}, up ${since(s.started).replace(/ \d+ (s|min)$/, "")}</p>${chips(s.args)}</div>`);
  }
  for (const p of use.presets) {
    parts.push(`<div><p class="hint"><b>Router preset</b> <code>${esc(p.id)}</code> on ${esc(serverName(p.router))} (:${p.router.port}). Outlined: set for this model, the rest comes from <code>[*]</code>.</p>${chips(p.settings, p.own)}</div>`);
  }
  for (const u of use.units) {
    parts.push(`<div><p class="hint"><b>Unit</b> <code>${esc(u.unit)}</code> (${esc(u.state || "stopped")})</p>${chips(argsOf(u.argv))}</div>`);
  }
  html += `<div class="section"><h3>Used by</h3>${parts.length ? `<div style="display:grid;gap:10px">${parts.join("")}</div>` : `<p class="hint">Nothing that runs now or is set up (no router preset, no llama-server unit).</p>`}</div>`;

  if (m.kind === "llm") {
    html += `<div class="section"><h3>Chat template</h3><div class="chips">
      <span class="chip"><span>present</span>${m.chat_template ? "yes" : "no"}</span>
      <span class="chip"><span>mentions tools</span>${m.tools_in_template ? "yes" : "no"}</span>
      <span class="chip"><span>thinking</span>${m.thinking_in_template ? "yes" : "no"}</span></div></div>`;
  }

  const total = Object.values(m.tensor_types || {}).reduce((a, b) => a + b, 0);
  if (total) {
    const types = Object.entries(m.tensor_types);
    html += `<div class="section"><h3>Weights by type</h3>
      <div class="mix">${types.map(([t, n]) => `<span style="flex:0 0 ${(100 * n) / total}%;background:${TYPE_TINTS[t] || "#a8a29e"}" title="${esc(t)}: ${count(n)}"></span>`).join("")}</div>
      <ul class="legend" style="margin-top:4px">${types.map(([t, n]) => `<li><span class="dot" style="background:${TYPE_TINTS[t] || "#a8a29e"}"></span>${esc(t)} <b>${n / total < 0.001 ? "<0.1" : ((100 * n) / total).toFixed(1)}%</b></li>`).join("")}</ul></div>`;
  }

  const where = [`<code>${esc(m.path)}</code>`, ...(m.links || []).map((l) => `<code>${esc(l)}</code> (link)`)];
  html += `<div class="section"><h3>Files</h3><p class="hint">${where.join("<br>")}</p></div>`;
  const key = `model:${m.path}`;
  if (m.chat_template) html += more(`${key}:tpl`, "Chat template", `<pre>${esc(m.chat_template)}</pre>`);
  const meta = Object.entries(m.meta || {});
  html += more(`${key}:meta`, `All metadata (${meta.length})`, `<pre>${meta.map(([k, v]) =>
    `${esc(k)} = ${esc(typeof v === "object" ? (v.array_len != null ? `[${v.array_len} values]` : JSON.stringify(v.array ?? v)) : v)}`).join("\n")}</pre>`);
  return html;
}

function drawModels() {
  if (!models) return;
  const kinds = Object.entries(KINDS).filter(([k]) => k === "all" || models.models.some((m) => m.kind === k || (k === "other" && m.kind === "broken")));
  paint("#kinds", kinds.map(([k, label]) => `<button type="button" data-kind="${k}" aria-pressed="${kind === k}">${label}</button>`).join(""));

  const q = query.toLowerCase();
  const shown = models.models.filter((m) =>
    (kind === "all" || m.kind === kind || (kind === "other" && m.kind === "broken")) &&
    (!q || [m.name, m.file, m.arch, m.quant, m.size_label, m.path].some((v) => String(v || "").toLowerCase().includes(q))));
  const total = models.models.reduce((a, m) => a + m.size, 0);
  $("#models-count").textContent = `${models.models.length} files · ${bytes(total)} on disk`;

  // Grouped by folder, loaded ones first
  const groups = {};
  for (const m of shown) (groups[m.path.replace(/\/[^/]+$/, "")] ||= []).push(m);
  // Folders with a model in use first (the llama ones), then by name
  const inUse = (list) => list.some((m) => { const u = usage(m); return u.running.length || u.presets.length || u.units.length; });
  const html = Object.entries(groups).sort(([a, la], [b, lb]) => inUse(lb) - inUse(la) || a.localeCompare(b)).map(([dir, list]) => {
    list.sort((a, b) => (loadedVram(b) > 0) - (loadedVram(a) > 0) || (a.kind !== "llm") - (b.kind !== "llm") || a.name.localeCompare(b.name));
    return `<section class="group"><h3 class="group__title">${esc(tilde(dir))}<small>${plural(list.length, "file")}</small></h3>
      <div class="list">${list.map(modelHtml).join("")}</div></section>`;
  }).join("");
  paint("#models", html || `<div class="empty">No model matches.</div>`);
}

// ---------- Every GPU user ----------

function drawGpuProcs() {
  const rows = live.gpu_procs.slice(0, 14);
  paint("#gpu-procs", `<div class="list gpu-table"><table>
    <thead><tr><th>Process</th><th>VRAM</th><th>GTT</th><th>Unit</th><th>Command</th></tr></thead>
    <tbody>${rows.map((p) => `<tr class="${p.llama ? "is-llama" : ""}">
      <td>${esc(p.name)} <span class="muted">${p.pid}</span></td>
      <td class="num">${bytes(p.vram)}</td><td class="num">${bytes(p.gtt)}</td>
      <td class="muted">${esc((p.unit || "").replace(/\.(service|scope)$/, ""))}</td>
      <td class="cmd" title="${esc(p.cmd)}">${esc(p.cmd)}</td></tr>`).join("")}</tbody>
  </table>${live.gpu_procs.length > rows.length ? `<p class="hint">${live.gpu_procs.length - rows.length} more under 1 MiB…</p>` : ""}
  <p class="hint" style="margin:6px 0 4px">From each process's DRM fdinfo: only my own processes can be read, the rest is “driver, other users” in the bar.</p></div>`);
}

// ---------- Loading ----------

async function getJson(url, opts) {
  const res = await fetch(url, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

async function tick() {
  if (paused || document.hidden) return;
  try {
    live = await getJson("api/live");
    const g = live.gpus[0];
    if (g) history.push({ t: live.time, vram: pct(g.vram_used, g.vram_total), busy: g.busy });
    if (history.length > HISTORY) history.shift();
    drawStats();
    drawVram();
    drawServers();
    drawModels(); // its "In VRAM" badges follow the servers
    drawGpuProcs();
    drawDownloads();
    // Read-only visitors (through the hub, not signed in): no Add model / Rescan
    $("#add-model").hidden = $("#rescan").hidden = !canAct();
    if (!canAct()) $("#add-form").hidden = true;
    $("#info").textContent = `Updated ${new Date(live.time * 1000).toLocaleTimeString()}${models ? ` · models read from ${models.roots.map(tilde).join(", ")}` : ""}`;
  } catch (e) {
    $("#info").textContent = `Can't reach the server: ${e.message}`;
  }
}

async function loadModels(refresh = false) {
  $("#rescan").disabled = true;
  try {
    models = await getJson(`api/models${refresh ? "?refresh=1" : ""}`);
    drawModels();
    if (refresh) toast(`${plural(models.models.length, "model file")} found`);
  } catch (e) {
    $("#models").innerHTML = `<p class="error">Couldn't read the models: ${esc(e.message)}</p>`;
  } finally {
    $("#rescan").disabled = false;
  }
}

// ---------- Events ----------

// Open / close: remember it, and draw a model's details when it opens
document.addEventListener("toggle", (e) => {
  const el = e.target;
  const key = el.dataset?.key;
  // Rows drawn already open fire "toggle" too: only act on a real change
  if (!el.matches?.("details") || !key || el.open === open.has(key)) return;
  if (el.open) open.add(key); else open.delete(key);
  if (key.startsWith("model:") && el.matches(".repo")) { drawn["#models"] = null; drawModels(); }
}, true);

document.addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-router]");
  if (!btn) return;
  e.preventDefault();
  btn.disabled = true;
  const { action, model } = btn.dataset;
  try {
    await getJson("api/router", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action, model, port: Number(btn.dataset.router) }),
    });
    toast(action === "load" ? `Loading ${model}…` : `Unloaded ${model}`);
  } catch (err) {
    toast(`${action === "load" ? "Load" : "Unload"} failed: ${err.message}`);
  }
  tick();
});

// A router's --fit-target: Apply sends the field, Default removes it from the preset
async function setFit(form, mib) {
  const port = Number(form.dataset.fit);
  form.querySelectorAll("button").forEach((b) => (b.disabled = true));
  try {
    const res = await getJson("api/router/fit-target", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ port, mib }),
    });
    const what = mib == null ? "back to the default (1024 MiB)" : `${mib} MiB`;
    toast(`fit-target ${what}${res.reloaded?.length ? `: reloading ${res.reloaded.join(", ")}…` : ""}`);
  } catch (err) {
    toast(`fit-target failed: ${err.message}`);
  }
  document.activeElement?.blur();
  tick();
}

document.addEventListener("submit", (e) => {
  const form = e.target.closest("[data-fit]");
  if (!form) return;
  e.preventDefault();
  const mib = Number(form.querySelector("input").value);
  if (!Number.isInteger(mib) || mib < 0) return toast("fit-target is a whole number of MiB");
  setFit(form, mib);
});

document.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-fit-reset]");
  if (btn) setFit(btn.closest("[data-fit]"), null);
});

// ---------- Add model ----------

const finished = new Set(); // downloads already seen done: the models are rescanned once each

function drawDownloads() {
  $("#add-dest").textContent = live.download_folder ? `into ${tilde(live.download_folder)}` : "";
  const list = live.downloads || [];
  if (list.some((d) => d.state === "done" && !finished.has(d.id))) {
    list.filter((d) => d.state === "done").forEach((d) => finished.add(d.id));
    loadModels();
  }
  paint("#downloads", list.length ? `<div class="downloads">${list.map((d) => {
    const p = d.total ? Math.min(100, (100 * d.done) / d.total) : null;
    const tone = { done: "emerald", failed: "rose", cancelled: "slate" }[d.state] || "sky";
    const parts = d.files.length > 1 ? ` <span class="muted">part ${d.files.indexOf(d.file) + 1} of ${d.files.length}</span>` : "";
    const left = d.speed && d.total ? ` · ${Math.ceil((d.total - d.done) / d.speed / 60)} min left` : "";
    const info = {
      waiting: "Starting…",
      downloading: `${bytes(d.done)}${d.total ? ` of ${bytes(d.total)}` : ""}${d.speed ? ` · ${bytes(d.speed)}/s` : ""}${left}`,
      done: `Done · ${bytes(d.done)}`,
      failed: d.error || "Failed",
      cancelled: "Stopped: give the link again to resume",
    }[d.state];
    const active = d.state === "waiting" || d.state === "downloading";
    return `<div class="download" data-tone="${tone}">
      <div class="download__head"><code>${esc(d.file)}</code>${parts}
        ${canAct() ? `<button class="btn btn-small ${active ? "" : "btn-ghost"}" type="button" data-cancel="${d.id}">${active ? "Stop" : "Clear"}</button>` : ""}</div>
      <div class="download__bar"><span style="width:${p ?? (d.state === "done" ? 100 : 0)}%"></span></div>
      <p class="${d.state === "failed" ? "error" : "hint"}">${esc(info)}${p != null && active ? ` · ${Math.floor(p)}%` : ""}</p>
    </div>`;
  }).join("")}</div>` : "");
}

$("#add-model").addEventListener("click", () => {
  const form = $("#add-form");
  form.hidden = !form.hidden;
  $("#add-model").setAttribute("aria-expanded", String(!form.hidden));
  if (!form.hidden) $("#add-url").focus();
});

$("#add-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = e.submitter;
  btn.disabled = true;
  try {
    await getJson("api/download", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: $("#add-url").value }),
    });
    $("#add-url").value = "";
    toast("Download started");
  } catch (err) {
    toast(`Can't download: ${err.message}`);
  }
  btn.disabled = false;
  tick();
});

document.addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-cancel]");
  if (!btn) return;
  btn.disabled = true;
  try {
    await getJson("api/download", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cancel: Number(btn.dataset.cancel) }),
    });
  } catch (err) {
    toast(err.message);
  }
  tick();
});

$("#kinds").addEventListener("click", (e) => {
  const b = e.target.closest("[data-kind]");
  if (!b) return;
  kind = b.dataset.kind;
  try { localStorage.setItem("llama-monitor-kind", kind); } catch {}
  drawModels();
});

$("#search").addEventListener("input", (e) => { query = e.target.value; drawModels(); });
$("#rescan").addEventListener("click", () => loadModels(true));

$("#pause").addEventListener("click", () => {
  paused = !paused;
  $("#pause").setAttribute("aria-pressed", paused);
  $("#pause-label").textContent = paused ? "Paused" : "Live";
  if (!paused) tick();
});
document.addEventListener("visibilitychange", () => { if (!document.hidden) tick(); });

const root = document.documentElement;
const themeBtn = $("#theme-toggle");
const paintTheme = () => (themeBtn.textContent = root.dataset.theme === "dark" ? "☀ Light" : "☾ Dark");
themeBtn.addEventListener("click", () => {
  root.dataset.theme = root.dataset.theme === "dark" ? "light" : "dark";
  try { localStorage.setItem("theme", root.dataset.theme); } catch {}
  paintTheme();
});
paintTheme();

try { kind = localStorage.getItem("llama-monitor-kind") || "all"; } catch {}
loadModels().then(tick);
setInterval(tick, LIVE_EVERY);
setInterval(() => { if (!paused && !document.hidden) loadModels(); }, MODELS_EVERY);
