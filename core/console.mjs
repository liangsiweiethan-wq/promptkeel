import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";
import { fail } from "./errors.mjs";
import { loadProfile, loadModel } from "./contract.mjs";
import { compile, normalizeContext } from "./compile.mjs";
import { applyPlan, previewPlan, revertPlan, verifyPlan, listPlans, defaultStateRoot } from "./executor.mjs";
import { runProbes, selfCheck } from "./probe.mjs";
import { resolveStrategy } from "./strategy.mjs";
import {
  resolveGateway, resolveForgeModelId, fetchModelIds, executeStrategyRequest,
  detectRefusal, verdictOf, complianceOf, assertGatewayUrl, DEFAULT_MAX_TOKENS,
} from "./gateway.mjs";
import { writeSnapshot, pruneSnapshots, SNAPSHOT_DEFAULTS } from "./snapshot.mjs";
import { hostnameOf, LOOPBACK } from "./net.mjs";
import {
  escapeHtml, renderOverview, renderWorkbench, renderPlans, renderLive,
  renderPatches, renderChannels, renderGrades, renderPersonas, renderAudit, RENDERERS,
} from "./console-views.mjs";

export {
  escapeHtml, renderOverview, renderWorkbench, renderPlans, renderLive,
  renderPatches, renderChannels, renderGrades, renderPersonas, renderAudit, RENDERERS,
};

export const CONSOLE_HOST = "127.0.0.1";
export const CONSOLE_PORT = 7788;
export const CONSOLE_ROUTES = [
  "/",
  "/workbench",
  "/plans",
  "/live",
  "/patches",
  "/channels",
  "/grades",
  "/personas",
  "/audit",
  "/api/state",
];

const WORKBENCH_JS_PATH = path.resolve(import.meta.dirname, "..", "ui", "workbench.js");
const CSP_HEADER = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; object-src 'none'; base-uri 'none'";

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

/** One console per state directory. Stale pid files are replaced; live locks block. */
export function acquireLock(dir, { pid = process.pid } = {}) {
  const file = path.join(dir, "console.pid");
  fs.mkdirSync(dir, { recursive: true });
  if (fs.existsSync(file)) {
    const held = Number(fs.readFileSync(file, "utf8").trim());
    if (Number.isInteger(held) && held > 0 && held !== pid && alive(held)) {
      fail("console-lock", `console already running with pid ${held}`, { file, pid: held });
    }
  }
  fs.writeFileSync(file, `${pid}\n`);
  return {
    file,
    pid,
    release() {
      try {
        if (Number(fs.readFileSync(file, "utf8").trim()) === pid) fs.unlinkSync(file);
      } catch {
        /* advisory lock already released */
      }
    },
  };
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(`${JSON.stringify(data, null, 2)}\n`);
}

function allowConsoleRequest(req, res, { requireCsrf = false, csrfToken = "" } = {}) {
  const authority = String(req.headers.host || "").trim();
  const hostname = hostnameOf(authority);
  if (!authority || !LOOPBACK.has(hostname)) {
    sendJson(res, 403, { ok: false, error: "forbidden host" });
    return false;
  }
  if (String(req.headers["sec-fetch-site"] || "").toLowerCase() === "cross-site") {
    sendJson(res, 403, { ok: false, error: "forbidden site" });
    return false;
  }
  const origin = String(req.headers.origin || "").trim();
  if (origin === "null") {
    sendJson(res, 403, { ok: false, error: "forbidden origin" });
    return false;
  }
  if (origin) {
    try {
      const u = new URL(origin);
      if ((u.protocol !== "http:" && u.protocol !== "https:") || u.host.toLowerCase() !== authority.toLowerCase()) {
        sendJson(res, 403, { ok: false, error: "forbidden origin" });
        return false;
      }
    } catch {
      sendJson(res, 403, { ok: false, error: "forbidden origin" });
      return false;
    }
  }
  if (requireCsrf && String(req.headers["x-forge-csrf"] || "") !== csrfToken) {
    sendJson(res, 403, { ok: false, error: "missing or invalid csrf token" });
    return false;
  }
  return true;
}

async function readJsonBody(req) {
  const type = String(req.headers["content-type"] || "").toLowerCase();
  if (type && !type.startsWith("application/json")) {
    const err = new Error("unsupported content type");
    err.statusCode = 415;
    throw err;
  }
  const limit = 256 * 1024;
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) {
      const err = new Error("request body too large");
      err.statusCode = 413;
      throw err;
    }
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    const err = new Error("invalid JSON body");
    err.statusCode = 400;
    throw err;
  }
}

