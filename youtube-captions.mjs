// ============================================================
// LOKI - YouTube caption retrieval (Cloudflare Workers compatible)
//
// Pure ES module: no Cloudflare-only imports, no globals other than
// fetch / AbortController / URL, so it runs unchanged in a Worker and
// under `node --test`.
//
// What it does
//   1. Fetches the watch page ONCE and extracts ytInitialPlayerResponse.
//   2. Checks playability (private / unavailable / bot-check / region).
//   3. Ranks every caption track (manual before automatic, English first).
//   4. Downloads a track as json3, then srv3 / vtt, sniffing the real
//      payload format instead of trusting the requested one.
//   5. Validates the result. HTTP 200 with an empty body, an HTML block
//      page, or zero usable segments is a FAILURE, never a transcript.
//
// What it deliberately does NOT do
//   - No proxy rotation, no cookies, no PO-token generation, no spoofed
//     mobile/TV client identities, no sign-in. If YouTube withholds
//     captions from a request, we report that accurately and stop.
// ============================================================

export const YT_ERROR = Object.freeze({
  INVALID_URL: "invalid_url",
  RATE_LIMITED: "rate_limited",       // HTTP 429 or Google "/sorry/" interstitial
  FORBIDDEN: "forbidden",             // HTTP 401 / 403
  HTTP_ERROR: "http_error",           // other non-2xx
  TIMEOUT: "timeout",
  NETWORK: "network",
  PAGE_UNREADABLE: "page_unreadable", // 200 but no ytInitialPlayerResponse
  CONSENT_PAGE: "consent_page",
  BOT_CHECK: "bot_check",             // "Sign in to confirm you're not a bot"
  UNAVAILABLE: "unavailable",         // private / removed / region / age
  NO_TRACKS: "no_tracks",
  ALL_EMPTY: "all_empty",             // tracks exist, every response empty
  BAD_FORMAT: "bad_format",           // body present but not a caption format
  BLOCKED_BODY: "blocked_body"        // HTML/interstitial instead of captions
});

export class YouTubeCaptionError extends Error {
  // message and hint are safe to show in Telegram: they never contain
  // request URLs (caption URLs carry signatures), headers or cookies.
  constructor(code, message, { status = null, hint = "", diagnostics = [] } = {}) {
    super(message);
    this.name = "YouTubeCaptionError";
    this.code = code;
    this.status = status;
    this.hint = hint;
    this.diagnostics = diagnostics;
  }
}

const DEFAULTS = Object.freeze({
  timeoutMs: 20000,
  maxAttempts: 3,          // per request, only for transient failures
  retryBaseMs: 500,        // 500ms, 1000ms (exponential)
  maxTracksToTry: 4,
  maxCaptionRequests: 8,   // hard cap across every track and format
  budgetMs: 70000,         // wall-clock budget for the whole caption phase
  maxVideoSeconds: 4 * 60 * 60
});

const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/125.0 Safari/537.36";

const CAPTION_FORMATS = ["json3", "srv3", "vtt"];
const TRANSIENT_STATUSES = new Set([500, 502, 503, 504]);

// ------------------------------------------------------------
// URL parsing
// ------------------------------------------------------------

export function parseYouTubeUrl(input) {
  let url;
  try {
    url = new URL(String(input ?? "").trim());
  } catch {
    throw new YouTubeCaptionError(YT_ERROR.INVALID_URL, "Invalid YouTube URL.");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new YouTubeCaptionError(YT_ERROR.INVALID_URL, "Invalid YouTube URL.");
  }

  const host = url.hostname.replace(/^www\./, "").toLowerCase();
  let id = "";

  if (host === "youtu.be") {
    id = url.pathname.split("/").filter(Boolean)[0] || "";
  } else if (["youtube.com", "m.youtube.com", "music.youtube.com"].includes(host)) {
    if (url.pathname === "/watch") {
      id = url.searchParams.get("v") || "";
    } else {
      const parts = url.pathname.split("/").filter(Boolean);
      if (["shorts", "embed", "live"].includes(parts[0])) id = parts[1] || "";
    }
  } else {
    throw new YouTubeCaptionError(YT_ERROR.INVALID_URL, "Use a youtube.com or youtu.be URL.");
  }

  if (!/^[a-zA-Z0-9_-]{11}$/.test(id)) {
    throw new YouTubeCaptionError(
      YT_ERROR.INVALID_URL,
      "Could not find a valid 11-character YouTube video ID."
    );
  }
  return { id, url: `https://www.youtube.com/watch?v=${id}` };
}

