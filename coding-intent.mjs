// ============================================================
// LOKI Coding Mode helpers (pure functions, no I/O, no Worker globals)
//
//   classifyCodingIntent()      conversation | research | implementation | ambiguous
//   parseClarificationAnswer()  maps a short reply ("research", "implement") to an intent
//   extractKeywords()           search terms for read-only repository research
//   buildExcerpts()             sends the RELEVANT parts of a large file, not the whole file
//   applyEdits()                applies exact find/replace edits to a full file, locally
//   trimHistoryForPrompt()      keeps conversation history inside a character budget
//
// The classifier is deliberately conservative and deterministic: it never calls
// an AI model and it never touches GitHub. Anything that is not clearly a request
// to search the repository or to change code is plain conversation.
// ============================================================

export const INTENT = Object.freeze({
  CONVERSATION: "conversation",
  RESEARCH: "research",
  IMPLEMENTATION: "implementation",
  AMBIGUOUS: "ambiguous"
});

// ------------------------------------------------------------
// Intent classification
// ------------------------------------------------------------

const STRONG_IMPL_VERBS = new Set([
  "add", "fix", "implement", "refactor", "patch", "rename", "remove", "delete",
  "modify", "change", "rewrite", "edit", "enable", "disable", "revert", "apply",
  "wire", "adjust", "correct", "repair", "optimize", "optimise", "improve",
  "update", "upgrade", "migrate"
]);

// Common English verbs that only mean "change the code" when the sentence
// clearly talks about code ("write me a poem" must stay a conversation).
const WEAK_IMPL_VERBS = new Set([
  "write", "create", "make", "build", "set", "move", "replace", "insert",
  "extract", "split", "merge", "install", "bump"
]);

// Words that make an implementation request concrete.
const IMPL_ANCHOR = /\b(repo|repository|github|codebase|code|source|files?|functions?|methods?|class(?:es)?|handlers?|commands?|endpoints?|routes?|modules?|logic|implementation|worker(?:\.js)?|queue|webhook|approvals?|proposals?|callbacks?|coordinator|durable|kv|lock|fallback|router|routing|intent|modes?|bug|bugs|error|errors|feature|features|tests?|config|configuration|prompt|history|provider|providers|model|api|telegram|loki|bot|script|variables?|constants?|timeouts?|limits?|buttons?|messages?|response|syntax|dependency|dependencies|package|logging|logs?|behaviou?r|validation|retry|retries)\b/i;

// Stricter list for READ-ONLY repository research: repository words and LOKI internals.
const RESEARCH_ANCHOR = /\b(repo|repository|github|codebase|code|source|files?|functions?|methods?|class(?:es)?|handlers?|commands?|endpoints?|routes?|modules?|logic|implementation|worker(?:\.js)?|queue|webhook|approvals?|proposals?|callbacks?|coordinator|durable\s+objects?|kv|lock|fallback|router|routing|intent|handled|implemented|defined)\b/i;

const NON_CODE_OBJECT = /\b(plan|roadmap|brainstorm|ideas?|suggestions?|pros\s+and\s+cons|summary|overview|outline|checklist|comparison|poem|story|email|joke)\b/i;

const CONTEXT_REFERENCE = /\b(this|that|it|these|those|the\s+(?:feature|bug|issue|improvement|change|fix|idea|plan|suggestion|proposal)|we\s+(?:discussed|talked|agreed|planned)|discussed|above|earlier|previous(?:ly)?)\b/i;

const FOLLOWUP_APPROVAL = /^(?:(?:yes|yeah|yep|sure|ok(?:ay)?)[\s,.!-]*)?(?:do\s+it|go\s+ahead|go\s+for\s+it|proceed|make\s+it\s+so|please\s+do|implement\s+(?:it|that|this))[\s.!]*$/i;

