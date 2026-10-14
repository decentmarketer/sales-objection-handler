// Sales Objection Handler: Cloudflare Worker
//
// POST /api/objection  { "text": "...", "distinct_id"?: "...", "session_id"?: "..." }
// GET  /health         setup check: is the knowledge base loaded, is the key set, which origins are allowed
//
// The knowledge base is NOT in this file. It lives in Workers KV under the key "kb",
// so you can update it from the Cloudflare dashboard without touching code.
//
// Guardrails:
// - CORS locked to your site's origins
// - Per-IP rate limit
// - Daily spend cap in USD
// - Answer cache (resets automatically when the knowledge base changes)
// - Links not in the knowledge base are stripped from answers
// - Optional: every answer logged to PostHog as "objection_answered"

import { buildSystemPrompt } from "./prompt.js";

// Defaults. Override any of these with a Worker variable of the same name,
// or with the "settings" block in your knowledge base (see README).
const DEFAULTS = {
  MODEL: "claude-haiku-4-5-20251001",
  DAILY_BUDGET_USD: "2",
  RATE_LIMIT_PER_MINUTE: "10",
  POSTHOG_HOST: "https://eu.i.posthog.com",
};

const MAX_INPUT_CHARS = 300;
const MAX_OUTPUT_TOKENS = 600;
const CACHE_TTL_SECONDS = 60 * 60 * 24 * 7; // 7 days
const KB_RELOAD_MS = 60 * 1000; // re-check KV for a new knowledge base every minute

// Claude Haiku 4.5 prices, USD per million tokens. Used for the daily spend cap.
// Source: https://platform.claude.com/docs/en/about-claude/pricing
const PRICE = { input: 1.0, cacheWrite1h: 2.0, cacheRead: 0.1, output: 5.0 };

