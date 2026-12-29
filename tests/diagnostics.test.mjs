// Run: node --test tests/diagnostics.test.mjs   (Node 22.15 or newer)
import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { existsSync } from "node:fs";

const workerUrl = new URL(process.env.WORKER_PATH || "../worker.js", import.meta.url);

// Stand-ins for the Workers runtime, and for sibling modules only if absent.
const noop = names => names.map(n => `export function ${n}() {}`).join("\n");
const stubs = {
  "cloudflare:workers": "export class DurableObject {}",
  "./youtube-transcript-providers.mjs": noop(["resolveYouTubeContent"]),
  "./coding-intent.mjs": "export const INTENT = {};" + noop(["classifyCodingIntent",
    "parseClarificationAnswer", "extractKeywords", "buildExcerpts", "applyEdits",
    "trimHistoryForPrompt"]),
  "./youtube-captions.mjs": "export class YouTubeCaptionError extends Error {}\n" +
    noop(["parseYouTubeUrl", "fetchPlayerResponse", "getTranscriptFromPlayer",
      "describeCaptionFailure"]),
  "./provider-control.mjs": `
    export const PROVIDER_NAMES = { hostless: "Hostless OmniRoute", render: "Render OmniRoute", openrouter: "OpenRouter Free" };
    export const PROVIDER_MODE = { OMNI: "omni", AUTO: "auto" };
    export const sanitizeReason = (v, n = 200) => String(v).slice(0, n);
  ` + noop(["getProviderMode", "setProviderMode", "readProviderState", "readProviderHealth",
    "recordProviderOutcome", "classifyProbeStatus", "formatModeChanged",
    "formatFallbackNotice", "formatAiStatus", "formatProviders", "buildOmniFailureMessage"])
};

registerHooks({
  resolve(specifier, context, next) {
    const missing = specifier === "cloudflare:workers" ||
      (specifier in stubs && !existsSync(new URL(specifier, workerUrl)));
    return missing
      ? { url: "stub:" + specifier, shortCircuit: true }
      : next(specifier, context);
  },
  load(url, context, next) {
    if (url.startsWith("stub:")) {
      return { format: "module", source: stubs[url.slice(5)], shortCircuit: true };
    }
    if (url !== workerUrl.href) return next(url, context);
    const source = next(url, { ...context, format: "module" }).source.toString();
    // Expose internals to the test without changing the Worker's exports.
    return { format: "module", shortCircuit: true,
      source: source + "\nexport { requestAI, callCodingAI };" };
  }
});

const { requestAI, callCodingAI } = await import(workerUrl.href);

const KEY = "omni-test-key-1234567890";
const env = { OMNIROUTE_BASE_URL: "https://omni.example", OMNIROUTE_API_KEY: KEY, AI_RETRY_BASE_MS: "0" };
const messages = [{ role: "user", content: "hi" }];

function mock(t, body, status, headers) {
  const logs = [];
  const calls = [];
  t.mock.method(console, "log", line => logs.push(JSON.parse(line)));
  t.mock.method(console, "error", () => {});
  t.mock.method(globalThis, "fetch", async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return new Response(body, { status, headers });
  });
  return { logs, calls };
}
const call = () => requestAI("https://omni.example", KEY, "loki-coding", messages, {}, {}, "Hostless OmniRoute");
const rejection = async () => {
  try { await call(); } catch (error) { return error; }
  assert.fail("expected requestAI to reject");
};
const HEADERS = {
  server: "cloudflare",
  "cf-ray": "8f1a2b3c4d5e6f70-ALG",
  "x-request-id": "3f2b8c1e-9d4a-4e7b-a1c2-5f6e7d8c9b0a",
  "x-omniroute-request-id": "omni-req-42",
  "x-omniroute-provider": "example-provider",
  "x-omniroute-model": "example-model",
  "x-omniroute-combo-trace": `a:502>b:502 api_key=${KEY}`
};

