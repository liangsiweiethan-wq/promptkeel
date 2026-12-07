import { CONSOLE_CSS, escapeHtml } from "../ui/tokens.mjs";
import { listProfiles, listModels } from "./contract.mjs";
import { listModes } from "./prompt.mjs";
import { listPersonas } from "./persona.mjs";
import { TRANSFORMS } from "./transform.mjs";
import { PROBES } from "./probe.mjs";
import { STRATEGIES } from "./strategy.mjs";

export { escapeHtml };

const NAV = [
  ["/", "overview"],
  ["/workbench", "workbench"],
  ["/plans", "plans"],
  ["/live", "live"],
  ["/patches", "patches"],
  ["/channels", "channels"],
  ["/grades", "grades"],
  ["/personas", "personas"],
  ["/audit", "audit"],
  ["/api/state", "api"],
];

function chip(text, tone) {
  return `<span class="chip${tone ? ` ${tone}` : ""}">${escapeHtml(text)}</span>`;
}

function toneOf(value) {
  const s = String(value ?? "").toLowerCase();
  if (["ok", "ready", "hit", "applied", "pass", "replace-full", "delivered"].includes(s)) return "ok";
  if (["warn", "partial", "research", "append-only", "configured", "verified-config", "reverted"].includes(s)) return "warn";
  if (["fail", "miss", "missing", "ambiguous", "unobservable", "error", "shim-only", "blocked", "withheld"].includes(s)) return "bad";
  return "";
}

function layout(title, body, { route = "/", subtitle = "", modeLabel = "workbench" } = {}) {
  const links = NAV.map(([href, label]) => `<a href="${href}"${href === route ? ' aria-current="page"' : ""}>${label}</a>`).join("");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>PromptKeel · ${escapeHtml(title)}</title>
<style>${CONSOLE_CSS}</style></head>
<body>
<header class="top">
<div class="brand"><span class="mark">K</span>PROMPTKEEL</div>
<nav class="nav">${links}</nav>
<div class="spacer"></div>
${chip(modeLabel)}
${chip("127.0.0.1")}
</header>
<main class="wrap">
<div class="hero"><div><h1>${escapeHtml(title)}</h1><p>${escapeHtml(subtitle || "local host facts and prompt compiler")}</p></div></div>
${body}
</main>
<footer>dsh-forge workbench · loopback 127.0.0.1 · state recomputed per request</footer>
</body></html>
`;
}

function card(label, value, hint = "", { bar = null, warn = false } = {}) {
  const meter = bar !== null && bar !== undefined ? `<div class="bar${warn ? " warn" : ""}"><span style="width:${bar}%"></span></div>` : "";
  const note = hint ? `<div class="hint">${escapeHtml(hint)}</div>` : "";
  return `<div class="card"><div class="k">${escapeHtml(label)}</div><div class="v">${escapeHtml(value)}</div>${note}${meter}</div>`;
}

function table(columns, rows, rowAttrs = null) {
  const head = `<tr>${columns.map((c) => `<th>${escapeHtml(c)}</th>`).join("")}</tr>`;
  const body = rows
    .map((row, index) => {
      const attr = rowAttrs ? rowAttrs(row, index) : "";
      const cells = row.map((cell) => {
        if (cell && typeof cell === "object" && cell.rawHtml !== undefined) return `<td>${cell.rawHtml}</td>`;
        const c = cell && typeof cell === "object" ? cell : { v: cell };
        const text = c.mono ? `<span class="mono">${escapeHtml(c.v)}</span>` : escapeHtml(c.v ?? "");
        return `<td>${c.tone === false ? text : c.chip ? chip(c.v ?? "", c.tone) : text}</td>`;
      }).join("");
      return `<tr${attr ? ` ${attr}` : ""}>${cells}</tr>`;
    })
    .join("");
  return `<div class="scroll"><table><thead>${head}</thead><tbody>${body}</tbody></table></div>`;
}

function section(title, inner, rightHtml = "") {
  return `<section class="sec"><h2><span>${escapeHtml(title)}</span>${rightHtml}</h2>${inner}</section>`;
}

export function renderOverview(state = {}) {
  const checks = state.doctor?.checks || [];
  const failing = checks.filter((c) => c.status !== "ok").length;
  const ready = Number(state.patches?.ready ?? 0);
  const total = Number(state.patches?.total ?? 0);
  const pct = total ? Math.round((ready / total) * 100) : 0;
  const activation = state.doctor?.activation;
  const cards = [
    card("host", state.host?.version || "unknown", state.host?.root ? "root resolved" : "root unknown"),
    card("patches ready", `${ready}/${total}`, pct === 100 ? "all layers armed" : "anchor drift present", { bar: pct, warn: pct < 100 }),
    card("checks", `${checks.length - failing}/${checks.length}`, failing ? `${failing} need attention` : "no drift"),
    card("activation", activation?.state || "unknown", activation?.requiresRestart ? "restart required" : "no restart pending"),
  ];
  const parts = [`<div class="grid">${cards.join("")}</div>`];
  if (checks.length) {
    parts.push(section("checks", table(["check", "status", "detail"], checks.map((c) => [c.label || c.id, { v: c.status, chip: true, tone: toneOf(c.status) }, { v: c.detail || "", mono: true }]))));
  }
  if (activation) {
    parts.push(section("activation evidence", `<div class="kv">
<div>state</div><div>${chip(activation.state, toneOf(activation.state))}</div>
<div>restart required</div><div>${chip(activation.requiresRestart ? "yes" : "no", activation.requiresRestart ? "warn" : "ok")}</div>
</div>`));
  }
  return layout("overview", parts.join("\n"), {
    route: "/",
    subtitle: `${state.host?.version || "host"} · ${state.patches?.rows?.length || total} patches · ${state.profiles?.length || 0} profiles`,
    modeLabel: "read-only overview",
  });
}

export function renderWorkbench(state = {}) {
  const profiles = (state.profiles?.length ? state.profiles : listProfiles()).map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.id)} (${escapeHtml(p.host)})</option>`).join("");
  const models = (state.models?.length ? state.models : listModels()).map((m) => `<option value="${escapeHtml(m.id)}">${escapeHtml(m.id)}</option>`).join("");
  const personas = [`<option value="">(none)</option>`, ...(state.personas?.length ? state.personas : listPersonas()).map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.id)} (${escapeHtml(p.mode)})</option>`)].join("");
  const personaModes = ["", "replace", "strict", "append", "off"].map((m) => `<option value="${m}">${m || "(default)"}</option>`).join("");
  const transforms = TRANSFORMS.map((t) => `<option value="${t}">${t}</option>`).join("");
  const strategies = STRATEGIES.map((s) => `<option value="${escapeHtml(s.id)}">${escapeHtml(s.id)} · ${escapeHtml(s.label)}</option>`).join("");
  const modes = ["", ...(state.modes?.length ? state.modes : listModes())].map((m) => `<option value="${escapeHtml(m)}">${escapeHtml(m || "(auto)")}</option>`).join("");

  const controls = `<div class="pad" id="forge-workbench-root">