const CATEGORIES = new Set(["competitor", "pricing", "product", "security", "enterprise", "process", "none"]);
const CONFIDENCE = new Set(["high", "medium", "low"]);
const LINK_KEYS = ["comparison", "customer_story", "guide", "docs"];

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin") || "";

    let state = null;
    let kbError = null;
    try {
      state = await loadKB(env);
    } catch (err) {
      kbError = err.message;
    }

    const origins = allowedOrigins(env, state);
    const cors = origins.includes(origin) ? corsHeaders(origin) : null;

    if (request.method === "OPTIONS") {
      return new Response(null, { status: cors ? 204 : 403, headers: cors || {} });
    }

    if (url.pathname === "/health" && request.method === "GET") {
      const keySet = !!(await readSecret(env.ANTHROPIC_API_KEY));
      return json({
        ok: !!state && keySet && origins.length > 0,
        kb_loaded: !!state,
        kb_error: kbError || (state ? null : "No KV key named 'kb'. Paste your knowledge base into Workers KV."),
        objections: state ? state.kb.objections.length : 0,
        api_key_set: keySet,
        allowed_origins: origins,
      }, 200, cors);
    }

    if (url.pathname !== "/api/objection" || request.method !== "POST") {
      return json({ error: "Not found" }, 404, cors);
    }
    if (!cors) return json({ error: "Origin not allowed" }, 403);
    if (!state) return json({ error: "The tool isn't set up yet. Knowledge base missing." }, 503, cors);

    const { kb } = state;

    // 1. Rate limit per IP.
    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    if (!(await allowRequest(env, kb, ip))) {
      return json({ error: "Too many requests. Try again in a minute." }, 429, cors);
    }

    // 2. Validate input.
    let body;
    try {
      body = await request.json();
    } catch {
      return json({ error: "Body must be JSON." }, 400, cors);
    }
    const text = typeof body.text === "string" ? body.text.trim() : "";
    if (!text) return json({ error: "Type an objection." }, 400, cors);
    if (text.length > MAX_INPUT_CHARS) {
      return json({ error: `Keep it under ${MAX_INPUT_CHARS} characters.` }, 400, cors);
    }

    const distinctId = cleanId(body.distinct_id) || `worker-${crypto.randomUUID()}`;
    const sessionId = cleanId(body.session_id);
    const started = Date.now();

    // 3. Cache lookup. The key includes the knowledge base version,
    // so editing the knowledge base clears old answers automatically.
    const cacheKey = `answer:${state.hash.slice(0, 12)}:${await sha256(normalize(text))}`;
    const cached = await env.STATE.get(cacheKey, "json");
    if (cached) {
      ctx.waitUntil(logAnswer(env, kb, distinctId, sessionId, text, cached, {
        cached: true, latency_ms: Date.now() - started, cost_usd: 0,
      }));
      return json({ ...cached, cached: true }, 200, cors);
    }

    // 4. Daily spend cap.
    const spendKey = `spend:${today()}`;
    const spent = parseFloat((await env.STATE.get(spendKey)) || "0");
    const budget = parseFloat(setting(env, kb, "DAILY_BUDGET_USD", "daily_budget_usd"));
    if (spent >= budget) {
      return json({ error: "Daily budget reached. Back tomorrow." }, 503, cors);
    }

    // 5. Ask the model. Retry once on bad output or a temporary API error.
    let answer = null;
    let cost = 0;
    let errorCode = null;
    let errorDetail = null;
    for (let attempt = 0; attempt < 2 && !answer; attempt++) {
      try {
        const { raw, usage } = await callClaude(env, kb, state.prompt, text);
        cost += costOf(usage);
        answer = validate(raw, kb, state.urls);
        if (!answer) {
          errorCode = "invalid_output";
          errorDetail = raw.slice(0, 200);
        }
      } catch (err) {
        errorCode = typeof err.status === "string"
          ? err.status
          : err.status ? `anthropic_${err.status}` : "network";
        errorDetail = err.message.slice(0, 300);
        console.error("Model call failed:", errorCode, errorDetail);
        if (typeof err.status === "string") break;
        if (err.status && err.status < 500 && err.status !== 429) break;
      }
    }

    // Record spend even if validation failed. Tokens were still billed.
    ctx.waitUntil(env.STATE.put(spendKey, String(spent + cost), { expirationTtl: 60 * 60 * 48 }));

    const result = answer || fallback(kb, errorCode);

    if (answer) {
      ctx.waitUntil(env.STATE.put(cacheKey, JSON.stringify(answer), { expirationTtl: CACHE_TTL_SECONDS }));
    }

    ctx.waitUntil(logAnswer(env, kb, distinctId, sessionId, text, result, {
      cached: false,
      latency_ms: Date.now() - started,
      cost_usd: round(cost, 5),
      fallback: !answer,
      error_code: answer ? null : errorCode,
      error_detail: answer ? null : errorDetail,
    }));

    return json({ ...result, cached: false }, 200, cors);
  },
};

// ---------- Knowledge base ----------

let KB_CACHE = null; // { raw, hash, kb, prompt, urls, checkedAt }

async function loadKB(env) {
  const now = Date.now();
  if (KB_CACHE && now - KB_CACHE.checkedAt < KB_RELOAD_MS) return KB_CACHE;

  const raw = await env.STATE.get("kb");
  if (!raw) {
    KB_CACHE = null;
    return null;
  }
  if (KB_CACHE && KB_CACHE.raw === raw) {
    KB_CACHE.checkedAt = now;
    return KB_CACHE;
  }

  let kb;
  try {
    kb = JSON.parse(raw);
  } catch (err) {
    throw new Error(`The 'kb' value in KV isn't valid JSON: ${err.message}`);
  }
  if (!kb || !Array.isArray(kb.objections) || kb.objections.length === 0) {
    throw new Error("The knowledge base needs an 'objections' array with at least one objection.");
  }

  KB_CACHE = {
    raw,
    hash: await sha256(raw),
    kb,
    prompt: buildSystemPrompt(kb),
    urls: collectUrls(kb),
    checkedAt: now,
  };
  return KB_CACHE;
}