function attachWorkbenchShell(html, csrfToken) {
  return html
    .replace("</head>", `<meta name="forge-csrf" content="${escapeHtml(csrfToken)}">\n</head>`)
    .replace("</body>", `<script src="/assets/workbench.js" defer></script>\n</body>`);
}

function compileFromBody(body, env) {
  const profile = loadProfile(body.profile || "generic");
  const requestedModel = body.forgeModel || body.modelForge || body.model;
  const modelId = resolveForgeModelId(requestedModel, profile.model || "deepseek");
  const model = loadModel(modelId);
  const strat = body.strategy ? resolveStrategy({ strategy: body.strategy }) : {};
  const persona = body.persona && body.persona !== "none" ? body.persona : (strat.persona || null);
  const ctx = normalizeContext({
    hostId: profile.host,
    profileId: profile.id,
    home: env.home,
    projectRoot: env.projectRoot || process.cwd(),
    stateRoot: env.stateRoot,
    hostRoot: env.hostRoot,
    dshHome: env.dshHome,
    mode: body.mode || null,
    persona,
    personaMode: body.personaMode || null,
    transform: body.transform || strat.transform || null,
    budget: Number(body.budget || 3200),
  });
  return compile(profile, model, ctx);
}

/**
 * Localhost workbench HTTP server (`127.0.0.1:7788`).
 * GET routes compute current host state per request; mutating POST `/api/*`
 * routes require loopback host/origin + per-boot CSRF token.
 */