// ------------------------------------------------------------
// Text helpers
// ------------------------------------------------------------

const NAMED_ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00A0" };
const ENTITY_RE = /&(#x[0-9a-f]+|#\d+|[a-z]+);/gi;

export function decodeHtmlEntities(text) {
  return String(text).replace(ENTITY_RE, (entity, code) => {
    if (code[0] === "#") {
      const hex = code[1]?.toLowerCase() === "x";
      const number = Number.parseInt(code.slice(hex ? 2 : 1), hex ? 16 : 10);
      if (
        !Number.isInteger(number) || number < 0 || number > 0x10ffff ||
        (number >= 0xd800 && number <= 0xdfff)
      ) {
        return "\uFFFD";
      }
      return String.fromCodePoint(number);
    }
    return NAMED_ENTITIES[code.toLowerCase()] ?? entity;
  });
}

// YouTube's XML formats are frequently double-encoded ("&amp;#39;").
// Decode again only while a real entity is still present, at most twice.
function decodeEntitiesDeep(text, passes = 2) {
  let out = String(text);
  for (let i = 0; i < passes; i++) {
    const next = decodeHtmlEntities(out);
    if (next === out) break;
    out = next;
  }
  return out;
}

function cleanCaptionText(text) {
  return String(text)
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function validSegment(start, duration, text) {
  if (!text) return null;
  if (!Number.isFinite(start) || start < 0 || start > 7 * 24 * 3600) return null;
  const d = Number.isFinite(duration) && duration >= 0 ? duration : 0;
  return { start, duration: d, text };
}

function finalizeSegments(list) {
  // Stable sort by start so out-of-order events cannot scramble the transcript.
  return list
    .filter(Boolean)
    .map((s, i) => [s, i])
    .sort((a, b) => a[0].start - b[0].start || a[1] - b[1])
    .map(([s]) => s);
}

export function formatTimestamp(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = String(m).padStart(2, "0");
  const ss = String(s).padStart(2, "0");
  return h ? `${String(h).padStart(2, "0")}:${mm}:${ss}` : `${mm}:${ss}`;
}

// ------------------------------------------------------------
// Caption parsers. Each returns an array of {start,duration,text} (seconds)
// and throws YouTubeCaptionError(BAD_FORMAT) on structurally invalid input.
// An empty array means "valid format, no cues".
// ------------------------------------------------------------

const badFormat = (what) =>
  new YouTubeCaptionError(YT_ERROR.BAD_FORMAT, `Caption format could not be parsed (${what}).`);

export function parseJson3Captions(raw) {
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw badFormat("invalid JSON");
  }
  if (!data || typeof data !== "object" || !Array.isArray(data.events)) {
    throw badFormat("JSON3 has no events array");
  }
  const segments = data.events.map(event => {
    if (!event || !Array.isArray(event.segs)) return null;
    const text = cleanCaptionText(
      decodeHtmlEntities(event.segs.map(s => (typeof s?.utf8 === "string" ? s.utf8 : "")).join(""))
    );
    return validSegment(
      Number(event.tStartMs ?? NaN) / 1000,
      Number(event.dDurationMs ?? 0) / 1000,
      text
    );
  });
  return finalizeSegments(segments);
}

function xmlAttributes(attrText) {
  const attrs = {};
  const re = /([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = re.exec(attrText))) attrs[m[1]] = m[2] ?? m[3] ?? "";
  return attrs;
}

export function parseXmlCaptions(xml) {
  const body = String(xml);
  if (!/<(transcript|timedtext|text|p)\b/i.test(body)) {
    throw badFormat("no caption elements in XML");
  }
  const segments = [];

  // srv1 / default: <text start="1.2" dur="3.4">...</text> (seconds)
  const textRe = /<text\b([^>]*?)(?:\/>|>([\s\S]*?)<\/text>)/gi;
  let m;
  while ((m = textRe.exec(body))) {
    const attrs = xmlAttributes(m[1]);
    const text = cleanCaptionText(decodeEntitiesDeep((m[2] || "").replace(/<[^>]*>/g, "")));
    segments.push(validSegment(Number(attrs.start ?? NaN), Number(attrs.dur ?? 0), text));
  }

  // srv3: <p t="1200" d="3400"><s>word</s>...</p> (milliseconds)
  if (!segments.some(Boolean)) {
    const pRe = /<p\b([^>]*?)(?:\/>|>([\s\S]*?)<\/p>)/gi;
    while ((m = pRe.exec(body))) {
      const attrs = xmlAttributes(m[1]);
      const text = cleanCaptionText(decodeEntitiesDeep((m[2] || "").replace(/<[^>]*>/g, "")));
      segments.push(validSegment(Number(attrs.t ?? NaN) / 1000, Number(attrs.d ?? 0) / 1000, text));
    }
  }
  return finalizeSegments(segments);
}

function parseVttTime(value) {
  const m = /^(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{1,3})$/.exec(value.trim());
  if (!m) return NaN;
  const ms = Number(m[4].padEnd(3, "0"));
  return Number(m[1] || 0) * 3600 + Number(m[2]) * 60 + Number(m[3]) + ms / 1000;
}

export function parseVttCaptions(vtt) {
  const lines = String(vtt).replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n");
  if (!/^WEBVTT/.test(lines[0] || "")) throw badFormat("missing WEBVTT header");

  const segments = [];
  let prevLines = [];
  for (let i = 1; i < lines.length; i++) {
    const arrow = lines[i].indexOf("-->");
    if (arrow < 0) continue;
    const start = parseVttTime(lines[i].slice(0, arrow));
    const end = parseVttTime(lines[i].slice(arrow + 3).trim().split(/\s+/)[0] || "");

    const cueLines = [];
    for (i++; i < lines.length && lines[i].trim() !== ""; i++) {
      cueLines.push(cleanCaptionText(decodeHtmlEntities(lines[i].replace(/<[^>]*>/g, ""))));
    }
    const current = cueLines.filter(Boolean);
    // YouTube's automatic VTT repeats the previous line in each rolling cue.
    const fresh = current.filter(l => !prevLines.includes(l));
    prevLines = current;
    segments.push(validSegment(start, end - start, fresh.join(" ")));
  }
  return finalizeSegments(segments);
}

// Detects the real payload format and parses it.
// Throws BLOCKED_BODY for HTML interstitials, BAD_FORMAT for anything else
// unrecognised. Callers check for an empty body before calling this.
export function parseCaptionPayload(raw) {
  const body = String(raw).replace(/^\uFEFF/, "");
  const head = body.trimStart().slice(0, 200);

  if (/^<!doctype html|^<html\b/i.test(head)) {
    throw new YouTubeCaptionError(
      YT_ERROR.BLOCKED_BODY,
      "YouTube returned an HTML page instead of captions (blocked or consent page)."
    );
  }
  if (head.startsWith("{") || head.startsWith("[")) {
    return { format: "json3", segments: parseJson3Captions(body) };
  }
  if (head.startsWith("WEBVTT")) {
    return { format: "vtt", segments: parseVttCaptions(body) };
  }
  if (head.startsWith("<")) {
    const segments = parseXmlCaptions(body);
    return { format: /<p\b/i.test(body) && !/<text\b/i.test(body) ? "srv3" : "srv1", segments };
  }
  throw badFormat("unrecognised content");
}

// ------------------------------------------------------------
// Track discovery and ranking
// ------------------------------------------------------------

function isYouTubeHttpsUrl(value) {
  try {
    const u = new URL(value);
    return u.protocol === "https:" &&
      (u.hostname === "youtube.com" || u.hostname.endsWith(".youtube.com"));
  } catch {
    return false;
  }
}

export function listCaptionTracks(player) {
  const raw = player?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const tracks = [];
  for (const t of raw) {
    if (!t || typeof t.baseUrl !== "string" || !isYouTubeHttpsUrl(t.baseUrl)) continue;
    if (seen.has(t.baseUrl)) continue;
    seen.add(t.baseUrl);
    tracks.push({
      baseUrl: t.baseUrl,
      languageCode: typeof t.languageCode === "string" ? t.languageCode : "",
      kind: t.kind === "asr" ? "asr" : "manual",
      name: String(t.name?.simpleText || t.name?.runs?.[0]?.text || t.languageCode || "unknown").slice(0, 60)
    });
  }
  return tracks;
}

// Order: manual in preferred language, any manual, automatic in preferred
// language, any automatic. Ties keep YouTube's own order.
export function rankCaptionTracks(tracks, preferredLanguage = "en") {
  const pref = String(preferredLanguage).toLowerCase();
  const isPref = t => t.languageCode.toLowerCase().split("-")[0] === pref;
  const score = t => (t.kind === "manual" ? 0 : 2) + (isPref(t) ? 0 : 1);
  return tracks
    .map((t, i) => [t, i])
    .sort((a, b) => score(a[0]) - score(b[0]) || a[1] - b[1])
    .map(([t]) => t);
}

const trackLabel = t => `${t.languageCode || "?"}/${t.kind === "asr" ? "auto" : "manual"}`;

// ------------------------------------------------------------
// HTTP layer
// ------------------------------------------------------------

const defaultSleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function requestOnce(fetchImpl, url, headers, timeoutMs, label) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, { headers, redirect: "follow", signal: controller.signal });
    const text = await response.text(); // timeout stays armed while the body streams
    return { status: response.status, ok: response.ok, url: String(response.url || ""), text };
  } catch (error) {
    if (error?.name === "AbortError") {
      throw new YouTubeCaptionError(
        YT_ERROR.TIMEOUT,
        `${label} timed out after ${Math.round(timeoutMs / 1000)} seconds.`
      );
    }
    // Deliberately drops error.message: it can echo the request URL.
    throw new YouTubeCaptionError(YT_ERROR.NETWORK, `${label} failed: network error.`);
  } finally {
    clearTimeout(timer);
  }
}