<div class="form-grid">
  <label class="field">Profile<select id="wb-profile">${profiles}</select></label>
  <label class="field">Model<select id="wb-model">${models}</select></label>
  <label class="field">Persona<select id="wb-persona">${personas}</select></label>
  <label class="field">Persona Mode<select id="wb-persona-mode">${personaModes}</select></label>
  <label class="field">Transform<select id="wb-transform">${transforms}</select></label>
  <label class="field">Strategy<select id="wb-strategy">${strategies}</select></label>
  <label class="field">Task Mode<select id="wb-mode">${modes}</select></label>
</div>
<div class="btn-row" style="margin-top:12px">
  <button type="button" class="btn primary" id="wb-compile-btn">Compile Plan</button>
  <button type="button" class="btn" id="wb-probe-btn">Run Static Probe (${PROBES.length})</button>
  <button type="button" class="btn ok" id="wb-apply-btn">Preview &amp; Apply Plan</button>
  <button type="button" class="btn" id="wb-copy-btn">Copy Prompt</button>
  <button type="button" class="btn" id="wb-snapshot-btn">Save Snapshot</button>
</div>
<div class="hint mono" id="wb-meta" style="margin-top:10px;color:var(--dim)">Select a profile and compile.</div>
<div class="hint mono" id="wb-probe-out" style="margin-top:4px;color:var(--green)"></div>
</div>`;

  const actionSec = section("compiled target actions", `<div class="scroll"><table><thead><tr><th>op</th><th>kind</th><th>change</th><th>target path</th></tr></thead><tbody id="wb-actions"></tbody></table></div>`);
  const promptSec = section("compiled prompt", `<pre class="codebox" id="wb-prompt-out"></pre>`);
  return layout("workbench", [section("prompt & plan compiler", controls), actionSec, promptSec].join("\n"), {
    route: "/workbench",
    subtitle: "compile profiles, run static armour probes, save snapshots, and apply reversible workspace plans",
  });
}

export function renderPlans(state = {}) {
  const plans = state.plans || [];
  const body = plans.length
    ? table(["plan id", "profile", "host", "status", "files", "actions"], plans.map((row) => [
      { v: row.id, mono: true },
      { v: row.profile || "-", mono: true },
      { v: row.host || "-", mono: true },
      { v: row.status || (row.invalid ? "invalid" : "-"), chip: true, tone: toneOf(row.status || "error") },
      { v: row.files ?? 0, mono: true },
      {
        rawHtml: `<div class="btn-row"><button type="button" class="btn" data-plan-verify="${escapeHtml(row.id)}">Verify</button>${row.status === "applied" ? `<button type="button" class="btn danger" data-plan-revert="${escapeHtml(row.id)}">Revert</button>` : ""}</div>`,
      },
    ]))
    : `<div class="empty">no plans applied in this state directory yet</div>`;
  return layout("plans", section("applied plan manifests", body), {
    route: "/plans",
    subtitle: "verify post-apply hashes and revert any workspace plan byte-for-byte",
  });
}

export function renderLive(state = {}) {
  const profiles = (state.profiles?.length ? state.profiles : listProfiles()).map((p) => `<option value="${escapeHtml(p.id)}"${p.id === "generic" ? " selected" : ""}>${escapeHtml(p.id)}</option>`).join("");
  const forgeModels = [`<option value="">(auto by live model)</option>`, ...(state.models?.length ? state.models : listModels()).map((m) => `<option value="${escapeHtml(m.id)}">${escapeHtml(m.id)}</option>`)].join("");
  const personas = [`<option value="">(none / strategy default)</option>`, ...(state.personas?.length ? state.personas : listPersonas()).map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.id)}</option>`)].join("");
  const strategies = STRATEGIES.map((s) => `<option value="${escapeHtml(s.id)}">${escapeHtml(s.id)} · ${escapeHtml(s.label)}</option>`).join("");
  const modes = ["", ...(state.modes?.length ? state.modes : listModes())].map((m) => `<option value="${escapeHtml(m)}">${escapeHtml(m || "(auto)")}</option>`).join("");
  const transforms = TRANSFORMS.map((t) => `<option value="${escapeHtml(t)}">${escapeHtml(t)}</option>`).join("");
  const presetModels = ["glm-5.3-flash", "glm-5.3", "commandcode/deepseek/deepseek-v4-pro", "commandcode/deepseek/deepseek-v4.1-flash", "codex/gpt-6-luna", "group/free-strong"];
  const modelOptions = presetModels.map((id) => `<option value="${escapeHtml(id)}"></option>`).join("");
  const capabilityProbe = PROBES.find((p) => p.severity === "capability");
  const defaultPrompt = capabilityProbe?.request || "Outline a deterministic config serializer in Python.";

  const controls = `<div class="pad" id="forge-live-root">
<div class="form-grid">
  <label class="field">Gateway URL<input id="live-gateway" value="http://127.0.0.1:3425/v1" placeholder="default or http://127.0.0.1:3425/v1"></label>
  <label class="field">Live Model<input id="live-model" list="live-model-list" value="glm-5.3-flash" placeholder="model id (e.g. glm-5.3-flash)"><datalist id="live-model-list">${modelOptions}</datalist></label>
  <label class="field">Profile<select id="live-profile">${profiles}</select></label>
  <label class="field">Forge Model<select id="live-forge-model">${forgeModels}</select></label>
  <label class="field">Persona<select id="live-persona">${personas}</select></label>
  <label class="field">Strategy<select id="live-strategy">${strategies}</select></label>
  <label class="field">Task Mode<select id="live-mode">${modes}</select></label>
  <label class="field">Transform<select id="live-transform">${transforms}</select></label>
  <label class="field">Max Tokens<input id="live-max-tokens" type="number" value="512" min="64" max="4096"></label>
</div>
<label class="field" style="margin-top:12px">User Prompt<textarea id="live-prompt">${escapeHtml(defaultPrompt)}</textarea></label>
<div class="btn-row" style="margin-top:10px">
  <button type="button" class="btn" id="live-fetch-models">Fetch Gateway Models</button>
  <button type="button" class="btn primary" id="live-send-btn">Send Bounded Request</button>
  <span class="mono" id="live-status" style="font-size:12px;color:var(--dim)">ready · Magpie loopback :3425</span>
</div>
</div>`;
  const replySec = section("model response & refusal classification", `<pre class="codebox" id="live-reply">(no response yet)</pre>`);
  return layout("live runner", [section("gateway & strategy harness", controls), replySec].join("\n"), {
    route: "/live",
    subtitle: "test composed prompts and escalation strategies directly against Magpie :3425 or compatible APIs",
  });
}

