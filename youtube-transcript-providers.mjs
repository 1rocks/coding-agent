Is that the mjs file because first lines feels weird 

============================================================
// LOKI - YouTube transcript providers (Cloudflare Workers compatible)
//
// Why this exists
//   Fetching the YouTube watch page and its caption URLs from a Cloudflare
//   Worker fails in two ways that no parser can fix:
//     - HTTP 429 on the watch page (datacenter IP is rate-limited)
//     - HTTP 200 with an EMPTY caption body (YouTube withholds caption data
//       from clients that do not present its proof-of-origin token)
//   So the direct route can no longer be the only route.
//
// Routes (order is configurable with YT_TRANSCRIPT_PROVIDERS, default
// "supadata,direct"):
//   supadata  A documented, keyed third-party transcript API. Called with
//             mode=native: it only returns captions that already exist, it
//             never generates a transcript with AI.
//   direct    The watch-page route in ./youtube-captions.mjs.
//   A provider without credentials is skipped, not treated as an error. When
//   the external provider succeeds, the YouTube watch page is never requested.
//
// What this deliberately does NOT do
//   No proxy rotation, no cookies, no PO-token generation, no spoofed client
//   identities, no Whisper/FFmpeg. If every route fails we say why, per route.
//
// Pure ES module: only fetch / URL / AbortController, so it runs in a Worker
// and under `node --test`.
// ============================================================
import {
  YT_ERROR,
  YouTubeCaptionError,
  makeContext,
  requestWithRetry,
  fetchPlayerResponse,
  getTranscriptFromPlayer,
  decodeHtmlEntities,
  formatTimestamp
} from "./youtube-captions.mjs";
export const KNOWN_PROVIDERS = Object.freeze(["supadata", "direct"]);
export const DEFAULT_PROVIDER_ORDER = "supadata,direct";
export const DEFAULT_SUPADATA_BASE_URL = "https://api.supadata.ai/v1";
const PROVIDER_REQUEST_DEFAULTS = Object.freeze({
  timeoutMs: 20000,
  maxAttempts: 2,       // transient (5xx / timeout / network) only; never 4xx
  retryBaseMs: 500,
  jobPollIntervalMs: 1000,
  jobTimeoutMs: 25000,
  metadataTimeoutMs: 8000,
  maxVideoSeconds: 4 * 60 * 60
});
const ERROR_TOKEN = /^[a-z0-9][a-z0-9_-]{0,48}$/i;
// ------------------------------------------------------------
// Configuration
// ------------------------------------------------------------
function cleanString(value) {
  return typeof value === "string" ? value.trim() : "";
}
function httpsBaseUrl(value, fallback) {
  const raw = cleanString(value);
  if (!raw) return { url: fallback, valid: true };
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:") return { url: fallback, valid: false };
    return { url: u.toString().replace(/\/+$/, ""), valid: true };
  } catch {
    return { url: fallback, valid: false };
  }
}
// Reads configuration from the Worker `env`. Never throws and never logs.
//   YT_TRANSCRIPT_PROVIDERS  comma-separated route order (default "supadata,direct")
//   SUPADATA_API_KEY         secret; enables the supadata route
//   SUPADATA_BASE_URL        optional https override (default api.supadata.ai/v1)
//   YOUTUBE_API_KEY          optional secret; richer metadata via YouTube Data API v3
//   YT_TRANSCRIPT_LANG       preferred caption language (default "en")
export function getTranscriptConfig(env = {}) {
  const requested = cleanString(env?.YT_TRANSCRIPT_PROVIDERS || DEFAULT_PROVIDER_ORDER)
    .toLowerCase()
    .split(",")
    .map(s => s.trim())
    .filter(Boolean);
  const providers = [];
  const ignored = [];
  for (const name of requested) {
    if (!KNOWN_PROVIDERS.includes(name)) ignored.push(name);
    else if (!providers.includes(name)) providers.push(name);
  }
  if (!providers.length) providers.push(...DEFAULT_PROVIDER_ORDER.split(","));
  const base = httpsBaseUrl(env?.SUPADATA_BASE_URL, DEFAULT_SUPADATA_BASE_URL);
  const language = cleanString(env?.YT_TRANSCRIPT_LANG).toLowerCase();
  return {
    providers,
    ignoredProviders: ignored,
    supadataKey: cleanString(env?.SUPADATA_API_KEY),
    supadataBaseUrl: base.url,
    supadataBaseUrlValid: base.valid,
    youtubeApiKey: cleanString(env?.YOUTUBE_API_KEY),
    language: /^[a-z]{2,3}(-[a-z0-9]{2,8})?$/.test(language) ? language.split("-")[0] : "en"
  };
}
export function hasExternalProvider(config) {
  return config.providers.includes("supadata") && Boolean(config.supadataKey);
}
// ------------------------------------------------------------
// Supadata
// ------------------------------------------------------------
// Safe extract of the provider's machine-readable error token (e.g.
// "limit-exceeded"). Free text from the provider is never forwarded.
function errorToken(bodyText) {
  try {
    const body = JSON.parse(bodyText);
    const token = typeof body?.error === "string" ? body.error : "";
    return ERROR_TOKEN.test(token) ? token.toLowerCase() : "";
  } catch {
    return "";
  }
}
function providerStatusError(res, label) {
  const token = errorToken(res.text);
  const detail = token ? ` [${token}]` : "";
  const status = res.status;
  if (token === "transcript-unavailable") {
    return new YouTubeCaptionError(
      YT_ERROR.NO_TRACKS,
      `The transcript provider reports no captions exist for this video${detail}.`,
      { status, hint: "The video has no captions, or the uploader disabled them." }
    );
  }
  switch (status) {
    case 206:
      return new YouTubeCaptionError(
        YT_ERROR.NO_TRACKS,
        "The transcript provider reports no captions exist for this video.",
        { status, hint: "The video has no captions, or the uploader disabled them." }
      );
    case 401:
      return new YouTubeCaptionError(
        YT_ERROR.PROVIDER_AUTH,
        `The ${label} rejected the API key (HTTP 401)${detail}.`,
        { status, hint: "Check the SUPADATA_API_KEY secret. This is a configuration problem, not a YouTube block." }
      );
    case 402:
      return new YouTubeCaptionError(
        YT_ERROR.PROVIDER_QUOTA,
        `The ${label} reports the account is out of credits (HTTP 402)${detail}.`,
        { status, hint: "Top up or upgrade the provider plan. This is not a YouTube block." }
      );
    case 403:
      return new YouTubeCaptionError(
        YT_ERROR.PROVIDER_FORBIDDEN,
        `The ${label} refused the request (HTTP 403)${detail}.`,
        {
          status,
          hint: "The video is login-required, members-only, age- or region-restricted, or the key lacks access. " +
            "Retrying will not change this."
        }
      );
    case 404:
    case 410:
      return new YouTubeCaptionError(
        YT_ERROR.UNAVAILABLE,
        `Video is unavailable or private (the ${label} returned HTTP ${status})${detail}.`,
        { status }
      );
    case 429:
      return new YouTubeCaptionError(
        YT_ERROR.PROVIDER_RATE_LIMITED,
        `The ${label} is rate-limiting this Worker (HTTP 429)${detail}.`,
        { status, hint: "This is the transcript provider's limit, not YouTube's. Wait before retrying." }
      );
    default:
      return new YouTubeCaptionError(
        YT_ERROR.PROVIDER_ERROR,
        `The ${label} failed (HTTP ${status})${detail}.`,
        { status }
      );
  }
}
function parseJsonBody(res, label) {
  try {
    return JSON.parse(res.text);
  } catch {
    throw new YouTubeCaptionError(
      YT_ERROR.PROVIDER_ERROR,
      `The ${label} returned a response that is not JSON (HTTP ${res.status}).`,
      { status: res.status }
    );
  }
}
// Supadata: content[] of { text, offset (ms), duration (ms), lang }.
export function normalizeSupadataContent(body) {
  const content = body?.content;
  if (!Array.isArray(content)) {
    throw new YouTubeCaptionError(
      YT_ERROR.PROVIDER_ERROR,
      "The transcript provider response had no segment list."
    );
  }
  const segments = content
    .map((item, index) => {
      if (!item || typeof item.text !== "string") return null;
      const text = decodeHtmlEntities(item.text).replace(/\s+/g, " ").trim();
      const start = Number(item.offset) / 1000;
      const duration = Number(item.duration);
      if (!text || !Number.isFinite(start) || start < 0 || start > 7 * 24 * 3600) return null;
      return { start, duration: Number.isFinite(duration) && duration >= 0 ? duration / 1000 : 0, text, index };
    })
    .filter(Boolean)
    .sort((a, b) => a.start - b.start || a.index - b.index)
    .map(({ start, duration, text }) => ({ start, duration, text }));
  if (!segments.length) {
    throw new YouTubeCaptionError(
      YT_ERROR.ALL_EMPTY,
      "The transcript provider returned an empty transcript (no usable segments).",
      { hint: "The provider answered successfully but the captions contained no text." }
    );
  }
  const lang = typeof body.lang === "string" && /^[a-zA-Z-]{2,12}$/.test(body.lang) ? body.lang : null;
  return { segments, language: lang };
}
async function waitForSupadataJob(ctx, base, jobId, headers) {
  const deadline = Date.now() + ctx.opts.jobTimeoutMs;
  const label = "transcript provider job check";
  // Job ids are opaque; encode them so they cannot alter the request path.
  const url = `${base}/transcript/${encodeURIComponent(jobId)}`;
  while (Date.now() < deadline && ctx.timeLeft() > 0) {
    await ctx.sleep(ctx.opts.jobPollIntervalMs);
    const res = await requestWithRetry(ctx, url, headers, label);
    if (res.status !== 200) throw providerStatusError(res, label);
    const body = parseJsonBody(res, label);
    const status = String(body?.status || "");
    if (status === "completed") return body.result && typeof body.result === "object" ? body.result : body;
    if (status === "failed") {
      const token = errorToken(JSON.stringify({ error: body?.error?.error ?? body?.error }));
      throw new YouTubeCaptionError(
        YT_ERROR.PROVIDER_ERROR,
        `The transcript provider job failed${token ? ` [${token}]` : ""}.`
      );
    }
  }
  throw new YouTubeCaptionError(YT_ERROR.TIMEOUT, "The transcript provider job did not finish in time.");
}
export async function fetchSupadataTranscript(videoId, config, options = {}) {
  if (!config?.supadataKey) {
    throw new YouTubeCaptionError(
      YT_ERROR.PROVIDER_NOT_CONFIGURED, "No transcript provider API key is configured."
    );
  }
  const ctx = makeContext({ ...PROVIDER_REQUEST_DEFAULTS, ...options });
  const label = "transcript provider request";
  const headers = { "x-api-key": config.supadataKey, Accept: "application/json" };
  const base = config.supadataBaseUrl || DEFAULT_SUPADATA_BASE_URL;
  const query = new URLSearchParams({
    url: `https://www.youtube.com/watch?v=${videoId}`,
    lang: options.preferredLanguage || config.language || "en",
    text: "false",
    mode: "native" // existing captions only; never AI generation
  });
  let res;
  try {
    res = await requestWithRetry(ctx, `${base}/transcript?${query}`, headers, label);
  } catch (error) {
    // 5xx after retries surfaces as a generic HTTP error; attribute it to the provider.
    if (error instanceof YouTubeCaptionError && error.code === YT_ERROR.HTTP_ERROR) {
      throw new YouTubeCaptionError(YT_ERROR.PROVIDER_ERROR, error.message, { status: error.status });
    }
    throw error;
  }
  let body;
  if (res.status === 202) {
    const accepted = parseJsonBody(res, label);
    if (typeof accepted?.jobId !== "string" || !accepted.jobId) {
      throw new YouTubeCaptionError(YT_ERROR.PROVIDER_ERROR, "The transcript provider accepted the job without an id.");
    }
    body = await waitForSupadataJob(ctx, base, accepted.jobId, headers);
  } else if (res.status === 200) {
    body = parseJsonBody(res, label);
  } else {
    throw providerStatusError(res, label);
  }
  const { segments, language } = normalizeSupadataContent(body);
  return {
    language,
    source: "external:supadata",
    format: "provider-json",
    segments,
    text: segments.map(s => `[${formatTimestamp(s.start)}] ${s.text}`).join("\n"),
    attempts: { tracksTried: 1, requests: ctx.requests }
  };
}
// ------------------------------------------------------------
// Metadata that does not need the watch page
// ------------------------------------------------------------
export function parseIsoDuration(value) {
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(String(value || ""));
  if (!m) return 0;
  return Number(m[1] || 0) * 86400 + Number(m[2] || 0) * 3600 + Number(m[3] || 0) * 60 + Number(m[4] || 0);
}
export function blankMetadata(videoId) {
  return {
    videoId,
    title: `YouTube video ${videoId}`,
    channel: "",
    channelId: "",
    description: "",
    durationSeconds: 0,
    publishedAt: null,
    viewCount: null
  };
}
// Same shape the worker has always produced from the watch-page player data.
export function metadataFromPlayer(videoId, player) {
  const details = player?.videoDetails || {};
  const micro = player?.microformat?.playerMicroformatRenderer || {};
  return {
    videoId,
    title: details.title || "Untitled video",
    channel: details.author || "",
    channelId: details.channelId || "",
    description: String(details.shortDescription || "").slice(0, 5000),
    durationSeconds: Number(details.lengthSeconds || 0),
    publishedAt: micro.publishDate || micro.uploadDate || null,
    viewCount: details.viewCount || null
  };
}
async function metadataFromDataApi(ctx, videoId, apiKey) {
  // Key travels in a header, never in the URL, so it cannot leak through logs.
  const url = `https://www.googleapis.com/youtube/v3/videos?part=snippet,contentDetails,statistics&id=${videoId}`;
  const res = await requestWithRetry(ctx, url, { "x-goog-api-key": apiKey, Accept: "application/json" }, "metadata request");
  if (res.status !== 200) return null;
  let item;
  try {
    item = JSON.parse(res.text)?.items?.[0];
  } catch {
    return null;
  }
  if (!item?.snippet?.title) return null;
  return {
    videoId,
    title: String(item.snippet.title),
    channel: String(item.snippet.channelTitle || ""),
    channelId: String(item.snippet.channelId || ""),
    description: String(item.snippet.description || "").slice(0, 5000),
    durationSeconds: parseIsoDuration(item.contentDetails?.duration),
    publishedAt: item.snippet.publishedAt || null,
    viewCount: item.statistics?.viewCount || null
  };
}
async function metadataFromOEmbed(ctx, videoId) {
  const target = encodeURIComponent(`https://www.youtube.com/watch?v=${videoId}`);
  const res = await requestWithRetry(
    ctx, `https://www.youtube.com/oembed?url=${target}&format=json`, { Accept: "application/json" }, "metadata request"
  );
  if (res.status !== 200) return null;
  let data;
  try {
    data = JSON.parse(res.text);
  } catch {
    return null;
  }
  if (!data?.title) return null;
  return { ...blankMetadata(videoId), title: String(data.title), channel: String(data.author_name || "") };
}
// Best-effort. Never throws for network/HTTP trouble: metadata failure must
// not fail transcript processing. Returns { metadata, via }.
export async function fetchYouTubeMetadata(videoId, config, options = {}) {
  const requestOptions = {
    ...PROVIDER_REQUEST_DEFAULTS,
    ...options,
    timeoutMs: options.metadataTimeoutMs || PROVIDER_REQUEST_DEFAULTS.metadataTimeoutMs,
    maxAttempts: 1
  };
  const sources = [];
  if (config.youtubeApiKey) sources.push("youtube-data-api");
  sources.push("oembed");
  for (const via of sources) {
    try {
      const ctx = makeContext(requestOptions);
      const metadata = via === "youtube-data-api"
        ? await metadataFromDataApi(ctx, videoId, config.youtubeApiKey)
        : await metadataFromOEmbed(ctx, videoId);
      if (metadata) return { metadata, via };
    } catch (error) {
      if (!(error instanceof YouTubeCaptionError)) throw error; // a real bug: do not hide it
    }
  }
  return { metadata: blankMetadata(videoId), via: "none" };
}
// ------------------------------------------------------------
// Orchestration
// ------------------------------------------------------------
// Errors that mean "stop, another route cannot help".
const DEFINITIVE = new Set([YT_ERROR.UNAVAILABLE, YT_ERROR.NO_TRACKS, YT_ERROR.INVALID_URL]);
// Which failure best explains the outcome when every route failed.
const PRIMARY_ORDER = [
  YT_ERROR.UNAVAILABLE, YT_ERROR.NO_TRACKS, YT_ERROR.INVALID_URL,
  YT_ERROR.PROVIDER_AUTH, YT_ERROR.PROVIDER_QUOTA,
  YT_ERROR.RATE_LIMITED, YT_ERROR.PROVIDER_RATE_LIMITED,
  YT_ERROR.FORBIDDEN, YT_ERROR.PROVIDER_FORBIDDEN,
  YT_ERROR.BOT_CHECK, YT_ERROR.ALL_EMPTY, YT_ERROR.BLOCKED_BODY, YT_ERROR.CONSENT_PAGE,
  YT_ERROR.PAGE_UNREADABLE, YT_ERROR.BAD_FORMAT, YT_ERROR.TIMEOUT, YT_ERROR.NETWORK,
  YT_ERROR.PROVIDER_ERROR, YT_ERROR.HTTP_ERROR
];
const YOUTUBE_SIDE_BLOCKS = new Set([
  YT_ERROR.RATE_LIMITED, YT_ERROR.FORBIDDEN, YT_ERROR.BOT_CHECK, YT_ERROR.ALL_EMPTY,
  YT_ERROR.BLOCKED_BODY, YT_ERROR.CONSENT_PAGE, YT_ERROR.PAGE_UNREADABLE
]);
const rank = code => {
  const i = PRIMARY_ORDER.indexOf(code);
  return i === -1 ? PRIMARY_ORDER.length : i;
};
function attemptLine({ provider, outcome, status, detail }) {
  const parts = [`${provider}: ${outcome}`];
  if (status) parts.push(`(HTTP ${status})`);
  if (detail) parts.push(`- ${detail}`);
  return parts.join(" ");
}
export function buildRoutesFailure(failures, attempts, config) {
  if (!failures.length) {
    const why = config.providers.includes("supadata") && !config.supadataKey
      ? "No transcript route is usable: SUPADATA_API_KEY is not set and the direct route is disabled."
      : "No transcript route is usable with the current configuration.";
    return new YouTubeCaptionError(YT_ERROR.PROVIDER_NOT_CONFIGURED, why, {
      hint: "Set YT_TRANSCRIPT_PROVIDERS to include \"direct\", or configure SUPADATA_API_KEY.",
      diagnostics: attempts.map(attemptLine)
    });
  }
  const primary = failures.reduce((best, f) => (rank(f.error.code) < rank(best.error.code) ? f : best));
  const diagnostics = [
    ...attempts.map(attemptLine),
    ...(primary.error.diagnostics || []).map(d => `${primary.provider} detail: ${d}`)
  ];
  let hint = primary.error.hint || "";
  const directBlocked = failures.some(f => f.provider === "direct" && YOUTUBE_SIDE_BLOCKS.has(f.error.code));
  if (directBlocked && !hasExternalProvider(config)) {
    hint = [hint, "Configure an external transcript provider: set the SUPADATA_API_KEY secret " +
      "(see docs/YOUTUBE_TRANSCRIPTS.md). It avoids the YouTube watch page entirely."].filter(Boolean).join(" ");
  }
  const error = new YouTubeCaptionError(primary.error.code, primary.error.message, {
    status: primary.error.status,
    hint,
    diagnostics
  });
  error.routes = attempts.map(a => ({ provider: a.provider, outcome: a.outcome, status: a.status ?? null }));
  return error;
}
// Resolves metadata + transcript for one video, trying each configured route.
// Returns { metadata, transcript, route, metadataSource, attempts }.
// Throws YouTubeCaptionError (safe to show in Telegram) when every route fails.
// Any non-YouTubeCaptionError is a bug or infrastructure fault and is rethrown
// untouched so the caller's existing infrastructure handling still applies.
export async function resolveYouTubeContent(videoId, env, options = {}) {
  if (!/^[a-zA-Z0-9_-]{11}$/.test(String(videoId))) {
    throw new YouTubeCaptionError(YT_ERROR.INVALID_URL, "Could not find a valid 11-character YouTube video ID.");
  }
  const config = options.config || getTranscriptConfig(env);
  const maxVideoSeconds = options.maxVideoSeconds || PROVIDER_REQUEST_DEFAULTS.maxVideoSeconds;
  const common = { ...options, preferredLanguage: options.preferredLanguage || config.language };
  const attempts = [];
  const failures = [];
  let transcript = null;
  let route = null;
  let player = null;
  const record = (provider, error) => {
    attempts.push({ provider, outcome: error.code, status: error.status ?? null });
    failures.push({ provider, error });
  };
  for (const provider of config.providers) {
    try {
      if (provider === "supadata") {
        if (!config.supadataKey) {
          attempts.push({ provider, outcome: "skipped", detail: "SUPADATA_API_KEY not set" });
          continue;
        }
        transcript = await fetchSupadataTranscript(videoId, config, common);
      } else if (provider === "direct") {
        player = await fetchPlayerResponse(videoId, { ...common, maxVideoSeconds });
        transcript = await getTranscriptFromPlayer(player, common);
      } else {
        continue;
      }
      route = provider;
      attempts.push({ provider, outcome: "ok" });
      break;
    } catch (error) {
      if (!(error instanceof YouTubeCaptionError)) throw error;
      record(provider, error);
      if (DEFINITIVE.has(error.code)) break;
    }
  }
  if (!transcript) throw buildRoutesFailure(failures, attempts, config);
  let metadata;
  let metadataSource;
  if (player) {
    metadata = metadataFromPlayer(videoId, player);
    metadataSource = "watch-page";
  } else {
    ({ metadata, via: metadataSource } = await fetchYouTubeMetadata(videoId, config, common));
  }
  if (metadata.durationSeconds > maxVideoSeconds) {
    throw new YouTubeCaptionError(YT_ERROR.UNAVAILABLE, "Video exceeds the four-hour processing limit.");
  }
  return { metadata, transcript, route, metadataSource, attempts };
}
The
