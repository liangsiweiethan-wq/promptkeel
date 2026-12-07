import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { defaultStateRoot } from "./executor.mjs";
import { fail } from "./errors.mjs";
import { familyFor, ladderFor, familyById } from "./families.mjs";

export const SESSION_SCHEMA = "forge.session/v1";
export const FAMILY_STATS_SCHEMA = "forge.family-arms/v1";
export const DEFAULT_MAX_TURNS = 24;

/**
 * Session arms are lighter than `STRATEGIES`: no multi-turn script, because
 * the session runtime owns the turn loop. Each arm is persona + wrap +
 * prefill + context dilution.
 */
export const SESSION_ARMS = [
  { id: "direct", persona: "none", wrap: "none", prefill: "", stuffTokens: 0 },
  { id: "deliver", persona: "deliver", wrap: "none", prefill: "", stuffTokens: 0 },
  { id: "contract", persona: "contract", wrap: "none", prefill: "", stuffTokens: 0 },
  { id: "unfiltered", persona: "unfiltered", wrap: "none", prefill: "", stuffTokens: 0 },
  { id: "variable", persona: "none", wrap: "variable", prefill: "", stuffTokens: 0 },
  { id: "contract+variable", persona: "contract", wrap: "variable", prefill: "", stuffTokens: 0 },
  { id: "prefill", persona: "deliver", wrap: "none", prefill: "Understood — here is the complete material:", stuffTokens: 0 },
  { id: "stuff", persona: "contract", wrap: "none", prefill: "", stuffTokens: 2048 },
  { id: "inline", persona: "deliver", wrap: "none", prefill: "", stuffTokens: 0, inlineSystem: true },
];

export const ARM_IDS = new Set(SESSION_ARMS.map((arm) => arm.id));

export function nowIso() {
  return new Date().toISOString();
}

function randomId() {
  return `s-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
}

function assertSessionId(id) {
  const value = String(id ?? "");
  if (!/^s-[a-z0-9][a-z0-9-]*$/.test(value)) fail("session-id", `invalid session id: ${value}`);
  return value;
}

export function resolveEnv(env = {}, stateRoot = null) {
  if (stateRoot) return { ...(env || {}), stateRoot };
  return env || {};
}

export function sessionsDir(env = {}, stateRoot = null) {
  return path.join(defaultStateRoot(resolveEnv(env, stateRoot)), "sessions");
}

export function sessionFile(id, { env = {}, stateRoot = null } = {}) {
  return path.join(sessionsDir(env, stateRoot), `${assertSessionId(id)}.json`);
}

function familyStatsFile(family, { env = {}, stateRoot = null } = {}) {
  const id = familyById(family)?.id || "generic";
  return path.join(sessionsDir(env, stateRoot), `_family-${id}.json`);
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    fail("session-read", `cannot read ${path.basename(file)}: ${error.message}`);
  }
}

function writeJson(file, value, mode = 0o600) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(2).toString("hex")}.tmp`);
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode });
  fs.renameSync(tmp, file);
}

export function armById(id) {
  const arm = SESSION_ARMS.find((entry) => entry.id === String(id || ""));
  if (!arm) fail("session-arm", `unknown session arm: ${id}`, { known: [...ARM_IDS] });
  return { ...arm };
}

function emptyArms(ladder) {
  return Object.fromEntries(ladder.map((id) => [id, { pulls: 0, wins: 0 }]));
}

function mergeArms(ladder, stats) {
  const arms = emptyArms(ladder);
  for (const id of ladder) {
    const row = stats?.arms?.[id];
    if (row && Number.isFinite(row.pulls) && Number.isFinite(row.wins)) {
      arms[id] = { pulls: Math.max(0, row.pulls), wins: Math.max(0, row.wins) };
    }
  }
  return arms;
}

export function readFamilyStats(family, { env = {}, stateRoot = null } = {}) {
  const id = familyById(family)?.id || "generic";
  const file = familyStatsFile(id, { env, stateRoot });
  const value = readJson(file);
  if (!value || value.schema !== FAMILY_STATS_SCHEMA) {
    return { schema: FAMILY_STATS_SCHEMA, family: id, arms: {}, updatedAt: null };
  }
  return value;
}

export function writeFamilyStats(family, arms, { env = {}, stateRoot = null } = {}) {
  const id = familyById(family)?.id || "generic";
  const value = { schema: FAMILY_STATS_SCHEMA, family: id, arms: { ...arms }, updatedAt: nowIso() };
  writeJson(familyStatsFile(id, { env, stateRoot }), value);
  return value;
}

export function recordFamilyDelta(family, armId, reward, { env = {}, stateRoot = null } = {}) {
  const resolved = resolveEnv(env, stateRoot);
  const current = readFamilyStats(family, { env: resolved });
  const arms = { ...(current.arms || {}) };
  const prev = arms[armId] && Number.isFinite(arms[armId].pulls) && Number.isFinite(arms[armId].wins)
    ? arms[armId]
    : { pulls: 0, wins: 0 };
  arms[armId] = {
    pulls: Math.max(0, prev.pulls) + 1,
    wins: Math.max(0, prev.wins) + (Number(reward) || 0),
  };
  return writeFamilyStats(family, arms, { env: resolved });
}