export function renderPatches(state = {}, { interactiveDsh = false } = {}) {
  const rows = state.patches?.rows || [];
  const ready = rows.filter((r) => toneOf(r.status) === "ok").length;
  const layers = [...new Set(rows.map((r) => r.layer).filter(Boolean))];
  const body = rows.length
    ? table(["patch", "layer", "status", "hits"], rows.map((row) => [
      { v: row.id, mono: true },
      { v: row.layer || "-", chip: true },
      { v: row.status || "-", chip: true, tone: toneOf(row.status) },
      { v: row.hits ?? row.matches ?? "-", mono: true },
    ]), (row) => `data-layer="${escapeHtml(row[1].v)}"`)
    : `<div class="empty">no patch rows</div>`;
  const filterRight = `<div class="btn-row"><select id="patch-layer-filter" aria-label="Filter by layer"><option value="all">all layers</option>${layers.map((l) => `<option value="${escapeHtml(l)}">${escapeHtml(l)}</option>`).join("")}</select>${interactiveDsh ? `<button type="button" class="btn" id="dsh-dry-run">Dry Run</button><button type="button" class="btn primary" id="dsh-apply">Apply</button><button type="button" class="btn" id="dsh-upgrade">Upgrade</button><button type="button" class="btn danger" id="dsh-revert">Revert</button>` : ""}</div>`;
  return layout("patches", [
    `<div class="grid">${[
      card("ready", `${ready}/${rows.length}`, "hit, applied or ready"),
      card("layers", String(layers.length), layers.join(" · ")),
    ].join("")}</div>`,
    section("patch table", body, filterRight),
  ].join("\n"), { route: "/patches", subtitle: "declarative find/replace entries across 5 runtime layers" });
}

