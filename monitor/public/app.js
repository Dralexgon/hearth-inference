// Models monitor: draws /api/live (GPU, llama-swap, processes) every 2 s and /api/files (model files).
// A section is redrawn only when its data changed, so open rows, logs and focus stay put.

const $ = (id) => document.getElementById(id);
const state = {
  live: null, files: null, access: { full: false, act: false },
  paused: false, modelKind: "all", modelCensor: "all", fileKind: "all", search: "",
  open: new Set(), logs: {}, drawn: {}, req: null, reqs: {},
};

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

$("sign-out").addEventListener("click", async () => {
  try {
    const res = await fetch("/api/auth/logout", { method: "POST" });
    if (!res.ok) throw new Error(`the portal answered ${res.status}`);
    location.reload();
  } catch (e) { toast(`Can't sign out: ${e.message}`, true); }
});

// The menu closes on a click outside it, and on Escape
document.addEventListener("click", (e) => { if ($("account").open && !$("account").contains(e.target)) $("account").open = false; });
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && $("account").open) {
    $("account").open = false;
    $("account").querySelector("summary").focus();
  }
});

async function refresh() {
  try {
    const data = await api("api/live");
    state.live = data;
    state.access = data.access;
    $("alert").hidden = true;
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
    drawFiles(true);
  } catch (e) { toast(e.message, true); }
}

// Draws a section only when what it shows changed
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
  drawBay();
  drawModels();
  once("requests", [swap.activity, state.req, !!state.reqs[state.req], state.access.full], drawRequests);
  once("outside", [l.outside.map((p) => [p.pid, Math.round(p.vram / 2 ** 24), p.props]), l.units], drawOutside);
  once("gpu", l.gpu_procs.map((p) => [p.pid, Math.round(p.vram / 2 ** 22), p.role]), drawGpuProcs);
  once("downloads", l.downloads, drawDownloads);
  if (state.files) drawFiles();
  $("info").textContent = `Updated ${new Date(l.time * 1000).toLocaleTimeString()}`;
}

// ---------- The GPU bay ----------

