// ============================================================
// LOKI - manual AI provider control
//
// Pure helpers (no Cloudflare imports, no network) used by worker.js:
//   - persistent per-chat provider mode ("auto" | "omni") in Workers KV
//   - last-known provider state / health recorded after every AI call
//   - Telegram message formatters for /omni, /auto, /ai-status, /providers
//     and for fallback notices
//
// Nothing in here reads or prints API keys or endpoint URLs. Callers pass
// already-redacted text; sanitizeReason() additionally strips URLs.
// ============================================================

// Display names. worker.js uses these exact strings for its routes so the
// names shown to the user can never drift from the real routing table.
export const PROVIDER_NAMES = Object.freeze({
  hostless: "Hostless OmniRoute",
  render: "Render OmniRoute",
  openrouter: "OpenRouter Free"
});

export const PROVIDER_MODE = Object.freeze({
  AUTO: "auto",
  OMNI: "omni"
});

export const MODE_KEY_PREFIX = "provider-mode:";
export const STATE_KEY_PREFIX = "provider-state:";
export const HEALTH_KEY = "provider-health";

// Status/health records are informational; they expire. The MODE does not
// expire: a forced mode must never silently revert to automatic fallback.
const STATE_TTL_SECONDS = 90 * 24 * 60 * 60;

export const REASON_MAX_CHARS = 200;

// ------------------------------------------------------------
// Mode persistence
// ------------------------------------------------------------

export function providerModeKey(chatId) {
  return `${MODE_KEY_PREFIX}${chatId}`;
}

export function providerStateKey(chatId) {
  return `${STATE_KEY_PREFIX}${chatId}`;
}

function hasChatId(chatId) {
  return chatId !== undefined && chatId !== null && chatId !== "";
}