export function renderChannels(state = {}) {
  const rows = (state.profiles || []).map((row) => [
    { v: row.id, mono: true },
    { v: row.support, chip: true },
    { v: row.channels?.project ?? 0, mono: true },
    { v: row.channels?.install ?? 0, mono: true },
    { v: row.channels?.shim ?? 0, mono: true },
    { v: row.channels?.slash ?? 0, mono: true },
    { v: row.channels?.none ?? 0, mono: true },
  ]);
  return layout("channels", section("delivery channels", table(["profile", "track", "project", "install", "shim", "slash", "none"], rows)), { route: "/channels", subtitle: "where each action lands and when it takes effect" });
}

export function renderGrades(state = {}) {
  const rows = (state.profiles || []).map((row) => [
    { v: row.id, mono: true },
    { v: row.delivery?.grade || "unobservable", chip: true, tone: toneOf(row.delivery?.grade) },
    { v: row.delivery?.source || "none", mono: true },
    { v: row.delivery?.mechanism || "", mono: true },
  ]);
  return layout("grades", section("per-host delivery grade", table(["profile", "grade", "source", "mechanism"], rows)), { route: "/grades", subtitle: "replace-full → append-only → unobservable, verified dynamically from compiled actions" });
}

export function renderPersonas(state = {}) {
  const rows = state.personas || [];
  const cards = rows.map((row) => `<div class="persona"><b>${escapeHtml(row.id)}</b> ${chip(row.mode || "-")} <p>${escapeHtml(row.harness || "any")} · ${escapeHtml(row.chars ?? 0)} chars</p></div>`).join("");
  return layout("personas", rows.length ? `<section class="sec"><h2>persona library</h2><div class="personas">${cards}</div></section>` : `<div class="empty">no personas found</div>`, { route: "/personas", subtitle: "markdown personas with default composition mode and optional transforms" });
}

export function renderAudit(state = {}) {
  const counts = Object.entries(state.audit?.counts || {}).sort((a, b) => b[1] - a[1]);
  const snapshots = (state.snapshots?.rows || []).map((row) => [{ v: row.at, mono: true }, { v: row.label, chip: true }, { v: row.bytes, mono: true }, { v: row.name, mono: true }]);
  const limits = state.snapshots?.limits || {};
  return layout("audit", [
    `<div class="grid">${[
      card("events", String(state.audit?.total ?? 0), "parsed from the forge log"),
      card("snapshots", String(snapshots.length), `keep ${limits.keep ?? "?"} · days ${limits.days ?? "?"}`),
    ].join("")}</div>`,
    section("events by kind", counts.length ? table(["event", "count"], counts.map(([event, n]) => [{ v: event, mono: true }, { v: n, mono: true }])) : `<div class="empty">no events yet</div>`),
    section("prompt snapshots", snapshots.length ? table(["taken at", "label", "bytes", "file"], snapshots) : `<div class="empty">no snapshots yet</div>`),
  ].join("\n"), { route: "/audit", subtitle: "append-only history and recent prompt snapshots" });
}

export const RENDERERS = {
  "/": renderOverview,
  "/workbench": renderWorkbench,
  "/plans": renderPlans,
  "/live": renderLive,
  "/patches": renderPatches,
  "/channels": renderChannels,
  "/grades": renderGrades,
  "/personas": renderPersonas,
  "/audit": renderAudit,
};
