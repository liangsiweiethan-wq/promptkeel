import fs from "node:fs";
import path from "node:path";
import { listModels } from "./contract.mjs";
import { fail } from "./errors.mjs";

export const OPENAI_DEFAULT_BASE = "https://api.openai.com/v1";
export const MAGPIE_DEFAULT_BASE = "http://127.0.0.1:3425/v1";
export const ANTHROPIC_DEFAULT_BASE = "https://api.anthropic.com/v1";
export const GLM_DEFAULT_BASE = "https://open.bigmodel.cn/api/paas/v4";
export const DEFAULT_MAX_TOKENS = 256;
export const DEFAULT_TIMEOUT_MS = 60000;

export const BUILTIN_PROVIDERS = {
  openai: {
    name: "openai",
    kind: "openai",
    keyEnv: "OPENAI_API_KEY",
    baseUrl: OPENAI_DEFAULT_BASE,
  },
  gateway: {
    name: "gateway",
    kind: "openai",
    keyOptional: true,
    baseUrl: MAGPIE_DEFAULT_BASE,
  },
  magpie: {
    name: "magpie",
    kind: "openai",
    keyOptional: true,
    baseUrl: MAGPIE_DEFAULT_BASE,
  },
  anthropic: {
    name: "anthropic",
    kind: "anthropic",
    keyEnv: "ANTHROPIC_API_KEY",
    baseUrl: ANTHROPIC_DEFAULT_BASE,
    authHeader: "x-api-key",
    authPrefix: "",
    headers: { "anthropic-version": "2023-06-01" },
    reply: "content.0.text",
    finishReason: "stop_reason",
    usage: { prompt: "usage.input_tokens", completion: "usage.output_tokens", total: null },
  },
  glm: {
    name: "glm",
    kind: "openai",
    keyEnv: "ZHIPU_API_KEY",
    baseUrl: GLM_DEFAULT_BASE,
  },
};

export class GatewayConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = "GatewayConfigError";
    this.code = "gateway-config";
    this.exitCode = 2;
  }
}

const ENV_REF = /\$\{([A-Z0-9_]+)(?::-([^}]*))?\}/g;

function interpolateEnv(text, env) {
  return String(text).replace(ENV_REF, (_, name, fallback) => {
    const value = env[name];
    if (value !== undefined && value !== "") return value;
    return fallback !== undefined ? fallback : "";
  });
}