// A Worker variable wins over the knowledge base "settings" block, which wins over the default.
function setting(env, kb, envKey, kbKey) {
  if (env[envKey] != null && env[envKey] !== "") return String(env[envKey]);
  const s = kb && kb.settings;
  if (s && s[kbKey] != null && s[kbKey] !== "") return String(s[kbKey]);
  return DEFAULTS[envKey];
}

function allowedOrigins(env, state) {
  let v = env.ALLOWED_ORIGINS;
  if (!v && state && state.kb.settings) v = state.kb.settings.allowed_origins;
  if (!v) return [];
  const list = Array.isArray(v) ? v : String(v).split(",");
  return list.map((s) => String(s).trim().replace(/\/$/, "")).filter(Boolean);
}

function fallback(kb, errorCode) {
  const fl = (kb.settings && kb.settings.fallback_links) || {};
  return {
    matched_ids: [],
    category: "none",
    talk_track: "The tool couldn't produce a reliable answer this time. Better to check the source pages than guess.",
    concession: null,
    proof_point: null,
    links: {
      comparison: fl.comparison || null,
      customer_story: null,
      guide: fl.guide || null,
      docs: fl.docs || null,
    },
    discovery_question: "Can you tell me more about what's behind that concern?",
    confidence: "low",
    gap: true,
    gap_note: errorCode === "invalid_output"
      ? "Model output failed validation."
      : `Model unavailable (${errorCode}).`,
  };
}

// ---------- Model ----------

// Reads a secret from a plain Worker secret (a string)
// or a Secrets Store binding (an object with an async get()).
async function readSecret(binding) {
  try {
    if (typeof binding === "string") return binding.trim();
    if (binding && typeof binding.get === "function") {
      const v = await binding.get();
      return typeof v === "string" ? v.trim() : "";
    }
  } catch (err) {
    console.error("Secret read failed:", err.message);
  }
  return "";
}

async function callClaude(env, kb, systemPrompt, text) {
  const key = await readSecret(env.ANTHROPIC_API_KEY);
  if (!key) {
    const err = new Error("ANTHROPIC_API_KEY is missing or empty. Check the secret or Secrets Store binding name.");
    err.status = "missing_key";
    throw err;
  }
  if (!key.startsWith("sk-ant-")) {
    const err = new Error("ANTHROPIC_API_KEY doesn't look like an Anthropic API key. It should start with sk-ant-.");
    err.status = "wrong_key_format";
    throw err;
  }

  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "x-api-key": key,
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: setting(env, kb, "MODEL", "model"),
      max_tokens: MAX_OUTPUT_TOKENS,
      temperature: 0.2,
      system: [
        {
          type: "text",
          text: systemPrompt,
          // 1-hour cache: traffic is usually sparse, so the 5-minute default would expire between visits.
          cache_control: { type: "ephemeral", ttl: "1h" },
        },
      ],
      messages: [{ role: "user", content: `<rep_input>${escapeTags(text)}</rep_input>` }],
    }),
  });

  if (!res.ok) {
    const detail = await res.text();
    const err = new Error(`Anthropic API ${res.status}: ${detail.slice(0, 280)}`);
    err.status = res.status;
    throw err;
  }

  const data = await res.json();
  const raw = (data.content || []).filter((b) => b.type === "text").map((b) => b.text).join("");
  return { raw, usage: data.usage || {} };
}

function costOf(usage) {
  const m = 1_000_000;
  return (
    ((usage.input_tokens || 0) * PRICE.input) / m +
    ((usage.cache_creation_input_tokens || 0) * PRICE.cacheWrite1h) / m +
    ((usage.cache_read_input_tokens || 0) * PRICE.cacheRead) / m +
    ((usage.output_tokens || 0) * PRICE.output) / m
  );
}

// ---------- Validation ----------

