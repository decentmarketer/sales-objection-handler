// Runs the built Worker (dist/worker.js) against mocked KV, Claude and PostHog.
// No network, no keys needed: npm test

import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const kbExample = readFileSync(new URL("../examples/posthog/kb.json", import.meta.url), "utf8");
const ORIGIN = "https://www.example.com";

let worker;
let calls;
let modelReply;

function makeEnv({ kb = kbExample, key = "sk-ant-api03-test" } = {}) {
  const store = new Map();
  if (kb != null) store.set("kb", kb);
  return {
    ANTHROPIC_API_KEY: key,
    POSTHOG_PROJECT_TOKEN: "phc_test",
    STATE: {
      store,
      async get(k, type) {
        const v = store.get(k);
        if (v == null) return null;
        return type === "json" ? JSON.parse(v) : v;
      },
      async put(k, v) { store.set(k, v); },
    },
  };
}

function ctx() {
  const p = [];
  return { waitUntil: (x) => p.push(x), done: () => Promise.all(p) };
}

function ask(text, origin = ORIGIN, ip = "1.1.1.1") {
  return new Request("https://w.example/api/objection", {
    method: "POST",
    headers: { Origin: origin, "content-type": "application/json", "CF-Connecting-IP": ip },
    body: JSON.stringify({ text }),
  });
}

beforeEach(async () => {
  // Fresh module per test, so the in-memory knowledge base cache starts empty.
  worker = (await import(`../dist/worker.js?t=${Math.random()}`)).default;
  calls = { anthropic: 0, posthog: [] };
  modelReply = {
    matched_ids: [4, 999],
    category: "competitor",
    talk_track: "Test talk track.",
    concession: "Their UI is nicer.",
    proof_point: null,
    links: {
      comparison: "https://posthog.com/blog/posthog-vs-mixpanel",
      customer_story: "https://made-up.example/story",
      guide: null,
      docs: null,
    },
    discovery_question: "What else do you pay for?",
    confidence: "high",
    gap: false,
    gap_note: null,
  };
  globalThis.fetch = async (url, init) => {
    if (String(url).includes("anthropic")) {
      calls.anthropic++;
      return new Response(JSON.stringify({
        content: [{ type: "text", text: JSON.stringify(modelReply) }],
        usage: { input_tokens: 20, cache_read_input_tokens: 9000, output_tokens: 200 },
      }));
    }
    calls.posthog.push(JSON.parse(init.body));
    return new Response("{}");
  };
});

test("health reports a working setup", async () => {
  const res = await worker.fetch(new Request("https://w.example/health"), makeEnv(), ctx());
  const j = await res.json();
  assert.equal(j.ok, true);
  assert.equal(j.objections, 24);
  assert.deepEqual(j.allowed_origins, ["https://www.example.com", "https://example.com"]);
});

test("health explains a missing knowledge base", async () => {
  const res = await worker.fetch(new Request("https://w.example/health"), makeEnv({ kb: null }), ctx());
  const j = await res.json();
  assert.equal(j.ok, false);
  assert.match(j.kb_error, /kb/);
});

test("health explains invalid JSON", async () => {
  const res = await worker.fetch(new Request("https://w.example/health"), makeEnv({ kb: "{ not json" }), ctx());
  const j = await res.json();
  assert.equal(j.kb_loaded, false);
  assert.match(j.kb_error, /valid JSON/);
});

test("answers, drops unknown ids and strips invented links", async () => {
  const c = ctx();
  const res = await worker.fetch(ask("we use mixpanel"), makeEnv(), c);
  await c.done();
  const j = await res.json();
  assert.equal(res.status, 200);
  assert.deepEqual(j.matched_ids, [4]);
  assert.equal(j.links.comparison, "https://posthog.com/blog/posthog-vs-mixpanel");
  assert.equal(j.links.customer_story, null);
  assert.equal(j.links_removed, 1);
  assert.equal(calls.posthog[0].event, "objection_answered");
});

test("caches answers, and a knowledge base change resets the cache", async () => {
  const env = makeEnv();
  await worker.fetch(ask("We use Mixpanel!"), env, ctx());
  const again = await (await worker.fetch(ask("we use   mixpanel"), env, ctx())).json();
  assert.equal(again.cached, true);
  assert.equal(calls.anthropic, 1);

  // Edit the knowledge base, as a user would in the dashboard.
  const kb = JSON.parse(env.STATE.store.get("kb"));
  kb.meta.version = "2.0.0";
  env.STATE.store.set("kb", JSON.stringify(kb));
  worker = (await import(`../dist/worker.js?t=${Math.random()}`)).default; // simulate the 1-minute reload

  const fresh = await (await worker.fetch(ask("we use mixpanel"), env, ctx())).json();
  assert.equal(fresh.cached, false);
  assert.equal(calls.anthropic, 2);
});

test("blocks origins not in allowed_origins", async () => {
  const res = await worker.fetch(ask("hi", "https://evil.example"), makeEnv(), ctx());
  assert.equal(res.status, 403);
});

test("rate limits after 10 requests a minute", async () => {
  const env = makeEnv();
  let last;
  for (let i = 0; i < 11; i++) last = await worker.fetch(ask(`q${i}`), env, ctx());
  assert.equal(last.status, 429);
});

test("rejects input over 300 characters", async () => {
  const res = await worker.fetch(ask("a".repeat(301)), makeEnv(), ctx());
  assert.equal(res.status, 400);
});

test("explains a missing API key", async () => {
  const j = await (await worker.fetch(ask("we use mixpanel"), makeEnv({ key: "" }), ctx())).json();
  assert.equal(j.gap, true);
  assert.match(j.gap_note, /missing_key/);
});

test("catches a non-Anthropic key, like a pasted PostHog token", async () => {
  const j = await (await worker.fetch(ask("we use mixpanel"), makeEnv({ key: "phc_abc" }), ctx())).json();
  assert.match(j.gap_note, /wrong_key_format/);
});

test("reads keys from a Secrets Store binding", async () => {
  const env = makeEnv();
  env.ANTHROPIC_API_KEY = { get: async () => "sk-ant-usr-test" };
  const j = await (await worker.fetch(ask("we use mixpanel"), env, ctx())).json();
  assert.equal(j.talk_track, "Test talk track.");
});

test("falls back safely when the model returns junk", async () => {
  modelReply = "sorry, no json here";
  globalThis.fetch = async (url) => {
    if (String(url).includes("anthropic")) {
      calls.anthropic++;
      return new Response(JSON.stringify({ content: [{ type: "text", text: "sorry, no json" }], usage: {} }));
    }
    return new Response("{}");
  };
  const j = await (await worker.fetch(ask("we use mixpanel"), makeEnv(), ctx())).json();
  assert.equal(j.gap, true);
  assert.match(j.gap_note, /validation/);
  assert.equal(calls.anthropic, 2); // one retry
});

test("the system prompt uses the company name and examples from the knowledge base", async () => {
  let system = "";
  globalThis.fetch = async (url, init) => {
    if (String(url).includes("anthropic")) {
      system = JSON.parse(init.body).system[0].text;
      return new Response(JSON.stringify({ content: [{ type: "text", text: JSON.stringify(modelReply) }], usage: {} }));
    }
    return new Response("{}");
  };
  await worker.fetch(ask("we use mixpanel"), makeEnv(), ctx());
  assert.match(system, /PostHog's sales team/);
  assert.match(system, /They said Mixpanel already does everything they need/);
  assert.match(system, /SAP Ariba/);
  assert.doesNotMatch(system.split("# Examples")[0], /"examples"/); // examples not duplicated inside the knowledge base block
});