// Retries ONLY transient failures: timeouts, network errors, 500/502/503/504.
// 429, 403, 404 and every other status are returned immediately: they will
// not be fixed by asking again.
export async function requestWithRetry(ctx, url, headers, label) {
  let last;
  for (let attempt = 1; attempt <= ctx.opts.maxAttempts; attempt++) {
    ctx.requests++;
    try {
      const res = await requestOnce(ctx.fetchImpl, url, headers, ctx.opts.timeoutMs, label);
      if (!TRANSIENT_STATUSES.has(res.status)) return res;
      last = new YouTubeCaptionError(
        YT_ERROR.HTTP_ERROR, `${label} failed (HTTP ${res.status}).`, { status: res.status }
      );
    } catch (error) {
      if (!(error instanceof YouTubeCaptionError)) throw error;
      last = error;
    }
    if (attempt < ctx.opts.maxAttempts && ctx.timeLeft() > 0) {
      await ctx.sleep(ctx.opts.retryBaseMs * 2 ** (attempt - 1));
    } else {
      break;
    }
  }
  throw last;
}

function throwForStatus(res, label) {
  const sorry = /(^|\.)google\.com\/sorry\//.test(res.url.replace(/^https?:\/\//, ""));
  if (res.status === 429 || sorry) {
    throw new YouTubeCaptionError(
      YT_ERROR.RATE_LIMITED,
      `YouTube blocked the ${label} (HTTP 429).`,
      {
        status: 429,
        hint: "YouTube is rate-limiting this server's IP address. Retrying immediately will not help; try again later."
      }
    );
  }
  if (res.status === 401 || res.status === 403) {
    throw new YouTubeCaptionError(
      YT_ERROR.FORBIDDEN,
      `YouTube refused access to the ${label} (HTTP ${res.status}).`,
      {
        status: res.status,
        hint: "This is a permanent access restriction for this request; retrying will not change it."
      }
    );
  }
  if (res.status === 404 || res.status === 410) {
    throw new YouTubeCaptionError(
      YT_ERROR.UNAVAILABLE,
      `Video is unavailable or private (the ${label} returned HTTP ${res.status}).`,
      { status: res.status }
    );
  }
  if (!res.ok) {
    throw new YouTubeCaptionError(
      YT_ERROR.HTTP_ERROR, `The ${label} failed (HTTP ${res.status}).`, { status: res.status }
    );
  }
}