function parseJson(raw) {
  if (typeof raw !== "string" || !raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

// Only an explicit "omni" forces OmniRoute. Anything else is automatic.
// KV read errors are NOT caught: the caller must fail closed.
export async function getProviderMode(kv, chatId) {
  if (!kv || !hasChatId(chatId)) return PROVIDER_MODE.AUTO;
  const raw = await kv.get(providerModeKey(chatId));
  if (!raw) return PROVIDER_MODE.AUTO;
  const parsed = parseJson(raw);
  const value = parsed && typeof parsed === "object" ? parsed.mode : raw;
  return value === PROVIDER_MODE.OMNI ? PROVIDER_MODE.OMNI : PROVIDER_MODE.AUTO;
}

export async function getProviderModeRecord(kv, chatId) {
  if (!kv || !hasChatId(chatId)) return null;
  const parsed = parseJson(await kv.get(providerModeKey(chatId)));
  return parsed && typeof parsed === "object" ? parsed : null;
}

export async function setProviderMode(kv, chatId, mode, meta = {}) {
  if (!kv) throw new Error("Provider mode storage (KV) is not available.");
  if (!hasChatId(chatId)) throw new Error("A chat id is required to set the provider mode.");
  if (mode !== PROVIDER_MODE.AUTO && mode !== PROVIDER_MODE.OMNI) {
    throw new Error("Unknown provider mode.");
  }
  const record = {
    mode,
    updatedAt: new Date(meta.now ?? Date.now()).toISOString(),
    updatedBy: meta.userId === undefined || meta.userId === null ? null : String(meta.userId)
  };
  // No expirationTtl on purpose: the mode is persistent until changed.
  await kv.put(providerModeKey(chatId), JSON.stringify(record));
  return record;
}

// ------------------------------------------------------------
// Text safety
// ------------------------------------------------------------

// Short, single-line, URL-free text that is safe to show in Telegram.
export function sanitizeReason(value, maxChars = REASON_MAX_CHARS) {
  return String(value ?? "")
    .replace(/https?:\/\/\S+/gi, "[url]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxChars);
}

// ------------------------------------------------------------
// Recorded state & health (best effort, never throws)
// ------------------------------------------------------------

async function readJson(kv, key) {
  const parsed = parseJson(await kv.get(key));
  return parsed && typeof parsed === "object" ? parsed : null;
}

export async function readProviderState(kv, chatId) {
  if (!kv || !hasChatId(chatId)) return null;
  return readJson(kv, providerStateKey(chatId));
}

export async function readProviderHealth(kv) {
  if (!kv) return {};
  return (await readJson(kv, HEALTH_KEY)) || {};
}

// outcome = {
//   mode, provider, model,            // provider that answered (null on failure)
//   failures: [{ provider, model, category, status, message }]
// }
// `message` must already be redacted. Returns true when stored.
export async function recordProviderOutcome(kv, chatId, outcome, now = Date.now()) {
  if (!kv || !hasChatId(chatId) || !outcome) return false;
  try {
    const at = new Date(now).toISOString();
    const failures = Array.isArray(outcome.failures) ? outcome.failures : [];

    const state = (await readJson(kv, providerStateKey(chatId))) || {};
    state.mode = outcome.mode || PROVIDER_MODE.AUTO;
    state.updatedAt = at;
    if (outcome.provider) {
      state.active = { provider: outcome.provider, model: outcome.model || null, at };
      state.lastRequestFailed = false;
    } else {
      state.active = null;
      state.lastRequestFailed = true;
    }
    if (failures.length) {
      const last = failures[failures.length - 1];
      state.lastError = {
        provider: last.provider,
        model: last.model || null,
        category: last.category || "unknown",
        status: Number.isFinite(last.status) ? last.status : null,
        message: sanitizeReason(last.message),
        mode: state.mode,
        at
      };
    }
    await kv.put(providerStateKey(chatId), JSON.stringify(state), {
      expirationTtl: STATE_TTL_SECONDS
    });

    const health = await readProviderHealth(kv);
    const entry = (name) => (health[name] ||= {
      successes: 0, failures: 0, consecutiveFailures: 0,
      lastSuccessAt: null, lastFailureAt: null, lastError: null
    });
    for (const f of failures) {
      const h = entry(f.provider);
      h.failures += 1;
      h.consecutiveFailures += 1;
      h.lastFailureAt = at;
      h.lastError = {
        category: f.category || "unknown",
        status: Number.isFinite(f.status) ? f.status : null,
        message: sanitizeReason(f.message)
      };
    }
    if (outcome.provider) {
      const h = entry(outcome.provider);
      h.successes += 1;
      h.consecutiveFailures = 0;
      h.lastSuccessAt = at;
    }
    await kv.put(HEALTH_KEY, JSON.stringify(health), { expirationTtl: STATE_TTL_SECONDS });
    return true;
  } catch {
    return false;
  }
}

// ------------------------------------------------------------
// Message builders
// ------------------------------------------------------------

const E = {
  robot: "\u{1F916}",
  cross: "\u274C",
  check: "\u2705",
  warn: "\u26A0\uFE0F",
  cycle: "\u{1F504}",
  plug: "\u{1F50C}",
  white: "\u26AA",
  lock: "\u{1F512}"
};

export function modeLabel(mode) {
  return mode === PROVIDER_MODE.OMNI
    ? "OMNI (forced OmniRoute, no OpenRouter)"
    : "AUTO (automatic fallback)";
}

function fmtTime(iso) {
  if (!iso) return "never";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "unknown";
  return d.toISOString().replace("T", " ").replace(/\.\d+Z$/, " UTC");
}

function describeError(err) {
  if (!err) return "none recorded";
  const status = err.status ? ` (HTTP ${err.status})` : "";
  const detail = err.message ? `: ${err.message}` : "";
  return `${err.provider || "unknown provider"} - ${err.category || "error"}${status}${detail}`;
}

// configured = { hostless: bool, render: bool, openrouter: bool }
export function formatModeChanged(mode, configured = {}) {
  if (mode === PROVIDER_MODE.OMNI) {
    const lines = [
      `${E.lock} OMNIROUTE MODE ON`,
      "",
      `Order: ${PROVIDER_NAMES.hostless} first, then ${PROVIDER_NAMES.render}.`,
      `${PROVIDER_NAMES.openrouter} is DISABLED while this mode is on.`,
      "Applies to /chat, /coding, /youtube and /search in this chat.",
      "If both OmniRoute endpoints fail you get a clear error and the request is not sent to any other provider.",
      "",
      "Send /auto to restore automatic fallback. The setting is saved until you change it."
    ];
    if (!configured.hostless && !configured.render) {
      lines.push("", `${E.warn} Neither OmniRoute endpoint is configured. Requests will fail until one is set up.`);
    } else if (!configured.hostless) {
      lines.push("", `${E.warn} ${PROVIDER_NAMES.hostless} is not configured; only ${PROVIDER_NAMES.render} will be used.`);
    } else if (!configured.render) {
      lines.push("", `${E.warn} ${PROVIDER_NAMES.render} is not configured; only ${PROVIDER_NAMES.hostless} will be used.`);
    }
    return lines.join("\n");
  }
  return [
    `${E.cycle} AUTOMATIC MODE ON`,
    "",
    `Order: ${PROVIDER_NAMES.hostless} -> ${PROVIDER_NAMES.render} -> ${PROVIDER_NAMES.openrouter}.`,
    "Automatic fallback is restored. You will be told immediately whenever LOKI switches provider.",
    "",
    "Send /omni to force OmniRoute only."
  ].join("\n");
}

// Sent the moment a provider is abandoned in favour of another one.
export function formatFallbackNotice({ from, to, reason, mode, skipped = [] }) {
  const lines = [
    `${E.cycle} PROVIDER FALLBACK`,
    `From: ${from}`,
    `To: ${to}`,
    `Reason: ${sanitizeReason(reason) || "unknown"}`
  ];
  if (skipped.length) lines.push(`Skipped (not configured): ${skipped.join(", ")}`);
  lines.push(`Mode: ${mode === PROVIDER_MODE.OMNI ? "OMNI" : "AUTO"}`);
  return lines.join("\n");
}

// failures: [{ provider, reason }], notConfigured: [providerName]
// The first line is deliberately short: some callers truncate the text.
export function buildOmniFailureMessage({ failures = [], notConfigured = [], reasonMaxChars = REASON_MAX_CHARS }) {
  const lines = [
    "OmniRoute-only mode (/omni): no OmniRoute endpoint could answer. No other provider was used. Send /auto to allow fallback.",
    ""
  ];
  for (const f of failures) lines.push(`- ${f.provider}: ${sanitizeReason(f.reason, reasonMaxChars)}`);
  for (const name of notConfigured) lines.push(`- ${name}: not configured`);
  return lines.join("\n").trim();
}

// info = { mode, state, models: {hostless:[], render:[], openrouter:[]},
//          configured: {hostless, render, openrouter} }
export function formatAiStatus({ mode, state, models = {}, configured = {} }) {
  const order = [
    ["hostless", PROVIDER_NAMES.hostless],
    ["render", PROVIDER_NAMES.render],
    ["openrouter", PROVIDER_NAMES.openrouter]
  ].filter(([id]) => mode !== PROVIDER_MODE.OMNI || id !== "openrouter");

  const nextUp = order.find(([id]) => configured[id]);

  let active;
  let model;
  if (state?.active?.provider) {
    active = `${state.active.provider} (last successful request, ${fmtTime(state.active.at)})`;
    model = state.active.model || "unknown";
  } else if (state?.lastRequestFailed) {
    active = "none - the last request failed";
    model = nextUp ? `${(models[nextUp[0]] || [])[0] || "unknown"} (first choice: ${nextUp[1]})` : "none";
  } else if (nextUp) {
    active = `none yet (first to be tried: ${nextUp[1]})`;
    model = (models[nextUp[0]] || [])[0] || "unknown";
  } else {
    active = "none - no provider is configured";
    model = "none";
  }

  const lines = [
    `${E.robot} AI STATUS`,
    "",
    `Mode: ${modeLabel(mode)}`,
    `Active provider: ${active}`,
    `Selected model: ${model}`,
    `Last connection error: ${describeError(state?.lastError)}`
  ];
  if (state?.lastError?.at) lines.push(`Last error time: ${fmtTime(state.lastError.at)}`);
  lines.push(
    "",
    `Provider order: ${order.map(([, name]) => name).join(" -> ")}`,
    mode === PROVIDER_MODE.OMNI
      ? `${PROVIDER_NAMES.openrouter}: disabled in /omni mode`
      : "Fallback: automatic, you are notified on every switch",
    "",
    "/omni - force OmniRoute   /auto - automatic   /providers - health"
  );
  return lines.join("\n");
}

// providers: [{ id, name, configured, missing: [], models: [], probe, health }]
// probe: { state: ok|auth|rate_limited|server_error|unreachable|timeout, httpStatus, ms, note }
export function formatProviders({ mode, providers }) {
  const lines = [`${E.plug} PROVIDERS`, "", `Mode: ${modeLabel(mode)}`, ""];
  providers.forEach((p, i) => {
    const disabled = mode === PROVIDER_MODE.OMNI && p.id === "openrouter";
    lines.push(`${i + 1}. ${p.name}`);

    if (!p.configured) {
      lines.push(`   ${E.white} Not configured (missing: ${p.missing.join(", ") || "settings"})`);
    } else {
      lines.push(`   ${probeLine(p.probe)}`);
    }
    if (disabled) lines.push(`   ${E.lock} Disabled by /omni mode`);
    if (p.models?.length) lines.push(`   Model: ${p.models.join(", ")}`);

    const h = p.health;
    if (h && (h.lastSuccessAt || h.lastFailureAt)) {
      lines.push(`   Last success: ${fmtTime(h.lastSuccessAt)}`);
      if (h.lastFailureAt) {
        lines.push(`   Last failure: ${fmtTime(h.lastFailureAt)}${h.consecutiveFailures ? ` (${h.consecutiveFailures} in a row)` : ""}`);
        if (h.lastError) {
          const status = h.lastError.status ? ` HTTP ${h.lastError.status}` : "";
          lines.push(`   Last error: ${h.lastError.category}${status}${h.lastError.message ? " - " + h.lastError.message : ""}`);
        }
      }
    } else if (p.configured) {
      lines.push("   No requests recorded yet");
    }
    lines.push("");
  });
  lines.push("Live check = a lightweight request to the provider's model list. It does not use model tokens.");
  return lines.join("\n").trim();
}

function probeLine(probe) {
  if (!probe) return `${E.white} Not checked`;
  const ms = Number.isFinite(probe.ms) ? ` in ${probe.ms} ms` : "";
  switch (probe.state) {
    case "ok":
      return `${E.check} Available (HTTP ${probe.httpStatus}${ms})`;
    case "auth":
      return `${E.warn} Reachable, but credentials were rejected (HTTP ${probe.httpStatus})`;
    case "rate_limited":
      return `${E.warn} Reachable, rate limited (HTTP ${probe.httpStatus})`;
    case "server_error":
      return `${E.cross} Server error (HTTP ${probe.httpStatus}${ms})`;
    case "timeout":
      return `${E.cross} Unreachable: no response in time`;
    case "unreachable":
      return `${E.cross} Unreachable: ${sanitizeReason(probe.note || "network error", 120)}`;
    default:
      return `${E.white} Unknown`;
  }
}

// Maps an HTTP status from a lightweight probe to a probe state.
export function classifyProbeStatus(status) {
  if (status === 401 || status === 403) return "auth";
  if (status === 429) return "rate_limited";
  if (status >= 500) return "server_error";
  // 2xx/3xx, and 404/405 etc.: the host answered (it may just have no
  // model-list endpoint), so it is reachable.
  return "ok";
}
