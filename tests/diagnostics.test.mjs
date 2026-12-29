from pathlib import Path

root = Path("/mnt/data")
tests_dir = root / "tests"
tests_dir.mkdir(exist_ok=True)

test_file = tests_dir / "diagnostics.test.mjs"
test_file.write_text(r'''// LOKI upstream diagnostics tests.
// Requires Node.js 22.15+ (`node --test tests/diagnostics.test.mjs`).
//
// These tests load the Worker source with its Cloudflare-only imports stubbed,
// then exercise requestAI() against mocked upstream responses.

import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { registerHooks } from "node:module";

const workerPath = resolve("worker.js");
const workerUrl = pathToFileURL(workerPath).href;
const workerSource = await readFile(workerPath, "utf8");

const stubs = {
  "cloudflare:workers": `export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }`,
  "./youtube-transcript-providers.mjs": `export const resolveYouTubeContent = async () => null;`,
  "./coding-intent.mjs": `
    export const INTENT = {};
    export const classifyCodingIntent = () => ({});
    export const parseClarificationAnswer = () => null;
    export const extractKeywords = () => [];
    export const buildExcerpts = () => [];
    export const applyEdits = () => ({});
    export const trimHistoryForPrompt = value => value;
  `,
  "./youtube-captions.mjs": `
    export class YouTubeCaptionError extends Error {}
    export const parseYouTubeUrl = () => null;
    export const fetchPlayerResponse = async () => null;
    export const getTranscriptFromPlayer = async () => null;
    export const describeCaptionFailure = () => "";
  `,
  "./provider-control.mjs": `
    export const PROVIDER_NAMES = { hostless: "hostless" };
    export const PROVIDER_MODE = {};
    export const getProviderMode = () => "auto";
    export const setProviderMode = () => {};
    export const readProviderState = () => ({});
    export const readProviderHealth = () => ({});
    export const recordProviderOutcome = () => {};
    export const sanitizeReason = value => String(value ?? "");
    export const classifyProbeStatus = () => ({});
    export const formatModeChanged = () => "";
    export const formatFallbackNotice = () => "";
    export const formatAiStatus = () => "";
    export const formatProviders = () => "";
    export const buildOmniFailureMessage = () => "";
  `
};

registerHooks({
  load(url, context, nextLoad) {
    if (url === workerUrl) {
      return {
        format: "module",
        shortCircuit: true,
        source: workerSource + `
          export {
            requestAI as __test_requestAI,
            safeHeaderValue as __test_safeHeaderValue,
            diagnosticHeaders as __test_diagnosticHeaders
          };
        `
      };
    }
    const specifier = Object.keys(stubs).find(key => {
      try {
        return new URL(key, workerUrl).href === url || key === url;
      } catch {
        return key === url;
      }
    });
    if (specifier) {
      return { format: "module", shortCircuit: true, source: stubs[specifier] };
    }
    return nextLoad(url, context);
  }
});

const worker = await import(`${workerUrl}?diagnostics-tests`);
const requestAI = worker.__test_requestAI;
const safeHeaderValue = worker.__test_safeHeaderValue;
const diagnosticHeaders = worker.__test_diagnosticHeaders;

function mockFetch(response) {
  globalThis.fetch = async () => response;
}

function response(status, body, contentType = "application/json", headers = {}) {
  return new Response(body, {
    status,
    headers: { "content-type": contentType, ...headers }
  });
}

test("safeHeaderValue redacts API keys and bearer credentials", () => {
  const value = safeHeaderValue(
    "Bearer sk-secret-value request=abc123",
    "sk-secret-value"
  );
  assert.doesNotMatch(value, /sk-secret-value/);
  assert.doesNotMatch(value, /Bearer sk-secret-value/);
});

test("diagnosticHeaders returns only present, sanitized diagnostic headers", () => {
  const headers = diagnosticHeaders(new Response("", {
    headers: {
      "server": "cloudflare",
      "cf-ray": "ray-123",
      "x-omniroute-provider": "private-provider",
      "x-omniroute-model": "private-model"
    }
  }), "");
  assert.equal(headers.server, "cloudflare");
  assert.equal(headers.cfRay, "ray-123");
  assert.equal(headers.omnirouteProvider, "private-provider");
  assert.equal(headers.omnirouteModel, "private-model");
});

test("HTTP 502 text/plain is classified as a non-JSON upstream error", async () => {
  mockFetch(response(502, "gateway unavailable", "text/plain"));
  await assert.rejects(
    requestAI("https://example.test/v1", "test-key", "loki-coding", [{ role: "user", content: "test" }]),
    error => {
      assert.equal(error.status, 502);
      assert.equal(error.category, "server_error");
      assert.match(error.message, /^HTTP 502: AI provider returned a non-JSON error response \(text\/plain\)$/);
      assert.equal(error.upstream.bodyKind, "text");
      return true;
    }
  );
});

test("HTTP 502 text/html is classified as a non-JSON upstream error", async () => {
  mockFetch(response(502, "<html><body>gateway error</body></html>", "text/html"));
  await assert.rejects(
    requestAI("https://example.test/v1", "test-key", "loki-coding", [{ role: "user", content: "test" }]),
    error => {
      assert.equal(error.status, 502);
      assert.match(error.message, /non-JSON error response \(text\/html\)/);
      assert.equal(error.upstream.bodyKind, "html");
      return true;
    }
  );
});

test("HTTP 503 JSON preserves the upstream error message", async () => {
  mockFetch(response(503, JSON.stringify({ error: { message: "temporarily unavailable" } })));
  await assert.rejects(
    requestAI("https://example.test/v1", "test-key", "loki-coding", [{ role: "user", content: "test" }]),
    error => {
      assert.equal(error.status, 503);
      assert.equal(error.message, "HTTP 503: temporarily unavailable");
      assert.equal(error.category, "server_error");
      return true;
    }
  );
});

test("HTTP 200 invalid JSON is reported as an invalid response, not an HTTP error", async () => {
  mockFetch(response(200, "not-json", "text/plain"));
  await assert.rejects(
    requestAI("https://example.test/v1", "test-key", "loki-coding", [{ role: "user", content: "test" }]),
    error => {
      assert.equal(error.status, 200);
      assert.equal(error.category, "invalid_response");
      assert.match(error.message, /invalid JSON/);
      return true;
    }
  );
});

test("successful response still returns the assistant text", async () => {
  mockFetch(response(200, JSON.stringify({
    choices: [{ message: { content: "  diagnostic success  " }, finish_reason: "stop" }]
  })));
  const result = await requestAI(
    "https://example.test/v1",
    "test-key",
    "loki-coding",
    [{ role: "user", content: "test" }]
  );
  assert.deepEqual(result, { answer: "diagnostic success", finishReason: "stop" });
});
''', encoding="utf-8")

print(f"Created: {test_file}")
print(f"Size: {test_file.stat().st_size:,} bytes")