for (const [type, body, kind] of [
  ["text/plain", "error code: 502", "text"],
  ["text/html", "<html><body>Bad gateway</body></html>", "html"]
]) {
  test(`HTTP 502 ${type} is a server error, not invalid JSON`, async t => {
    const { logs } = mock(t, body, 502, { "content-type": type, ...HEADERS });
    const error = await rejection();
    assert.equal(error.message, `HTTP 502: AI provider returned a non-JSON error response (${type})`);
    assert.equal(error.category, "server_error");
    assert.equal(error.status, 502);
    assert.equal(error.upstream.bodyKind, kind);
    const entry = logs.find(l => l.event === "ai_response_http_error");
    assert.equal(entry.server, "cloudflare");
    assert.equal(entry.cfRay, HEADERS["cf-ray"]);
    assert.equal(entry.requestId, HEADERS["x-request-id"]);
    assert.equal(entry.omnirouteRequestId, "omni-req-42");
    assert.equal(entry.omnirouteProvider, "example-provider");
    assert.equal(entry.omnirouteModel, "example-model");
    assert.match(entry.omnirouteComboTrace, /a:502>b:502/);
    assert.ok(entry.excerpt.length > 0);
    assert.ok(!JSON.stringify(logs).includes(KEY));
  });
}

test("HTTP 503 JSON keeps its message and logs a redacted, bounded excerpt", async t => {
  const body = JSON.stringify({ error: { message: "temporarily unavailable" },
    api_key: KEY, pad: "word ".repeat(200) });
  const { logs } = mock(t, body, 503, { "content-type": "application/json", server: "nginx" });
  const error = await rejection();
  assert.equal(error.message, "HTTP 503: temporarily unavailable");
  assert.equal(error.category, "server_error");
  const entry = logs.find(l => l.event === "ai_response_unusable");
  assert.equal(entry.server, "nginx");
  assert.ok(entry.excerpt.length > 0 && entry.excerpt.length <= 300);
  assert.ok(!JSON.stringify(logs).includes(KEY));
});

test("HTTP 200 invalid JSON is still reported as invalid JSON", async t => {
  const { logs } = mock(t, '{"choices":[{"content":"private text', 200,
    { "content-type": "application/json" });
  const error = await rejection();
  assert.equal(error.message, "AI provider returned invalid JSON. HTTP 200");
  assert.equal(error.category, "invalid_response");
  assert.ok(logs.some(l => l.event === "ai_response_invalid_json"));
  assert.ok(!JSON.stringify(logs).includes("private text"));
});

test("successful response and request payload are unchanged", async t => {
  const { calls } = mock(t,
    JSON.stringify({ choices: [{ message: { content: " ok " }, finish_reason: "stop" }] }),
    200, { "content-type": "application/json" });
  assert.deepEqual(await call(), { answer: "ok", finishReason: "stop" });
  assert.deepEqual(calls[0].body,
    { model: "loki-coding", messages, max_tokens: 4000, temperature: 0.2 });
});

test("/coding: three 502 attempts, diagnostics shown, body kept out of Telegram", async t => {
  const { logs, calls } = mock(t, "upstream-secret-detail", 502,
    { "content-type": "text/plain", ...HEADERS });
  const result = await callCodingAI(env, messages, 1);
  assert.equal(calls.length, 3);
  assert.ok(calls.every(c => c.body.model === "loki-coding" &&
    c.body.tool_choice === "none" && c.body.stream === false));
  for (const label of ["HTTP 502", "text/plain", "Server: cloudflare", "CF-Ray:",
    "X-Request-ID:", "X-OmniRoute-Request-ID:"]) {
    assert.ok(result.error.includes(label), label);
  }
  for (const hidden of ["X-OmniRoute-Provider", "X-OmniRoute-Model", "X-OmniRoute-Combo-Trace",
    "example-provider", "example-model", "a:502>b:502"]) {
    assert.ok(!result.error.includes(hidden), hidden);
  }
  assert.ok(!result.error.includes("upstream-secret-detail"));
  assert.ok(!result.error.includes("invalid JSON"));
  assert.ok(!result.error.includes(KEY));
  const failed = logs.filter(l => l.event === "coding_ai_attempt_failed");
  assert.equal(failed.length, 3);
  assert.equal(failed[2].cfRay, HEADERS["cf-ray"]);
  assert.equal(failed[2].omnirouteProvider, "example-provider");
  assert.equal(failed[2].omnirouteModel, "example-model");
  assert.equal(failed[2].omnirouteComboTrace, "a:502>b:502 api_key=[REDACTED]");
  assert.equal(failed[2].excerpt, "upstream-secret-detail");
});