export function makeContext(options = {}) {
  const opts = { ...DEFAULTS, ...options };
  const now = options.now || Date.now;
  const startedAt = now();
  return {
    opts,
    requests: 0,
    fetchImpl: options.fetchImpl || globalThis.fetch.bind(globalThis),
    sleep: options.sleep || defaultSleep,
    timeLeft: () => opts.budgetMs - (now() - startedAt)
  };
}

// ------------------------------------------------------------
// Player response (video page)
// ------------------------------------------------------------

export function extractJsonObject(html, variableName) {
  const re = new RegExp(`${variableName}\\s*=\\s*\\{`);
  const match = re.exec(html);
  if (!match) return null;

  const objectStart = match.index + match[0].length - 1;
  let depth = 0, inString = false, escaped = false;

  for (let i = objectStart; i < html.length; i++) {
    const c = html[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') inString = false;
    } else if (c === '"') {
      inString = true;
    } else if (c === "{") {
      depth++;
    } else if (c === "}") {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(html.slice(objectStart, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

export function assertPlayable(player, maxVideoSeconds = DEFAULTS.maxVideoSeconds) {
  const status = player?.playabilityStatus?.status;
  const reason = String(player?.playabilityStatus?.reason || "").slice(0, 160);

  if (status && status !== "OK") {
    if (status === "LOGIN_REQUIRED" && /bot|automated|unusual traffic/i.test(reason)) {
      throw new YouTubeCaptionError(
        YT_ERROR.BOT_CHECK,
        "YouTube asked this server to sign in to confirm it is not a bot.",
        { hint: "YouTube is blocking datacenter traffic for this video. This is an access restriction and is not bypassed." }
      );
    }
    throw new YouTubeCaptionError(
      YT_ERROR.UNAVAILABLE,
      `Video is unavailable or private${reason ? ` (${reason})` : ` (${status})`}.`
    );
  }
  const duration = Number(player?.videoDetails?.lengthSeconds || 0);
  if (duration > maxVideoSeconds) {
    throw new YouTubeCaptionError(YT_ERROR.UNAVAILABLE, "Video exceeds the four-hour processing limit.");
  }
  return player;
}

// Fetches the watch page once. Returns the parsed ytInitialPlayerResponse.
export async function fetchPlayerResponse(videoId, options = {}) {
  if (!/^[a-zA-Z0-9_-]{11}$/.test(String(videoId))) {
    throw new YouTubeCaptionError(YT_ERROR.INVALID_URL, "Could not find a valid 11-character YouTube video ID.");
  }
  const ctx = makeContext(options);
  const res = await requestWithRetry(
    ctx,
    `https://www.youtube.com/watch?v=${videoId}`,
    { "User-Agent": BROWSER_UA, "Accept-Language": "en-US,en;q=0.9", Accept: "text/html" },
    "video page request"
  );
  throwForStatus(res, "video page");

  if (/consent\.youtube\.com|consent\.google\.com/.test(res.url)) {
    throw new YouTubeCaptionError(
      YT_ERROR.CONSENT_PAGE, "YouTube served a cookie-consent page instead of the video page."
    );
  }
  const player = extractJsonObject(res.text, "ytInitialPlayerResponse");
  if (!player) {
    throw new YouTubeCaptionError(
      YT_ERROR.PAGE_UNREADABLE,
      "Could not read the YouTube video page (no player data). YouTube may be blocking this request."
    );
  }
  return assertPlayable(player, ctx.opts.maxVideoSeconds);
}

// ------------------------------------------------------------
// Transcript retrieval
// ------------------------------------------------------------

function withFormat(baseUrl, fmt) {
  const u = new URL(baseUrl);
  u.searchParams.set("fmt", fmt);
  return u.toString();
}

// Returns { language, source, format, segments, text, attempts }.
// Throws YouTubeCaptionError with `diagnostics` on failure.
export async function getTranscriptFromPlayer(player, options = {}) {
  const ctx = makeContext(options);
  const tracks = listCaptionTracks(player);

  if (!tracks.length) {
    throw new YouTubeCaptionError(
      YT_ERROR.NO_TRACKS,
      "No caption tracks are available for this video.",
      { hint: "The video has no captions, or the uploader disabled them." }
    );
  }

  const ranked = rankCaptionTracks(tracks, options.preferredLanguage || "en")
    .slice(0, ctx.opts.maxTracksToTry);

  const diagnostics = [];
  const failures = [];
  let emptyBodies = 0;
  let anyNonEmpty = false;

  const fail = (track, fmt, kind, detail) => {
    diagnostics.push(`${trackLabel(track)} ${fmt}: ${detail}`);
    failures.push(kind);
  };

  for (let ti = 0; ti < ranked.length; ti++) {
    const track = ranked[ti];
    // If earlier tracks returned nothing but empty bodies in every format,
    // YouTube is withholding captions from this client: probe each remaining
    // track with a single request instead of repeating the same experiment.
    const systemicEmpty = emptyBodies >= 2 && !anyNonEmpty;
    const formats = systemicEmpty ? [CAPTION_FORMATS[0]] : CAPTION_FORMATS;

    for (const fmt of formats) {
      if (ctx.requests >= ctx.opts.maxCaptionRequests || ctx.timeLeft() <= 0) break;

      let res;
      try {
        res = await requestWithRetry(
          ctx,
          withFormat(track.baseUrl, fmt),
          { "User-Agent": BROWSER_UA, "Accept-Language": "en-US,en;q=0.9" },
          "caption request"
        );
      } catch (error) {
        if (!(error instanceof YouTubeCaptionError)) throw error;
        fail(track, fmt, error.code, error.code === YT_ERROR.TIMEOUT ? "timeout" : `error (${error.status ?? error.code})`);
        continue;
      }

      // 429 / 401 / 403 apply to the whole session: stop now, do not try more tracks.
      if (res.status === 429 || res.status === 401 || res.status === 403) {
        diagnostics.push(`${trackLabel(track)} ${fmt}: HTTP ${res.status}`);
        try {
          throwForStatus(res, "caption request");
        } catch (error) {
          error.diagnostics = diagnostics;
          throw error;
        }
      }
      if (!res.ok) {
        fail(track, fmt, YT_ERROR.HTTP_ERROR, `HTTP ${res.status}`);
        continue;
      }
      if (!res.text.trim()) {
        emptyBodies++;
        fail(track, fmt, YT_ERROR.ALL_EMPTY, "HTTP 200, empty body");
        continue;
      }

      anyNonEmpty = true;
      let parsed;
      try {
        parsed = parseCaptionPayload(res.text);
      } catch (error) {
        if (!(error instanceof YouTubeCaptionError)) throw error;
        fail(track, fmt, error.code, error.code === YT_ERROR.BLOCKED_BODY ? "HTML page returned" : "unparseable");
        continue;
      }
      if (!parsed.segments.length) {
        fail(track, fmt, YT_ERROR.ALL_EMPTY, "no usable segments");
        continue;
      }

      return {
        language: track.languageCode || null,
        source: track.kind === "asr" ? "automatic" : "manual",
        format: parsed.format,
        segments: parsed.segments,
        text: parsed.segments.map(s => `[${formatTimestamp(s.start)}] ${s.text}`).join("\n"),
        attempts: { tracksTried: ti + 1, requests: ctx.requests }
      };
    }
  }

  throw summariseFailure(failures, diagnostics, ranked.length, ctx.requests);
}

function summariseFailure(failures, diagnostics, tracksTried, requests) {
  const has = code => failures.includes(code);
  const opts = { diagnostics };

  if (has(YT_ERROR.ALL_EMPTY)) {
    return new YouTubeCaptionError(
      YT_ERROR.ALL_EMPTY,
      `Caption tracks were found, but all returned empty responses (${tracksTried} track(s), ${requests} request(s)).`,
      {
        ...opts,
        hint:
          "YouTube answered HTTP 200 with no caption data. This is how YouTube withholds captions " +
          "from clients that do not present a proof-of-origin token. LOKI does not bypass this."
      }
    );
  }
  if (has(YT_ERROR.BLOCKED_BODY)) {
    return new YouTubeCaptionError(
      YT_ERROR.BLOCKED_BODY,
      "YouTube returned a block/consent page instead of captions.", opts
    );
  }
  if (has(YT_ERROR.BAD_FORMAT)) {
    return new YouTubeCaptionError(YT_ERROR.BAD_FORMAT, "Caption format could not be parsed.", opts);
  }
  if (failures.length && failures.every(c => c === YT_ERROR.TIMEOUT)) {
    return new YouTubeCaptionError(YT_ERROR.TIMEOUT, "Caption request timed out.", opts);
  }
  if (failures.length) {
    return new YouTubeCaptionError(
      YT_ERROR.HTTP_ERROR, "Caption download failed (HTTP or network errors on every track).", opts
    );
  }
  return new YouTubeCaptionError(
    YT_ERROR.ALL_EMPTY, "Caption retrieval stopped before any track returned usable data.", opts
  );
}

// Convenience: page + transcript in one call (used by tests and scripts).
export async function fetchYouTubeTranscript(videoId, options = {}) {
  const player = await fetchPlayerResponse(videoId, options);
  return getTranscriptFromPlayer(player, options);
}

// Builds a Telegram-safe diagnostic block for a failure. Contains only
// error codes, HTTP statuses and track labels: never URLs, headers or tokens.
export function describeCaptionFailure(error) {
  if (!(error instanceof YouTubeCaptionError)) return null;
  const lines = [error.message];
  if (error.hint) lines.push("", error.hint);
  if (error.diagnostics?.length) {
    lines.push("", "Diagnostics:", ...error.diagnostics.slice(0, 8).map(d => `- ${d}`));
  }
  return lines.join("\n");
}