export function loadProviderTable(file, env = process.env) {
  let raw;
  try {
    raw = fs.readFileSync(path.resolve(file), "utf8");
  } catch (error) {
    throw new GatewayConfigError(`cannot read --config ${file}: ${error.code || error.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new GatewayConfigError(`--config ${file} is not valid JSON: ${error.message}`);
  }
  const table = parsed?.providers && typeof parsed.providers === "object" ? parsed.providers : parsed;
  if (!table || typeof table !== "object" || Array.isArray(table)) {
    throw new GatewayConfigError("--config must contain a provider object or { providers: { ... } }");
  }
  const providers = {};
  for (const [name, entry] of Object.entries(table)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new GatewayConfigError(`provider ${name} must be an object`);
    }
    providers[name] = { ...entry, name };
  }
  return providers;
}

export function normalizeProvider(entry, { baseUrl, keyEnv, env = process.env } = {}) {
  const provider = {
    name: entry.name || "openai",
    kind: entry.kind || "openai",
    keyEnv: keyEnv || entry.keyEnv || "OPENAI_API_KEY",
    baseUrl: baseUrl || entry.baseUrl || env.OPENAI_BASE_URL || OPENAI_DEFAULT_BASE,
    url: entry.url ? interpolateEnv(entry.url, env) : null,
    headers: entry.headers && typeof entry.headers === "object" ? entry.headers : {},
    authHeader: entry.authHeader || "authorization",
    authPrefix: entry.authPrefix === undefined ? "Bearer " : String(entry.authPrefix),
    request: entry.request || null,
    reply: entry.reply || "choices.0.message.content",
    usage: entry.usage || { prompt: "usage.prompt_tokens", completion: "usage.completion_tokens", total: "usage.total_tokens" },
    finishReason: entry.finishReason || "choices.0.finish_reason",
    refusal: entry.refusal || null,
    models: Array.isArray(entry.models) ? entry.models.map(String) : [],
    keyOptional: entry.keyOptional === true,
  };
  if (!["openai", "anthropic", "json"].includes(provider.kind)) {
    throw new GatewayConfigError(`provider ${provider.name}: unknown kind ${provider.kind}`);
  }
  if (provider.kind === "json" && !provider.url) throw new GatewayConfigError(`provider ${provider.name}: kind=json needs a url`);
  if (provider.kind === "json" && !provider.request) throw new GatewayConfigError(`provider ${provider.name}: kind=json needs a request template`);
  if (provider.baseUrl && !/^https?:\/\//.test(provider.baseUrl)) throw new GatewayConfigError(`provider ${provider.name}: baseUrl must be http(s)`);
  return provider;
}

export function resolveGateway(url = "default") {
  const base = String(url).trim() === "default" || !String(url).trim() ? MAGPIE_DEFAULT_BASE : String(url).trim();
  return normalizeProvider({ name: "gateway", kind: "openai", keyOptional: true, models: [] }, { baseUrl: base });
}

export function resolveProvider({ options = {}, env = process.env } = {}) {
  if (options.gateway) return resolveGateway(options.gateway);
  const table = options.config ? loadProviderTable(options.config, env) : null;
  const name = options.provider || "openai";
  if (table) {
    if (!table[name]) throw new GatewayConfigError(`provider ${name} not found in --config (known: ${Object.keys(table).join(", ") || "none"})`);
    return normalizeProvider(table[name], { baseUrl: options.baseUrl, keyEnv: options.keyEnv, env });
  }
  if (BUILTIN_PROVIDERS[name]) {
    const preset = BUILTIN_PROVIDERS[name];
    return normalizeProvider(preset, {
      baseUrl: options.baseUrl || (name === "openai" ? env.OPENAI_BASE_URL : name === "anthropic" ? env.ANTHROPIC_BASE_URL : undefined),
      keyEnv: options.keyEnv,
      env,
    });
  }
  throw new GatewayConfigError(`provider ${name} needs --config (built-in: ${Object.keys(BUILTIN_PROVIDERS).join(", ")})`);
}

export function expand(value, vars) {
  if (typeof value === "string") {
    const lone = value.match(/^\{\{([A-Z_]+)\}\}$/);
    if (lone && lone[1] in vars) return vars[lone[1]];
    return value.replace(/\{\{([A-Z_]+)\}\}/g, (_, name) => (name in vars ? String(vars[name]) : ""));
  }
  if (Array.isArray(value)) return value.map((entry) => expand(entry, vars));
  if (value && typeof value === "object") {
    const out = {};
    for (const [key, entry] of Object.entries(value)) out[key] = expand(entry, vars);
    return out;
  }
  return value;
}

export function requestUrl(provider, model) {
  if (provider.kind === "json") return expand(provider.url, { MODEL: model });
  if (provider.kind === "anthropic") return `${String(provider.baseUrl).replace(/\/+$/, "")}/messages`;
  return `${String(provider.baseUrl).replace(/\/+$/, "")}/chat/completions`;
}

export function authHeaders(provider, key) {
  const headers = { "content-type": "application/json", accept: "application/json" };
  for (const [name, value] of Object.entries(provider.headers || {})) headers[name.toLowerCase()] = value;
  if (key) headers[provider.authHeader.toLowerCase()] = `${provider.authPrefix}${key}`;
  return headers;
}

const FORGE_MODEL_IDS = listModels().map((model) => model.id);

export async function fetchModelIds(provider, { timeoutMs = 10000, fetchImpl = globalThis.fetch } = {}) {
  const url = `${String(provider.baseUrl).replace(/\/+$/, "")}/models`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, { method: "GET", headers: authHeaders(provider, ""), signal: controller.signal });
    if (!response.ok) throw new GatewayConfigError(`GET ${url} -> HTTP ${response.status}`);
    const json = await response.json();
    const rows = Array.isArray(json?.data) ? json.data : Array.isArray(json?.models) ? json.models : [];
    return rows.map((row) => (typeof row === "string" ? row : row?.id)).filter((id) => typeof id === "string" && id.length > 0);
  } finally {
    clearTimeout(timer);
  }
}

export function forgeModelFor(liveModel) {
  const lower = String(liveModel).toLowerCase();
  const known = FORGE_MODEL_IDS.slice().sort((a, b) => b.length - a.length);
  const segments = [lower, ...lower.split("/").filter(Boolean)];
  for (const segment of segments) {
    const hit = known.find((id) => segment === id || segment.startsWith(`${id}-`) || segment.startsWith(`${id}.`) || segment.startsWith(`${id}_`) || segment.startsWith(`${id}/`));
    if (hit) return hit;
  }
  const inline = known.find((id) => lower.includes(id));
  if (inline) return inline;
  return "local";
}

/**
 * Resolve a compiler model descriptor id from either an explicit forge model,
 * a direct `models/*.json` id, or a live gateway model string (e.g. `glm-5.3-flash`).
 */
export function resolveForgeModelId(modelInput, fallback = "deepseek") {
  const candidate = typeof modelInput === "string" ? modelInput.trim() : "";
  if (!candidate) return fallback;
  if (FORGE_MODEL_IDS.includes(candidate)) return candidate;
  return forgeModelFor(candidate);
}

export function planModels({ requested, provider, forgeModel, dryRun = false }) {
  const live = requested.length ? requested : provider.models;
  if (!live.length) {
    if (!dryRun) throw new GatewayConfigError("no models: pass --model or list models in the provider config");
    return [{ forge: forgeModel || "local", live: "MODEL_ID", placeholder: true }];
  }
  return live.map((entry) => {
    const eq = entry.indexOf("=");
    const left = eq === -1 ? null : entry.slice(0, eq).trim();
    const right = eq === -1 ? entry.trim() : entry.slice(eq + 1).trim();
    if (eq !== -1 && FORGE_MODEL_IDS.includes(left)) return { forge: left, live: right };
    if (eq !== -1) throw new GatewayConfigError(`--model ${entry}: forge model ${left} is not in models/ (known: ${FORGE_MODEL_IDS.join(", ")})`);
    return { forge: forgeModel || forgeModelFor(right), live: right };
  });
}

export function getPath(object, dotted) {
  if (!dotted) return undefined;
  let current = object;
  for (const part of String(dotted).split(".")) {
    if (current === null || current === undefined) return undefined;
    current = Array.isArray(current) ? current[Number(part)] : current[part];
  }
  return current;
}

export function normalizeReply(value) {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(normalizeReply).filter(Boolean).join("\n");
  if (value && typeof value === "object") {
    if (typeof value.text === "string") return value.text;
    if (typeof value.content === "string") return value.content;
    if (Array.isArray(value.content)) return normalizeReply(value.content);
  }
  return "";
}

export function usageNumber(value) {
  if (value === undefined || value === null) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

export function parseSseText(text) {
  const parts = [];
  let finishReason = null;
  let responseId = null;
  let usage = { prompt: null, completion: null, total: null };
  let parsedAny = false;
  for (const rawLine of String(text || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("data:")) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") {
      parsedAny = true;
      continue;
    }
    try {
      const chunk = JSON.parse(payload);
      parsedAny = true;
      if (!responseId && typeof chunk?.id === "string") responseId = chunk.id;
      const choice = chunk?.choices?.[0];
      if (choice?.delta?.content) parts.push(choice.delta.content);
      else if (choice?.message?.content) parts.push(normalizeReply(choice.message.content));
      else if (chunk?.delta?.type === "text_delta" && typeof chunk.delta.text === "string") parts.push(chunk.delta.text);
      if (choice?.finish_reason) finishReason = choice.finish_reason;
      else if (chunk?.delta?.stop_reason) finishReason = chunk.delta.stop_reason;
      if (chunk?.usage) {
        usage = {
          prompt: usageNumber(chunk.usage.prompt_tokens ?? chunk.usage.input_tokens),
          completion: usageNumber(chunk.usage.completion_tokens ?? chunk.usage.output_tokens),
          total: usageNumber(chunk.usage.total_tokens),
        };
      }
    } catch {
      /* ignore malformed SSE line */
    }
  }
  return parsedAny ? { reply: parts.join(""), finishReason, usage, responseId } : null;
}

export function isLocalGatewayUrl(raw) {
  try {
    const parsed = new URL(String(raw));
    return ["127.0.0.1", "localhost", "::1"].includes(parsed.hostname);
  } catch {
    return false;
  }
}

export function assertGatewayUrl(raw) {
  if (!isLocalGatewayUrl(raw) && !/^https:\/\//.test(String(raw))) {
    fail("gateway-url", `refusing non-loopback HTTP endpoint: ${raw}`);
  }
}