const OFFER_IN_REPLY = /\b(want\s+me\s+to|shall\s+i|should\s+i|would\s+you\s+like\s+me|i\s+can\s+(?:implement|prepare|make|add)|ready\s+to\s+implement|prepare\s+(?:a|the)\s+(?:change|proposal|patch))\b/i;

function normalizeText(text) {
  return String(text ?? "")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function hasIdentifier(text) {
  return (
    /\b[a-z]+[A-Z][A-Za-z0-9]*\b/.test(text) ||
    /\b[A-Za-z0-9]+_[A-Za-z0-9_]+\b/.test(text) ||
    /\b[\w-]+\.(?:js|mjs|ts|json|jsonc|md|toml|yml|yaml|py|html|css|sh)\b/i.test(text) ||
    /\b[A-Za-z_$][\w$]*\(\)/.test(text)
  );
}

function hasSlashCommand(text) {
  return /(^|\s)\/[a-z][a-z0-9_-]{1,}\b/i.test(text);
}

const FILLER = /^(?:(?:ok(?:ay)?|so|well|now|then|alright|hey|hi|hello|loki|please|pls|kindly|just|and|also|yes|yeah|yep|sure|thanks|thank\s+you)\b[\s,.:;!-]*)+/i;

// Removes "can you", "go ahead and", "let's" ... and reports who is asked to act.
function stripLeadIn(text) {
  let m;
  if ((m = text.match(/^(?:can|could|would|will)\s+you\s+(?:please\s+)?/i))) return { rest: text.slice(m[0].length), form: "you" };
  if ((m = text.match(/^i\s+(?:want|need|would\s+like|'d\s+like)\s+you\s+to\s+/i))) return { rest: text.slice(m[0].length), form: "you" };
  if ((m = text.match(/^go\s+ahead\s+and\s+/i))) return { rest: text.slice(m[0].length), form: "you" };
  if ((m = text.match(/^you\s+(?:can|could|should|may|need\s+to)\s+/i))) return { rest: text.slice(m[0].length), form: "you" };
  if ((m = text.match(/^should\s+we\s+/i))) return { rest: text.slice(m[0].length), form: "opinion" };
  if ((m = text.match(/^(?:can|could|shall)\s+we\s+/i))) return { rest: text.slice(m[0].length), form: "we" };
  if ((m = text.match(/^let'?s\s+/i))) return { rest: text.slice(m[0].length), form: "we" };
  if ((m = text.match(/^we\s+(?:should|need\s+to|could|can|must)\s+/i))) return { rest: text.slice(m[0].length), form: "we" };
  if ((m = text.match(/^i\s+(?:want|need|would\s+like|'d\s+like)\s+to\s+/i))) return { rest: text.slice(m[0].length), form: "self" };
  return { rest: text, form: "direct" };
}

function conversation(reason) {
  return { intent: INTENT.CONVERSATION, reason };
}

function ambiguous(options, question, reason) {
  return { intent: INTENT.AMBIGUOUS, options, question, reason };
}

const STRONG_RESEARCH_VERB = /^(search|grep|find|locate|inspect|trace|look\s+(?:for|up|through|into|at|in))\b/i;
const SOFT_RESEARCH_VERB = /^(show\s+me|show|open|read|review|scan|check|list|explore|investigate|dig\s+into|walk\s+me\s+through|where|which\s+(?:file|files|function|functions|handler|handlers|module|modules|command|commands)|what\s+(?:file|files|function|functions)\b)/i;

function detectResearch(rest, original) {
  const strong = STRONG_RESEARCH_VERB.test(rest);
  const soft = !strong && SOFT_RESEARCH_VERB.test(rest);
  if (!strong && !soft) return null;

  const anchored = RESEARCH_ANCHOR.test(rest) || hasIdentifier(original) || hasSlashCommand(rest);
  if (anchored) return { intent: INTENT.RESEARCH, reason: "repository_search_request" };

  if (strong && !/\b(web|internet|online|google|news)\b/i.test(rest)) {
    return ambiguous(
      [INTENT.CONVERSATION, INTENT.RESEARCH],
      "Do you want me to search your GitHub repository for this, or just discuss it? Reply \"research\" or \"discuss\".",
      "search_verb_without_repository_target"
    );
  }
  return null;
}

function detectImplementation(rest, form, original) {
  if (form === "opinion") return null;
  const first = (rest.match(/^[a-z]+/i) || [""])[0].toLowerCase();
  const strong = STRONG_IMPL_VERBS.has(first);
  const weak = WEAK_IMPL_VERBS.has(first);
  if (!strong && !weak) return null;

  const concrete = IMPL_ANCHOR.test(rest) || hasIdentifier(original) || hasSlashCommand(rest);
  if (
    NON_CODE_OBJECT.test(rest) &&
    !hasIdentifier(original) &&
    !hasSlashCommand(rest) &&
    !/\b(file|files|repo|repository|code|worker)\b/i.test(rest)
  ) {
    return null;
  }

  const askToConfirm = () => ambiguous(
    [INTENT.CONVERSATION, INTENT.IMPLEMENTATION],
    "Should I prepare a code change for this (reply \"implement\"), or just discuss it (reply \"discuss\")?",
    "change_verb_without_clear_request"
  );

  if (strong) {
    const anchored = concrete || CONTEXT_REFERENCE.test(rest);
    if (!anchored) return askToConfirm();
    if (form === "we" || form === "self") return askToConfirm();
    return { intent: INTENT.IMPLEMENTATION, reason: "explicit_change_request" };
  }

  // Weak verbs need a concrete code target; a bare reference such as "it" is not enough.
  if (!concrete) return null;
  if (form === "we" || form === "self") return askToConfirm();
  return { intent: INTENT.IMPLEMENTATION, reason: "explicit_change_request" };
}

// text: the user's message. opts.lastAssistant: the previous assistant reply, only
// used so that "do it" / "go ahead" after an offer to implement means implementation.
export function classifyCodingIntent(rawText, opts = {}) {
  const original = String(rawText ?? "").trim();

  // Explicit overrides: the user decides, no guessing.
  const override = original.match(/^(research|repo|implement|code|discuss|chat)\s*:\s*([\s\S]+)$/i);
  if (override) {
    const key = override[1].toLowerCase();
    const intent = key === "research" || key === "repo"
      ? INTENT.RESEARCH
      : key === "implement" || key === "code"
        ? INTENT.IMPLEMENTATION
        : INTENT.CONVERSATION;
    return { intent, text: override[2].trim(), reason: "explicit_prefix" };
  }

  const normalized = normalizeText(original);
  if (!normalized) return conversation("empty");

  if (FOLLOWUP_APPROVAL.test(normalized)) {
    return OFFER_IN_REPLY.test(String(opts.lastAssistant || ""))
      ? { intent: INTENT.IMPLEMENTATION, reason: "followup_to_offer" }
      : conversation("followup_without_offer");
  }

  const withoutFiller = normalized.replace(FILLER, "").trim() || normalized;
  const { rest, form } = stripLeadIn(withoutFiller);

  const research = detectResearch(rest, original);
  if (research) return research;

  const implementation = detectImplementation(rest, form, original);
  if (implementation) return implementation;

  return conversation("default");
}

// Maps a short reply to a pending clarification question to an intent, or null.
// pending: { options: [intent...] }
export function parseClarificationAnswer(rawText, pending) {
  const options = Array.isArray(pending?.options) ? pending.options : [];
  const a = normalizeText(rawText).toLowerCase().replace(/[.!?"']+/g, "").trim();
  if (!a || a.split(" ").length > 4) return null;

  let intent = null;
  if (/^(discuss|chat|talk|conversation|just discuss|just talk|just chat|no|nope|nah|not yet)$/.test(a)) {
    intent = INTENT.CONVERSATION;
  } else if (/^(research|search|look it up|search the repo|repo|look)$/.test(a)) {
    intent = INTENT.RESEARCH;
  } else if (/^(implement|code|change|do it|go ahead|go|proceed|prepare it|make the change|yes|yeah|yep|y|sure|ok|okay)$/.test(a)) {
    intent = /^(yes|yeah|yep|y|sure|ok|okay|go|go ahead|proceed|do it)$/.test(a)
      ? options.find(o => o !== INTENT.CONVERSATION) || null
      : INTENT.IMPLEMENTATION;
  }
  return intent && options.includes(intent) ? intent : null;
}

// ------------------------------------------------------------
// Keywords for repository research
// ------------------------------------------------------------

const STOP_WORDS = new Set((
  "the a an and or but if then than that this these those with without for from into onto over under about " +
  "of to in on at by as is are was were be been being do does did can could would should will shall may might " +
  "i me my mine we us our you your it its they them their he she his her what which who whom when where why how " +
  "please show tell give let get got has have had not no yes all any some more most other such only own same " +
  "so too very just also there here out up down off again further once " +
  "loki repo repository github search find look inspect trace locate grep explain works work working handled handle " +
  "handles handling implementation implemented logic code codebase file files function functions command commands " +
  "implement add fix change update make create build write remove delete rename modify discussed discuss feature " +
  "bug issue improvement thing things stuff need want like using use used check review open read list explore"
).split(/\s+/));

// Returns [{ term, weight }]: lowercase terms, identifier-like ones weigh more.
export function extractKeywords(text, max = 10) {
  const found = new Map();
  const add = (term, weight) => {
    const t = term.toLowerCase();
    if (t.length < 3 || STOP_WORDS.has(t)) return;
    if (!found.has(t) || found.get(t) < weight) found.set(t, weight);
  };

  const tokens = String(text || "").match(/[A-Za-z_$][\w$./-]*/g) || [];
  for (const raw of tokens) {
    const token = raw.replace(/^[./-]+|[./-]+$/g, "");
    if (!token) continue;
    const identifier =
      /[a-z][A-Z]/.test(token) || token.includes("_") || /\.[a-z]{1,5}$/i.test(token) || token.length >= 9;
    if (identifier) add(token, 3);
    // Split paths and camelCase so "callCodingAI" also finds "coding" and "ai".
    for (const part of token.split(/[./_-]+|(?<=[a-z0-9])(?=[A-Z])/)) {
      if (!part) continue;
      let word = part.toLowerCase();
      if (word.length > 6) word = word.replace(/(ing|ed|es|s)$/, "");
      add(word, 1);
    }
  }

  return [...found.entries()]
    .map(([term, weight]) => ({ term, weight }))
    .sort((a, b) => b.weight - a.weight || b.term.length - a.term.length)
    .slice(0, max);
}

// ------------------------------------------------------------
// Excerpts of large files
// ------------------------------------------------------------

const TOP_LEVEL_DECL = /^(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\*?\s+([\w$]+)|class\s+([\w$]+))|^(?:export\s+)?(?:const|let|var)\s+([\w$]+)\s*=|^\/\/ [-=]{8,}\s*$|^export\s+default\b/;
const METHOD_HEADER = /^ {2,4}(?:static\s+)?(?:async\s+)?(?:get\s+|set\s+)?([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{\s*$/;

function declarationName(line) {
  const m = line.match(TOP_LEVEL_DECL);
  if (!m) return null;
  return { name: m[1] || m[2] || m[3] || line.trim().slice(0, 60), callable: Boolean(m[1] || m[2]) };
}

// Splits a file into blocks that start at top-level declarations. Oversized
// blocks (a 600-line class) are split again at method headers.
export function splitBlocks(lines, maxBlockLines = 120) {
  const starts = [];
  for (let i = 0; i < lines.length; i++) {
    const decl = declarationName(lines[i]);
    if (decl === null) continue;
    let start = i;
    // Keep the comment lines that document the declaration with it.
    while (start > 0 && /^\s*(\/\/|\/\*|\*)/.test(lines[start - 1])) start--;
    if (starts.length && starts[starts.length - 1].start >= start) continue;
    starts.push({ start, name: decl.name, callable: decl.callable });
  }
  if (!starts.length || starts[0].start > 0) starts.unshift({ start: 0, name: "(file start)" });

  const blocks = [];
  for (let s = 0; s < starts.length; s++) {
    const start = starts[s].start;
    const end = (s + 1 < starts.length ? starts[s + 1].start : lines.length) - 1;
    if (end - start + 1 <= maxBlockLines) {
      blocks.push({ start, end, name: starts[s].name, top: true, callable: starts[s].callable });
      continue;
    }
    let subStart = start;
    let subName = starts[s].name;
    for (let i = start + 1; i <= end; i++) {
      const method = lines[i].match(METHOD_HEADER);
      const tooLong = i - subStart >= maxBlockLines;
      if ((method && i - subStart >= 15) || tooLong) {
        blocks.push({ start: subStart, end: i - 1, name: subName, top: subStart === start, callable: starts[s].callable });
        subStart = i;
        subName = method ? `${starts[s].name}.${method[1]}` : `${starts[s].name} (continued)`;
      }
    }
    blocks.push({ start: subStart, end, name: subName, top: subStart === start, callable: starts[s].callable });
  }
  return blocks;
}

function countOccurrences(haystack, needle, cap = 20) {
  let count = 0;
  let index = haystack.indexOf(needle);
  while (index !== -1 && count < cap) {
    count++;
    index = haystack.indexOf(needle, index + needle.length);
  }
  return count;
}

// Returns the outline of the file plus the highest-scoring blocks for the
// keywords, in file order, within budgetChars. Never returns more than the budget.
export function buildExcerpts(content, keywords, opts = {}) {
  const budget = Math.max(0, opts.budgetChars ?? 30000);
  const headLines = opts.headLines ?? 20;
  const outlineBudget = Math.min(opts.outlineChars ?? 5000, Math.floor(budget / 4));
  const lines = String(content).split("\n");
  const blocks = splitBlocks(lines);

  const scored = blocks.map(block => {
    const text = lines.slice(block.start, block.end + 1).join("\n");
    const lower = text.toLowerCase();
    const nameLower = block.name.toLowerCase();
    let score = 0;
    for (const { term, weight } of keywords) {
      score += countOccurrences(lower, term) * weight;
      if (nameLower.includes(term)) score += 6 * weight;
    }
    return { ...block, chars: text.length + 1, score };
  });

  // Outline of top-level declarations ("L120 handleChat"), within its own budget.
  let outline = "";
  for (const b of scored) {
    if (!b.top || !b.callable) continue;
    const entry = `L${b.start + 1} ${b.name}\n`;
    if (outline.length + entry.length > outlineBudget) { outline += "...\n"; break; }
    outline += entry;
  }

  let remaining = budget - outline.length - 200;
  const chosen = new Set();
  if (headLines > 0 && remaining > 0) {
    // The first lines (imports, constants) give the model its bearings.
    const headText = lines.slice(0, headLines).join("\n");
    if (headText.length < remaining / 3) {
      chosen.add("head");
      remaining -= headText.length + 1;
    }
  }

  const ranked = scored.filter(b => b.score > 0).sort((a, b) => b.score - a.score || a.start - b.start);
  // Selective: blocks far weaker than the best match are noise, even when the budget has room.
  const minScore = ranked.length ? ranked[0].score * 0.25 : 0;
  for (const b of ranked) {
    if (b.score < minScore) break;
    if (b.chars > remaining) continue;
    chosen.add(b);
    remaining -= b.chars;
  }

  const ranges = [];
  if (chosen.has("head")) ranges.push({ start: 0, end: Math.min(headLines, lines.length) - 1 });
  for (const b of chosen) if (b !== "head") ranges.push({ start: b.start, end: b.end });
  ranges.sort((a, b) => a.start - b.start);
  const merged = [];
  for (const r of ranges) {
    const last = merged[merged.length - 1];
    if (last && r.start <= last.end + 1) last.end = Math.max(last.end, r.end);
    else merged.push({ ...r });
  }

  const parts = merged.map(r =>
    `--- EXCERPT lines ${r.start + 1}-${r.end + 1} ---\n${lines.slice(r.start, r.end + 1).join("\n")}\n--- END EXCERPT ---`
  );
  const body = parts.join("\n");
  const text =
    `FILE OUTLINE (${lines.length} lines; "L<line> <declaration>"):\n${outline}\n` +
    (body || "(no part of this file matched the request keywords)");
  const includedLines = merged.reduce((n, r) => n + (r.end - r.start + 1), 0);

  return {
    text: text.slice(0, budget),
    ranges: merged.map(r => ({ start: r.start + 1, end: r.end + 1 })),
    totalLines: lines.length,
    includedLines,
    matched: ranked.length > 0
  };
}

// ------------------------------------------------------------
// Exact find/replace edits
// ------------------------------------------------------------

export const MAX_EDITS_PER_FILE = 20;

// Every "find" must match EXACTLY ONE place in the original file and edits must
// not overlap. Anything else is an error: nothing is guessed or applied partially.
export function applyEdits(original, edits) {
  if (!Array.isArray(edits) || !edits.length) return { ok: false, reason: "No edits were given." };
  if (edits.length > MAX_EDITS_PER_FILE) {
    return { ok: false, reason: `Too many edits (${edits.length}, maximum ${MAX_EDITS_PER_FILE}).` };
  }
  const crlf = original.includes("\r\n");
  const located = [];

  for (let i = 0; i < edits.length; i++) {
    const edit = edits[i];
    const label = `Edit ${i + 1}`;
    if (!edit || typeof edit.find !== "string" || typeof edit.replace !== "string") {
      return { ok: false, reason: `${label}: "find" and "replace" must both be strings.` };
    }
    let find = edit.find;
    let replace = edit.replace;
    if (find.trim().length < 3) return { ok: false, reason: `${label}: "find" is empty or too short to be unique.` };
    if (crlf) {
      if (!find.includes("\r")) find = find.replace(/\n/g, "\r\n");
      if (!replace.includes("\r")) replace = replace.replace(/\n/g, "\r\n");
    }
    const index = original.indexOf(find);
    if (index === -1) return { ok: false, reason: `${label}: the "find" text was not found in the file.` };
    if (original.indexOf(find, index + 1) !== -1) {
      return { ok: false, reason: `${label}: the "find" text matches more than one place; it must be unique.` };
    }
    located.push({ index, end: index + find.length, replace });
  }

  located.sort((a, b) => a.index - b.index);
  for (let i = 1; i < located.length; i++) {
    if (located[i].index < located[i - 1].end) return { ok: false, reason: "Two edits overlap." };
  }

  let out = "";
  let cursor = 0;
  for (const e of located) {
    out += original.slice(cursor, e.index) + e.replace;
    cursor = e.end;
  }
  out += original.slice(cursor);

  if (out === original) return { ok: false, reason: "The edits do not change the file." };
  return { ok: true, content: out, editCount: located.length };
}

// ------------------------------------------------------------
// History
// ------------------------------------------------------------

// Keeps the newest messages that fit maxChars (always at least the newest one).
export function trimHistoryForPrompt(history, maxChars = 24000) {
  const list = Array.isArray(history) ? history.filter(m => m && typeof m.content === "string") : [];
  const kept = [];
  let used = 0;
  for (let i = list.length - 1; i >= 0; i--) {
    const size = list[i].content.length;
    if (kept.length && used + size > maxChars) break;
    kept.unshift({ role: list[i].role === "assistant" ? "assistant" : "user", content: list[i].content });
    used += size;
  }
  return kept;
}
