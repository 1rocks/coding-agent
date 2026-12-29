import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const workerSource = await readFile(new URL("../worker.js", import.meta.url), "utf8");
const requestAiStart = workerSource.indexOf("async function requestAI(");
const requestAiEnd = workerSource.indexOf(
  "// ============================================================\n// CODING PROPOSAL IDEMPOTENCY",
  requestAiStart
);
assert.notEqual(requestAiStart, -1, "requestAI() must exist");
assert.notEqual(requestAiEnd, -1, "requestAI() boundary must exist");
const requestAiSource = workerSource.slice(requestAiStart, requestAiEnd).trim();

function createRequestHarness(responseBody) {
  let payload;
  const context = {
    PROVIDER_NAMES: {
      hostless: "Hostless OmniRoute",
      openrouter: "OpenRouter Free"
    },
    AI_TIMEOUT_MS: 1000,
    CHAT_MAX_TOKENS: 100,
    fetchTextWithTimeout: async (_url, request) => {
      payload = JSON.parse(request.body);
      return {
        response: {
          ok: true,
          status: 200,
          headers: { get: () => "application/json" }
        },
        text: JSON.stringify(responseBody)
      };
    },
    log: () => {},
    // Diagnostic helpers that requestAI() calls. These tests cover payloads and
    // failure behavior; the helpers are covered by diagnostics.test.mjs.
    sanitizeEndpoint: url => url,
    sanitizeUpstreamExcerpt: () => "",
    describeUpstream: () => ({}),
    diagnosticHeaders: () => ({})
  };
  const requestAI = vm.runInNewContext(`(${requestAiSource})`, context);

  return {
    get payload() {
      return payload;
    },
    request: (provider, options = {}) =>
      requestAI(
        "https://provider.example/v1",
        "test-key",
        "test-model",
        [{ role: "user", content: "test request" }],
        {},
        options,
        provider
      )
  };
}

const textResponse = {
  choices: [{ message: { content: "text answer" }, finish_reason: "stop" }]
};

test("Hostless YouTube requests can explicitly disable tool calls", async () => {
  const harness = createRequestHarness(textResponse);
  const result = await harness.request("Hostless OmniRoute", {
    hostlessToolChoice: "none"
  });

  assert.equal(result.answer, "text answer");
  assert.equal(harness.payload.tool_choice, "none");
});

test("Hostless requests without the YouTube option keep the existing payload", async () => {
  const harness = createRequestHarness(textResponse);
  await harness.request("Hostless OmniRoute");

  assert.equal(Object.hasOwn(harness.payload, "tool_choice"), false);
});

test("OpenRouter payload is unchanged even when passed the Hostless option", async () => {
  const harness = createRequestHarness(textResponse);
  await harness.request("OpenRouter Free", { hostlessToolChoice: "none" });

  assert.equal(Object.hasOwn(harness.payload, "tool_choice"), false);
});

test("YouTube transcript analysis opts into the Hostless option at both AI calls", () => {
  const youtubeStart = workerSource.indexOf("async function processYouTube(");
  const promptEnd = workerSource.indexOf("function buildKnowledgePrompt()", youtubeStart);
  assert.notEqual(youtubeStart, -1, "processYouTube() must exist");
  assert.notEqual(promptEnd, -1, "YouTube prompt boundary must exist");

  const youtubeSource = workerSource.slice(youtubeStart, promptEnd);
  assert.equal((youtubeSource.match(/hostlessToolChoice: "none"/g) || []).length, 2);
});

test("empty tool-call responses still fail instead of succeeding without text", async () => {
  const harness = createRequestHarness({
    choices: [{
      message: { content: "", tool_calls: [{ type: "function" }] },
      finish_reason: "tool_calls"
    }]
  });

  await assert.rejects(
    harness.request("Hostless OmniRoute", { hostlessToolChoice: "none" }),
    error => {
      assert.match(error.message, /^AI provider returned no usable text\./);
      assert.match(error.message, /HTTP 200/);
      assert.match(error.message, /finish=tool_calls/);
      assert.match(error.message, /tool_calls=1$/);
      return true;
    }
  );
});