function holders() {
  const l = state.live;
  const g = l.gpus[0];
  const segs = [];
  let accounted = 0;
  for (const m of l.swap.models) {
    if (m.state === "stopped") continue;
    const vram = m.process?.vram || 0;
    accounted += vram;
    segs.push({ role: m.kind === "image" ? "image" : "text", name: m.name, vram, loading: m.state === "starting" });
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

function drawBay() {
  const l = state.live;
  const g = l.gpus[0];
  const swap = l.swap;
  const loaded = swap.models.filter((m) => m.state !== "stopped");
  const sig = {
    g: g && [Math.round(g.vram_used / 2 ** 24), g.busy, Math.round(g.power || 0), Math.round(Object.values(g.temps || {})[0] || 0)],
    loaded: loaded.map((m) => [m.id, m.state, m.in_use, Math.round(m.process?.vram / 2 ** 24 || 0), m.unload_at && Math.round((m.unload_at - l.time) / 30)]),
    q: swap.inflight.map((r) => [r.id, r.phase, Math.round(r.elapsed || 0)]),
    o: l.outside.map((p) => [p.pid, Math.round(p.vram / 2 ** 24)]),
    ram: Math.round((l.ram.total - l.ram.available) / 2 ** 26), act: state.access.act,
  };
  once("bay", sig, () => {
    if (!g) { $("bay").innerHTML = `<p class="now__empty">No AMD GPU found in /sys/class/drm.</p>`; return; }
    const total = g.vram_total;
    const segs = holders();
    const bar = segs.map((s) => {
      const pct = (s.vram / total) * 100;
      const label = pct > 9 ? `<b>${esc(s.name)}</b><small>${gib(s.vram)} GiB</small>` : "";
      return `<div class="seg${s.loading ? " loading" : ""}" data-role="${s.role}" style="flex:0 0 ${pct.toFixed(2)}%" title="${esc(`${s.name}: ${bytes(s.vram)}${s.title ? `\n${s.title}` : ""}`)}">${label}</div>`;
    }).join("");
    const roles = [...new Set(segs.map((s) => s.role))];
    const names = { text: "Text model", image: "Image model", outside: "Outside llama-swap", desktop: "Desktop and apps", driver: "Driver, other users" };
    const legend = roles.map((r) => `<span data-role="${r}"><i></i>${names[r]}</span>`).join("") + `<span>Free: ${gib(total - g.vram_used)} GiB</span>`;

    let now;
    if (!loaded.length) {
      now = `<div class="now"><div><div class="now__name">Nothing loaded</div><div class="now__line">The next request loads its model.</div></div></div>`;
    } else {
      now = loaded.map((m) => {
        const users = swap.inflight.filter((r) => r.model === m.id).map((r) => r.client);
        let line;
        if (m.state === "starting") line = "Loading…";
        else if (m.state === "stopping") line = "Unloading…";
        else if (users.length) line = `In use by ${[...new Set(users)].join(", ")}`;
        else if (m.unload_at) line = `Idle, unloads in ${duration(m.unload_at - l.time)}`;
        else line = m.state;
        const since = m.ready_since ? `Loaded ${ago(m.ready_since)}. ` : "";
        const btn = state.access.act ? `<button class="btn btn-danger btn-small" data-unload="${esc(m.id)}">Unload</button>` : "";
        return `<div class="now"><div><div class="now__name">${esc(m.name)}<small>${m.kind === "image" ? "image model" : "text model"}</small></div>
          <div class="now__line">${esc(since)}${esc(line)}</div></div>${btn}</div>`;
      }).join("");
    }

    const queue = swap.inflight.length ? `<ul class="queue">${swap.inflight.map((r) => {
      const phase = { answering: "answering", running: "working", waiting: "waiting for the GPU" }[r.phase] || r.phase;
      const model = swap.models.find((m) => m.id === r.model)?.name || r.model;
      const cancel = state.access.act ? `<button class="btn btn-ghost btn-small" data-cancel="${esc(r.id)}" title="Cut this request">Cancel</button>` : "<span></span>";
      return `<li><span class="who">${esc(r.client)}</span><span class="what">${esc(action(r.path))} with ${esc(model)}, ${esc(phase)}</span><span class="time">${duration(r.elapsed)}</span>${cancel}</li>`;
    }).join("")}</ul>` : "";

    const temp = g.temps && (g.temps.junction ?? g.temps.edge ?? Object.values(g.temps)[0]);
    const vitals = [
      g.busy != null && `GPU <b>${g.busy} %</b>`,
      temp != null && `<b>${Math.round(temp)} °C</b>`,
      g.power != null && `<b>${Math.round(g.power)} W</b>${g.power_cap ? ` of ${Math.round(g.power_cap)}` : ""}`,
      g.gtt_used != null && `Shared memory <b>${gib(g.gtt_used)}</b> GiB`,
      l.ram.total && `RAM <b>${gib(l.ram.total - l.ram.available)}</b> of ${gib(l.ram.total)} GiB`,
    ].filter(Boolean).map((v) => `<span>${v}</span>`).join("");

    $("bay").innerHTML = `
      <div class="bay__top"><span class="bay__gpu">${esc(g.name || g.card)}</span>
        <span class="bay__total"><b>${gib(g.vram_used)}</b> of ${gib(total)} GiB used</span></div>
      <div class="bar" role="img" aria-label="${esc(segs.map((s) => `${s.name} ${gib(s.vram)} GiB`).join(", "))}">${bar}</div>
      <div class="legend">${legend}</div>
      ${now}${queue}
      <div class="vitals">${vitals}</div>`;
  });
}

// ---------- llama-swap's models ----------

const STATE_TEXT = { ready: "Loaded", starting: "Loading", stopping: "Unloading", stopped: "Not loaded", shutdown: "Shut down" };

// Uncensored (abliterated, heretic…) models and files, told apart by their name
const UNCENSORED = /uncensor|abliterat|heretic|unfilter|nsfw/i;
const isUncensored = (m) => [m.name, m.id, ...(m.files || [])].some((v) => v && UNCENSORED.test(v));

function fileSize(path) {
  const f = state.files?.files.find((f) => f.path === path || f.links.includes(path));
  return f?.size;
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
    .sort((a, b) => (order[a.state] ?? 3) - (order[b.state] ?? 3) || a.kind.localeCompare(b.kind)
      || isUncensored(b) - isUncensored(a) || a.name.localeCompare(b.name));
  $("models-count").textContent = `${l.swap.models.filter((m) => m.state !== "stopped").length} loaded of ${l.swap.models.length}`;
  const sig = [models.map((m) => [m.id, m.state, m.in_use, m.missing?.length, Math.round(m.process?.vram / 2 ** 24 || 0), m.process?.cpu > 5]),
    [...state.open].filter((k) => k.startsWith("m:")), state.logs, !!state.files, state.access.act];
  once("models", sig, () => {
    if (!models.length) {
      $("models").innerHTML = `<p class="empty">${l.swap.running ? "No model of this kind in llama-swap's config (config/models.yaml in ~/dev/ai/hearth-inference)." : "llama-swap is not running."}</p>`;
      return;
    }
    $("models").innerHTML = models.map((m) => {
      const key = `m:${m.id}`;
      const open = state.open.has(key);
      const disk = m.files.reduce((s, f) => s + (fileSize(f) || 0), 0);
      // A request for a model that isn't loaded yet waits for the GPU: amber, not the busy green
      const waiting = m.in_use && m.state !== "ready";
      const dot = waiting ? "starting" : m.in_use ? "busy" : m.state;
      const side = m.process ? `${gib(m.process.vram)} GiB in VRAM` : disk ? `${gib(disk)} GiB on disk` : "";
      const btn = !state.access.act ? "" : m.state === "stopped"
        ? `<button class="btn btn-small" data-load="${esc(m.id)}">Load</button>`
        : `<button class="btn btn-small" data-unload="${esc(m.id)}">Unload</button>`;
      let body = "";
      if (open) {
        const p = m.process;
        body = `<div class="row__body">
          ${facts([
            ["State", esc(m.in_use ? "Answering a request" : STATE_TEXT[m.state] || m.state)],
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
          <ul class="paths">${m.files.map((f) => `<li><code>${esc(home(f))}</code> <span class="muted">${m.missing?.includes(f) ? "not on disk" : fileSize(f) ? esc(bytes(fileSize(f))) : ""}</span></li>`).join("") || "<li>?</li>"}</ul>
          ${m.argv.length ? `<h3>Command</h3><code class="cmd">${esc(home(m.argv.join(" ")))}</code>` : ""}
          ${state.access.full ? `<h3>Log</h3>${state.logs[m.id] != null
            ? `<pre class="log">${esc(state.logs[m.id] || "(empty: the model hasn't run since llama-swap started)")}</pre>
               <button class="btn btn-small" data-log="${esc(m.id)}" style="margin-top:6px">Read again</button>`
            : `<button class="btn btn-small" data-log="${esc(m.id)}">Show the log</button>`}` : ""}
        </div>`;
      }
      return `<div class="row" data-tint="${m.kind === "image" ? "sky" : "violet"}">
        <div class="row__head"><span class="dot" data-state="${esc(dot)}" title="${esc(STATE_TEXT[m.state] || m.state)}"></span>
          <button class="row__title" type="button" data-toggle="${esc(key)}" aria-expanded="${open}">
            <b>${esc(m.name)}</b> ${tag(m.kind === "image" ? "image" : "text", m.kind === "image" ? "sky" : "violet")}${isUncensored(m) ? tag("uncensored", "rose") : ""}${m.missing?.length ? tag("file missing", "amber") : ""}
            <small>${esc(m.id)}</small></button>
          <span class="row__side">${esc(waiting && m.state === "stopped" ? "Waiting for the GPU" : STATE_TEXT[m.state] || m.state)}${side ? `<br>${esc(side)}` : ""}</span>
          <span class="row__actions">${btn}</span></div>${body}</div>`;
    }).join("");
    for (const pre of $("models").querySelectorAll("pre.log")) pre.scrollTop = pre.scrollHeight;
  });
}

// ---------- Last requests ----------

function when(t) {
  if (!t) return "?";
  const d = new Date(t * 1000);
  const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return d.toDateString() === new Date().toDateString() ? time
    : `${d.toLocaleDateString([], { day: "numeric", month: "short" })} ${time}`;
}

function requestDetail(a) {
  const r = state.reqs[a.key];
  if (!r) return `<p class="empty">Loading…</p>`;
  if (r.error) return `<p class="empty">${esc(r.error)}</p>`;
  const t = (k) => (r[k] > 0 ? r[k] : null);
  const headers = (h) => h ? `<table class="meta">${Object.entries(h).map(([k, v]) =>
    `<tr><td>${esc(k)}</td><td>${esc(v)}</td></tr>`).join("")}</table>` : "";
  const body = (title, text) => text == null ? "" : `<h3>${title}</h3><pre class="log">${esc(text)}</pre>`;
  return `${facts([
    ["When", esc(new Date(r.time * 1000).toLocaleString())], ["App", esc(r.who)], ["User-Agent", esc(r.user_agent)],
    ["From", esc(r.src)], ["Path", esc(r.path)], ["Status", esc(r.status)],
    ["Took", esc(duration((r.duration_ms || 0) / 1000))], ["Tokens in", esc(t("input_tokens"))],
    ["Cached", esc(t("cache_tokens"))], ["Tokens out", esc(t("output_tokens"))],
    ["Prompt speed", t("prompt_per_second") && esc(`${r.prompt_per_second.toFixed(0)} tok/s`)],
    ["Speed", t("tokens_per_second") && esc(`${r.tokens_per_second.toFixed(1)} tok/s`)],
    ["Drafted", t("draft_tokens") && esc(`${r.draft_acc_tokens} / ${r.draft_tokens} accepted`)],
    ["llama-swap id", esc(r.swap_id)],
  ])}
  ${r.has_capture ? `<h3>Request headers</h3>${headers(r.req_headers)}${body("Request", r.req_body)}
    <h3>Response headers</h3>${headers(r.resp_headers)}${body("Response", r.resp_body)}`
    : `<p class="hint">llama-swap kept no capture of this one (too big for its capture buffer), only its numbers.</p>`}`;
}

function drawRequests() {
  const rows = state.live.swap.activity;
  const saved = state.live.swap.history;
  $("requests-count").textContent = saved ? `${saved} saved` : "";
  if (!rows.length) { $("requests").innerHTML = `<p class="empty">No request yet.</p>`; return; }
  const name = (id) => state.live.swap.models.find((m) => m.id === id)?.name || id;
  $("requests").innerHTML = `<table class="list"><thead><tr><th>When</th><th>Who</th><th>Model</th><th>What</th>
    <th class="num">Took</th><th class="num">Tokens out</th><th class="num">Speed</th></tr></thead><tbody>
    ${rows.map((a) => {
      const ok = a.status >= 200 && a.status < 300;
      const t = a.tokens || {};
      const open = state.req === a.key;
      const first = state.access.full
        ? `<button class="req-btn" type="button" data-req="${a.key}" aria-expanded="${open}">${esc(when(a.time))}</button>`
        : esc(when(a.time));
      return `<tr${open ? ' class="open"' : ""}><td>${first}</td>
        <td>${esc(a.who || "?")}</td>
        <td>${esc(name(a.model))}</td>
        <td>${esc(action(a.path))}${ok ? "" : ` ${tag(a.status === 502 ? "cut" : `error ${a.status}`, "rose")}`}</td>
        <td class="num">${esc(duration((a.duration || 0) / 1000))}</td>
        <td class="num">${t.output_tokens > 0 ? esc(t.output_tokens) : ""}</td>
        <td class="num">${t.tokens_per_second > 0 ? esc(`${t.tokens_per_second.toFixed(0)} tok/s`) : ""}</td></tr>
        ${open ? `<tr class="req-detail"><td colspan="7">${requestDetail(a)}</td></tr>` : ""}`;
    }).join("")}</tbody></table>`;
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

function drawFiles(force = false) {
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
  $("files-count").textContent = `${data.files.length} files, ${gib(total)} GiB`;
  const sig = [force && Date.now(), files.map((f) => f.path), q, [...state.open].filter((k) => k.startsWith("f:")),
    data.files.map(usedBy).flat().map((u) => u.text + u.tone)];
  once("files", sig, () => {
    if (!files.length) {
      $("files").innerHTML = `<p class="empty">${data.files.length ? "No file matches." : `No model file yet. Add one, or put .gguf files under ${esc(home(data.roots.llm[0]))}.`}</p>`;
      return;
    }
    $("files").innerHTML = files.map((f) => {
      const key = `f:${f.path}`;
      const open = state.open.has(key);
      const tags = [tag(KIND_LABEL[f.kind] || f.kind, f.kind === "lora" ? "amber" : "")];
      if (f.family) tags.push(tag(f.family, "sky"));
      if (f.quant) tags.push(tag(f.quant));
      if (UNCENSORED.test(f.file)) tags.push(tag("uncensored", "rose"));
      if (f.broken) tags.push(tag("unreadable", "rose"));
      const used = usedBy(f).map((u) => tag(u.text, u.tone)).join("");
      return `<div class="row">
        <div class="row__head"><span></span>
          <button class="row__title" type="button" data-toggle="${esc(key)}" aria-expanded="${open}">
            <b>${esc(f.name)}</b> ${tags.join("")}<small>${esc(f.file)}</small></button>
          <span class="row__side">${esc(bytes(f.size))}${f.params ? `<br>${esc(count(f.params))} params` : ""}</span>
          <span class="row__actions">${used}</span></div>
        ${open ? fileBody(f) : ""}</div>`;
    }).join("");
  });
}

function fileBody(f) {
  if (f.broken) return `<div class="row__body"><p>Can't read this file: ${esc(f.broken)}</p><code>${esc(home(f.path))}</code></div>`;
  const pairs = [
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
  const shown = (v) => typeof v === "object" ? (v.array_len != null ? `[${v.array_len} items]` : JSON.stringify(v.array ?? v).slice(0, 300)) : String(v).slice(0, 600);
  return `<div class="row__body">
    ${facts(pairs)}
    ${types.length ? `<h3>Weights by type</h3><p style="margin:0">${types.map(([t, n]) => tag(`${t} ${Math.round((n / totalT) * 100)} %`)).join("")}</p>` : ""}
    <h3>Where</h3><ul class="paths"><li><code>${esc(home(f.path))}</code></li>${f.links.map((p) => `<li><code>${esc(home(p))}</code> (link)</li>`).join("")}</ul>
    ${f.repo ? `<p><a href="${esc(f.repo)}" rel="noreferrer noopener" target="_blank">Source repository</a></p>` : ""}
    ${f.chat_template ? `<details class="more"><summary>Chat template</summary><pre class="log">${esc(f.chat_template)}</pre></details>` : ""}
    ${meta.length ? `<details class="more"><summary>All metadata (${meta.length})</summary><table class="meta">${meta.map(([k, v]) => `<tr><td>${esc(k)}</td><td>${esc(shown(v))}</td></tr>`).join("")}</table></details>` : ""}
  </div>`;
}

// ---------- Downloads ----------

function drawDownloads() {
  const items = state.live.downloads || [];
  $("downloads").innerHTML = items.length ? `<div class="rows" style="margin-bottom:10px">${items.map((d) => {
    const pct = d.total ? (d.done / d.total) * 100 : 0;
    const what = { waiting: "Starting…", downloading: `${bytes(d.done)} of ${d.total ? bytes(d.total) : "?"}${d.speed ? `, ${bytes(d.speed)}/s` : ""}${d.speed && d.total ? `, ${duration((d.total - d.done) / d.speed)} left` : ""}`,
      done: d.model_id ? `Done, in llama-swap as ${d.model_id}` : d.register_error ? `Done, not added to llama-swap: ${d.register_error}` : "Done", failed: `Failed: ${d.error}`, cancelled: "Stopped (give the same link again to resume)" }[d.state];
    const btn = ["waiting", "downloading"].includes(d.state) ? "Stop" : "Clear";
    return `<div class="row"><div class="row__head"><span class="dot" data-state="${d.state === "done" ? "ready" : d.state === "failed" ? "failed" : "starting"}"></span>
      <div class="row__title"><b>${esc(d.file)}</b><small>${esc(what)}</small>
      ${d.state === "downloading" ? `<div class="progress"><div style="width:${pct.toFixed(1)}%"></div></div>` : ""}</div>
      <span class="row__side">${esc(home(d.folder))}</span>
      <span class="row__actions"><button class="btn btn-small" data-dl="${d.id}">${btn}</button></span></div></div>`;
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
    + ` A Hugging Face file link (its page or its download link) to a .gguf or .safetensors file. A split GGUF (-00001-of-00003) brings all its parts; a stopped download resumes when the link is given again.`;
}

// ---------- Outside llama-swap ----------

function drawOutside() {
  const l = state.live;
  const rows = [];
  const running = new Set();
  for (const p of l.outside) {
    if (p.unit) running.add(p.unit);
    const extra = p.props ? `${p.props.n_ctx ? `${Number(p.props.n_ctx).toLocaleString()} context` : ""}${p.props.sleeping ? ", sleeping" : ""}` : p.api_error ? "API not answering" : "";
    rows.push(`<div class="row"><div class="row__head"><span class="dot" data-state="ready"></span>
      <div class="row__title"><b>${esc(p.unit ? p.unit.replace(/\.service$/, "") : p.name)}</b> ${tag(p.name)}
      <small>${esc(p.files.map((f) => f.split("/").pop()).join(", ") || home(p.argv.join(" ")))}</small></div>
      <span class="row__side">${esc(`${gib(p.vram)} GiB VRAM, port ${p.port ?? "?"}`)}${extra ? `<br>${esc(extra)}` : ""}</span><span></span></div></div>`);
  }
  for (const u of l.units) {
    if (running.has(u.unit)) continue;
    rows.push(`<div class="row"><div class="row__head"><span class="dot" data-state="${u.state === "active" ? "ready" : u.state === "failed" ? "failed" : "stopped"}"></span>
      <div class="row__title"><b>${esc(u.unit.replace(/\.service$/, ""))}</b> ${tag(u.state === "active" ? "running" : u.state || "?", u.state === "failed" ? "rose" : "")}
      <small>${esc(u.description || "")}${u.files?.length ? ` (${esc(u.files.map((f) => f.split("/").pop()).join(", "))})` : ""}</small></div>
      <span class="row__side"></span><span></span></div></div>`);
  }
  $("outside").innerHTML = rows.join("") || `<p class="empty">Nothing: every model goes through llama-swap.</p>`;
}

function drawGpuProcs() {
  const procs = state.live.gpu_procs;
  const role = (p) => p.role === "swap" ? tag(`llama-swap: ${p.model}`, "violet") : p.role === "outside" ? tag("outside llama-swap", "amber") : "";
  $("gpu-procs").innerHTML = `<table class="list"><thead><tr><th>Process</th><th></th><th class="num">VRAM</th><th class="num">Shared</th></tr></thead><tbody>
    ${procs.map((p) => `<tr><td title="${esc(p.cmd || "")}">${esc(p.name)} <span class="mono" style="color:var(--muted)">${esc(p.pid)}</span></td><td>${role(p)}</td>
      <td class="num">${esc(bytes(p.vram))}</td><td class="num">${p.gtt ? esc(bytes(p.gtt)) : ""}</td></tr>`).join("")}</tbody></table>`;
}

// ---------- Events ----------

document.addEventListener("click", async (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  const d = b.dataset;
  if (d.toggle) {
    state.open.has(d.toggle) ? state.open.delete(d.toggle) : state.open.add(d.toggle);
    state.drawn.models = state.drawn.files = null;
    draw();
  } else if (d.req) {
    const key = Number(d.req);
    state.req = state.req === key ? null : key;
    draw();
    if (state.req === key && !state.reqs[key]) {
      try { state.reqs[key] = await api(`api/request?key=${key}`); } catch (err) { state.reqs[key] = { error: err.message }; }
      draw();
    }
  } else if (d.load) {
    b.disabled = true;
    act("api/model", { action: "load", model: d.load }, "Loading… (another loaded model is unloaded first)");
  } else if (d.unload) {
    b.disabled = true;
    act("api/model", { action: "unload", model: d.unload }, "Unloaded");
  } else if (d.cancel) {
    b.disabled = true;
    act("api/request/cancel", { id: d.cancel }, "Request cut");
  } else if (d.log) {
    b.disabled = true;
    try { state.logs[d.log] = (await api(`api/log?model=${encodeURIComponent(d.log)}`)).log; } catch (err) { toast(err.message, true); }
    state.drawn.models = null;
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
function setTheme(choice) {
  try {
    if (choice === "system") localStorage.removeItem("theme");
    else localStorage.setItem("theme", choice);
  } catch {}
  applyTheme();
}
function applyTheme() {
  const choice = savedTheme() || "system";
  document.documentElement.dataset.theme = choice === "system" ? (systemDark.matches ? "dark" : "light") : choice;
  document.querySelectorAll("[data-theme-choice]").forEach((b) => b.setAttribute("aria-checked", b.dataset.themeChoice === choice));
}
$("theme-toggle").addEventListener("click", () => setTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark"));
document.querySelectorAll("[data-theme-choice]").forEach((b) => b.addEventListener("click", () => setTheme(b.dataset.themeChoice)));
systemDark.addEventListener("change", applyTheme);
applyTheme();
$("pause").addEventListener("click", () => {
  state.paused = !state.paused;
  $("pause").setAttribute("aria-pressed", String(state.paused));
  $("pause-label").textContent = state.paused ? "Paused" : "Live";
  if (!state.paused) refresh();
});

refresh();
loadFiles();
setInterval(() => { if (!state.paused && !document.hidden) refresh(); }, 2000);
document.addEventListener("visibilitychange", () => { if (!document.hidden && !state.paused) refresh(); });