function validate(raw, kb, allowedUrls) {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start === -1 || end <= start) return null;

  let o;
  try {
    o = JSON.parse(raw.slice(start, end + 1));
  } catch {
    return null;
  }

  if (typeof o.talk_track !== "string" || !o.talk_track.trim()) return null;
  if (typeof o.gap !== "boolean") return null;

  const validIds = new Set(kb.objections.map((x) => x.id));
  const matched = Array.isArray(o.matched_ids) ? o.matched_ids.filter((id) => validIds.has(id)) : [];

  // Strip any link the model invented.
  const links = {};
  let linksRemoved = 0;
  for (const k of LINK_KEYS) {
    const v = o.links && o.links[k];
    if (typeof v === "string" && allowedUrls.has(v)) {
      links[k] = v;
    } else {
      if (v) linksRemoved++;
      links[k] = null;
    }
  }

  return {
    matched_ids: matched,
    category: CATEGORIES.has(o.category) ? o.category : "none",
    talk_track: o.talk_track.trim(),
    concession: strOrNull(o.concession),
    proof_point: strOrNull(o.proof_point),
    links,
    discovery_question: strOrNull(o.discovery_question),
    confidence: CONFIDENCE.has(o.confidence) ? o.confidence : "low",
    gap: o.gap,
    gap_note: strOrNull(o.gap_note),
    links_removed: linksRemoved,
  };
}

// ---------- Logging ----------

// Always writes one line to Workers Logs. Also sends to PostHog if a token is set.
async function logAnswer(env, kb, distinctId, sessionId, text, result, extra) {
  const properties = {
    objection_text: text,
    matched_ids: result.matched_ids,
    category: result.category,
    confidence: result.confidence,
    gap: result.gap,
    gap_note: result.gap_note,
    links_removed: result.links_removed || 0,
    ...extra,
  };

  console.log(JSON.stringify({ event: "objection_answered", ...properties }));

  const token = await readSecret(env.POSTHOG_PROJECT_TOKEN);
  if (!token) return;

  const ph = { $process_person_profile: false, ...properties };
  if (sessionId) ph.$session_id = sessionId; // joins the event to the visitor's session replay

  try {
    await fetch(`${setting(env, kb, "POSTHOG_HOST", "posthog_host")}/i/v0/e/`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        api_key: token,
        event: "objection_answered",
        distinct_id: distinctId,
        properties: ph,
        timestamp: new Date().toISOString(),
      }),
    });
  } catch (err) {
    console.error("PostHog log failed:", err.message);
  }
}

// ---------- Helpers ----------

// Uses the Workers rate limiting binding if present (Wrangler setup).
// Otherwise a per-IP, per-minute counter in KV (dashboard setup). Approximate under bursts.
async function allowRequest(env, kb, ip) {
  if (env.RATE_LIMITER && typeof env.RATE_LIMITER.limit === "function") {
    const { success } = await env.RATE_LIMITER.limit({ key: ip });
    return success;
  }
  const limit = parseInt(setting(env, kb, "RATE_LIMIT_PER_MINUTE", "rate_limit_per_minute"), 10);
  const minute = Math.floor(Date.now() / 60000);
  const key = `rl:${ip}:${minute}`;
  const count = parseInt((await env.STATE.get(key)) || "0", 10);
  if (count >= limit) return false;
  await env.STATE.put(key, String(count + 1), { expirationTtl: 120 });
  return true;
}

function corsHeaders(origin) {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "content-type",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

function json(data, status, headers) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", ...(headers || {}) },
  });
}

function collectUrls(node, set = new Set()) {
  if (typeof node === "string") {
    if (node.startsWith("https://")) set.add(node);
  } else if (Array.isArray(node)) {
    node.forEach((n) => collectUrls(n, set));
  } else if (node && typeof node === "object") {
    Object.values(node).forEach((n) => collectUrls(n, set));
  }
  return set;
}

function normalize(text) {
  return text.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, "").replace(/\s+/g, " ").trim();
}

async function sha256(s) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function escapeTags(s) {
  return s.replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function cleanId(v) {
  return typeof v === "string" && /^[\w.\-:]{1,200}$/.test(v) ? v : null;
}

function strOrNull(v) {
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

function today() {
  return new Date().toISOString().slice(0, 10);
}

function round(n, d) {
  const f = 10 ** d;
  return Math.round(n * f) / f;
}