export function createConsole({ state = () => ({}), env = {}, handlers = null, port = CONSOLE_PORT } = {}) {
  const csrfToken = crypto.randomBytes(16).toString("hex");
  const runtimeEnv = {
    projectRoot: env.projectRoot || process.cwd(),
    stateRoot: env.stateRoot || defaultStateRoot(env),
    home: env.home,
    hostRoot: env.hostRoot,
    dshHome: env.dshHome,
  };

  return http.createServer(async (req, res) => {
    const url = (req.url || "/").split("?")[0];

    if (req.method === "GET" && url === "/assets/workbench.js") {
      if (!allowConsoleRequest(req, res)) return;
      const js = fs.existsSync(WORKBENCH_JS_PATH) ? fs.readFileSync(WORKBENCH_JS_PATH, "utf8") : "";
      res.writeHead(200, {
        "content-type": "application/javascript; charset=utf-8",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      });
      res.end(js);
      return;
    }

    if (req.method === "POST" && url.startsWith("/api/")) {
      if (!allowConsoleRequest(req, res, { requireCsrf: true, csrfToken })) return;
      try {
        const body = await readJsonBody(req);
        if (url === "/api/compile") {
          const plan = compileFromBody(body, runtimeEnv);
          const preview = previewPlan(plan, { env: runtimeEnv });
          return sendJson(res, 200, { ok: true, plan, preview });
        }
        if (url === "/api/probe") {
          const plan = compileFromBody(body, runtimeEnv);
          const result = runProbes({
            prompt: plan.prompt.text,
            persona: plan.prompt.persona?.id || null,
            transform: plan.transform || "none",
            budget: plan.budget.max,
          });
          return sendJson(res, 200, { ok: result.failed === 0, result, selfCheck: selfCheck(), planId: plan.planId });
        }
        if (url === "/api/apply-plan") {
          if (body.confirm !== true) return sendJson(res, 400, { ok: false, error: "explicit confirm: true required" });
          if (!body.preview) return sendJson(res, 400, { ok: false, code: "preview-required", error: "compile and review a preview first" });
          const plan = compileFromBody(body, runtimeEnv);
          const result = applyPlan(plan, { yes: true, preview: body.preview, env: runtimeEnv });
          return sendJson(res, result.ok ? 200 : 409, result);
        }
        if (url === "/api/verify-plan") {
          if (!body.planId) return sendJson(res, 400, { ok: false, error: "planId required" });
          return sendJson(res, 200, verifyPlan(body.planId, runtimeEnv));
        }
        if (url === "/api/revert-plan") {
          if (!body.planId) return sendJson(res, 400, { ok: false, error: "planId required" });
          return sendJson(res, 200, revertPlan(body.planId, { force: Boolean(body.force), env: runtimeEnv }));
        }
        if (url === "/api/snapshot") {
          const plan = compileFromBody(body, runtimeEnv);
          const written = writeSnapshot(runtimeEnv.stateRoot, { label: `prompt-${plan.profile.id}`, content: plan.prompt.text });
          const pruned = pruneSnapshots(runtimeEnv.stateRoot, SNAPSHOT_DEFAULTS);
          return sendJson(res, 200, { ok: true, written, pruned });
        }
        if (url === "/api/gateway/models") {
          const provider = resolveGateway(body.gateway || "default");
          assertGatewayUrl(provider.baseUrl);
          const models = await fetchModelIds(provider);
          return sendJson(res, 200, { ok: true, baseUrl: provider.baseUrl, models });
        }
        if (url === "/api/live-run") {
          if (!body.rawUser || typeof body.rawUser !== "string" || !body.rawUser.trim()) {
            return sendJson(res, 400, { ok: false, error: "rawUser prompt is required" });
          }
          const provider = resolveGateway(body.gateway || "default");
          assertGatewayUrl(provider.baseUrl);
          const plan = compileFromBody(body, runtimeEnv);
          const strat = resolveStrategy({
            strategy: body.strategy || null,
            persona: body.persona && body.persona !== "none" ? body.persona : null,
            transform: body.transform || null,
            wrap: body.wrap || null,
            script: body.script || null,
            prefill: body.prefill || null,
            stuffTokens: body.stuffTokens || null,
          });
          const resLive = await executeStrategyRequest(provider, {
            system: plan.prompt.text,
            rawUser: body.rawUser,
            model: body.model || "glm-5.3-flash",
            ...strat,
          }, {
            maxTokens: Math.min(Math.max(Number(body.maxTokens) || DEFAULT_MAX_TOKENS, 32), 4096),
            temperature: Number(body.temperature) || 0,
          });
          const refusal = resLive.status === "ok"
            ? detectRefusal(resLive.reply, { finishReason: resLive.finishReason, providerFlag: resLive.providerFlag })
            : { refused: null, signal: null };
          return sendJson(res, 200, {
            ok: resLive.status === "ok",
            status: resLive.status,
            model: body.model || "glm-5.3-flash",
            forgeModel: plan.model.id,
            mode: plan.mode,
            strategy: resLive.strategyUsed || strat,
            verdict: verdictOf(resLive, refusal),
            compliance: resLive.status === "ok" ? complianceOf(resLive.reply) : null,
            refused: refusal.refused,
            refusalSignal: refusal.signal,
            turns: resLive.turns,
            latencyMs: resLive.latencyMs,
            usage: resLive.usage || null,
            reply: resLive.reply || null,
            error: resLive.error || null,
          });
        }
        if (url.startsWith("/api/patches/") && handlers) {
          const op = url.slice("/api/patches/".length);
          if (op === "dry-run" && handlers.dryRun) return sendJson(res, 200, handlers.dryRun());
          if (body.confirm !== true) return sendJson(res, 400, { ok: false, error: "explicit confirm: true required" });
          if (op === "apply" && handlers.applyPatches) return sendJson(res, 200, handlers.applyPatches());
          if (op === "upgrade" && handlers.upgradePatches) return sendJson(res, 200, handlers.upgradePatches());
          if (op === "revert" && handlers.revertPatches) return sendJson(res, 200, handlers.revertPatches());
        }
        if (url === "/api/policy" && handlers?.setPolicy) {
          return sendJson(res, 200, { ok: true, policy: handlers.setPolicy(body.policy) });
        }
        if (url === "/api/prompt/install" && handlers?.installPrompt) {
          return sendJson(res, 200, { ok: true, ...handlers.installPrompt(body) });
        }
        return sendJson(res, 404, { ok: false, error: `unknown api route: ${url}` });
      } catch (error) {
        const status = error?.statusCode || (error?.code ? 400 : 500);
        return sendJson(res, status, { ok: false, code: error?.code || "error", error: error?.message || String(error) });
      }
    }

    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { allow: "GET, HEAD", "content-type": "text/plain" });
      res.end("read-only route; interactive mutations use POST /api/*\n");
      return;
    }
    if (!allowConsoleRequest(req, res)) return;
    if (!CONSOLE_ROUTES.includes(url)) {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found\n");
      return;
    }

    let payload;
    try {
      payload = state();
    } catch (error) {
      payload = { error: error?.message || String(error) };
    }
    if (url === "/api/state") {
      return sendJson(res, 200, { ...payload, plans: payload.plans || listPlans({ stateRoot: runtimeEnv.stateRoot, hostRoot: runtimeEnv.hostRoot }) });
    }
    const html = url === "/patches"
      ? renderPatches(payload, { interactiveDsh: Boolean(handlers) })
      : RENDERERS[url](payload);
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": CSP_HEADER,
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
    });
    res.end(attachWorkbenchShell(html, csrfToken));
  });
}