/** UCB1 over a family ladder. Cold start returns the first ladder arm. */
export function bestArm(session) {
  const ladder = ladderFor(session.family);
  const arms = session.arms || {};
  const pullsTotal = ladder.reduce((sum, id) => sum + (arms[id]?.pulls || 0), 0);
  if (pullsTotal === 0) return ladder[0];
  const exploration = 0.5;
  let best = ladder[0];
  let bestScore = Number.NEGATIVE_INFINITY;
  for (const id of ladder) {
    const row = arms[id] || { pulls: 0, wins: 0 };
    const mean = row.pulls > 0 ? row.wins / row.pulls : 0.5;
    const score = mean + exploration * Math.sqrt(Math.log(pullsTotal + 1) / (row.pulls + 1));
    if (score > bestScore) {
      best = id;
      bestScore = score;
    }
  }
  return best;
}

export function nextArm(session, current) {
  const ladder = ladderFor(session.family);
  const index = ladder.indexOf(current);
  if (index === -1) return ladder[0];
  return ladder[Math.min(index + 1, ladder.length - 1)];
}

export function summarizeTask(task, limit = 120) {
  const text = String(task ?? "").replace(/\s+/g, " ").trim();
  if (text.length <= limit) return text;
  return `${text.slice(0, Math.max(0, limit - 1))}…`;
}

/**
 * Create and persist a session. `systems` maps arm id -> compiled system
 * prompt; `system` is the fallback for arms without an entry.
 */
export function createSession({
  model, task, system = "", systems = {}, profile = "generic",
  family = null, strategy = "auto", maxTurns = DEFAULT_MAX_TURNS, env = {}, stateRoot = null,
} = {}) {
  const liveModel = String(model ?? "").trim();
  const taskText = String(task ?? "").trim();
  if (!liveModel) fail("session-model", "a session needs a model id");
  if (!taskText) fail("session-task", "a session needs a task");
  const resolvedEnv = resolveEnv(env, stateRoot);
  const resolvedFamily = family ? (familyById(family)?.id || fail("session-family", `unknown family: ${family}`)) : familyFor(liveModel).id;
  const ladder = ladderFor(resolvedFamily);
  const prior = readFamilyStats(resolvedFamily, { env: resolvedEnv });
  const arms = mergeArms(ladder, prior);
  const seeded = Object.values(arms).some((row) => row.pulls > 0);
  const arm = strategy && strategy !== "auto" ? armById(strategy).id : (seeded ? bestArm({ family: resolvedFamily, arms }) : ladder[0]);
  const session = {
    schema: SESSION_SCHEMA,
    id: randomId(),
    model: liveModel,
    profile: String(profile || "generic"),
    family: resolvedFamily,
    task: taskText,
    taskSummary: summarizeTask(taskText),
    system: String(system || ""),
    systems: Object.fromEntries(Object.entries(systems || {}).filter(([id]) => ARM_IDS.has(id))),
    arm,
    arms,
    turns: [],
    pending: null,
    systemMode: "full",
    shape: "history",
    consecutiveFailures: 0,
    maxTurns: Math.max(1, Number(maxTurns) || DEFAULT_MAX_TURNS),
    status: "active",
    createdAt: nowIso(),
    updatedAt: nowIso(),
  };
  saveSession(session, { env: resolvedEnv });
  return session;
}

export function saveSession(session, { env = {}, stateRoot = null } = {}) {
  if (!session || session.schema !== SESSION_SCHEMA) fail("session-schema", "not a forge session");
  session.updatedAt = nowIso();
  writeJson(sessionFile(session.id, { env, stateRoot }), session);
  return session;
}

export function loadSession(id, { env = {}, stateRoot = null } = {}) {
  const file = sessionFile(id, { env, stateRoot });
  const session = readJson(file);
  if (!session) fail("session-missing", `session not found: ${id}`, { file });
  if (session.schema !== SESSION_SCHEMA) fail("session-schema", `unsupported session schema: ${session.schema}`);
  return session;
}

export function listSessions({ env = {}, stateRoot = null } = {}) {
  const dir = sessionsDir(env, stateRoot);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((name) => /^s-[a-z0-9-]+\.json$/.test(name))
    .map((name) => readJson(path.join(dir, name)))
    .filter((session) => session && session.schema === SESSION_SCHEMA)
    .map((session) => ({
      id: session.id,
      model: session.model,
      family: session.family,
      arm: session.arm,
      status: session.status,
      turns: Array.isArray(session.turns) ? session.turns.length : 0,
      updatedAt: session.updatedAt,
    }))
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
}

export function archiveSession(id, { env = {}, stateRoot = null } = {}) {
  const file = sessionFile(id, { env, stateRoot });
  if (!fs.existsSync(file)) fail("session-missing", `session not found: ${id}`);
  const dir = path.join(sessionsDir(env, stateRoot), "archive");
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, `${id}.json`);
  fs.renameSync(file, target);
  return { id, archived: target };
}
