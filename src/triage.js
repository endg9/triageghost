/**
 * triage.js — pure triage logic for TriageGhost.
 *
 * Everything in this file is dependency-free and unit-testable without any
 * Atlassian API. The Forge handlers in index.js fetch data and call these
 * functions; the agent (Rovo LLM) only ever presents what these functions
 * return, so nothing here invents data.
 */

// Small English stopword list — keeps similarity and keyword search focused
// on meaningful words. Deliberately short: over-aggressive stopword removal
// would hide real duplicates.
export const STOPWORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'of', 'to', 'in', 'on', 'for', 'with',
  'when', 'after', 'before', 'is', 'are', 'was', 'were', 'be', 'been',
  'it', 'its', 'this', 'that', 'these', 'those', 'by', 'at', 'from',
  'as', 'into', 'not', 'no', 'do', 'does', 'did', 'can', 'could', 'should',
  'please', 'i', 'we', 'you', 'he', 'she', 'they', 'our', 'your', 'their',
  'but', 'if', 'then', 'than', 'so', 'such', 'via', 'per', 'an', 'am'
]);

/**
 * Split text into lowercase word tokens, dropping stopwords and tokens
 * shorter than 3 characters (noise like "v2", "x1" rarely identifies a dup).
 * Unicode-aware: letters from any script are kept (issues in Indonesian or
 * with accented words must not be shredded). Returns a Set (duplicates
 * inside one issue don't inflate similarity).
 */
export function tokenize(text) {
  if (!text) return new Set();
  const words = String(text)
    .toLowerCase()
    .normalize('NFKC')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !STOPWORDS.has(w));
  return new Set(words);
}

/**
 * Jaccard similarity between two token sets: |A ∩ B| / |A ∪ B|.
 * 0 = nothing in common, 1 = identical token sets.
 */
export function jaccard(setA, setB) {
  if (setA.size === 0 || setB.size === 0) return 0;
  let intersection = 0;
  for (const token of setA) {
    if (setB.has(token)) intersection += 1;
  }
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

export function confidenceBand(score) {
  if (score >= 0.5) return 'high';
  if (score >= 0.3) return 'medium';
  return 'low';
}

/**
 * Rank candidate issues by similarity to the source issue's SUMMARY.
 * Symmetric by design: both sides are scored on summary text only, so an
 * identical summary always scores 1 even if the source has a long
 * description (the description still feeds the JQL keyword search that
 * FINDS candidates — ranking just doesn't re-weigh it).
 * `candidates` — [{ key, summary, status, updated, assignee }] (self already excluded).
 * Returns up to `limit` candidates with raw similarity + confidence, best
 * first. `similarity` is the RAW score (filter/sort use it); only the
 * display layer rounds it. Candidates sharing zero meaningful tokens are
 * dropped (score 0).
 */
export function rankDuplicates(sourceSummary, candidates, limit = 5) {
  const safeLimit = Number.isInteger(limit) && limit >= 0 ? limit : 5;
  const sourceTokens = tokenize(sourceSummary);
  if (sourceTokens.size === 0) return [];
  const scored = candidates
    .map((c) => {
      const score = jaccard(sourceTokens, tokenize(c.summary || ''));
      return { ...c, similarity: score, confidence: confidenceBand(score) };
    })
    .filter((c) => c.similarity > 0)
    .sort((a, b) => b.similarity - a.similarity);
  return scored.slice(0, safeLimit);
}

/**
 * Escape a keyword for safe use inside a JQL double-quoted string.
 * JQL: backslash and double-quote must be escaped.
 */
export function escapeJqlString(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/**
 * Build a JQL query that finds issues whose summary contains at least one
 * of the source issue's top keywords. `keywords` are already tokenized words.
 * `excludeKey` — the source issue itself, never a duplicate of itself.
 */
export function buildDuplicateJql(projectKey, keywords, excludeKey, maxKeywords = 4) {
  const safeMax = Number.isInteger(maxKeywords) && maxKeywords >= 1 ? maxKeywords : 4;
  const kws = [...new Set(keywords)].filter(Boolean).slice(0, safeMax);
  const clauses = kws.map((kw) => `summary ~ "${escapeJqlString(kw)}"`).join(' OR ');
  const base = clauses
    ? `project = "${escapeJqlString(projectKey)}" AND (${clauses})`
    : `project = "${escapeJqlString(projectKey)}"`;
  return excludeKey
    ? `${base} AND key != "${escapeJqlString(excludeKey)}"`
    : base;
}

/**
 * Build a JQL query for stale issues: not updated for at least `days` days
 * and not in a Done status category. Oldest first (most stale on top).
 */
export function buildStaleJql(projectKey, days) {
  const d = Number.isFinite(days) && days > 0 ? Math.floor(days) : 30;
  return `project = "${escapeJqlString(projectKey)}" AND updated <= "-${d}d" AND statusCategory != Done ORDER BY updated ASC`;
}

/** Whole days between now and an ISO date string. Returns null for missing/invalid input. */
export function daysSince(isoDate, now = new Date()) {
  if (isoDate === null || isoDate === undefined || typeof isoDate !== 'string') return null;
  const then = new Date(isoDate);
  const nowDate = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(then.getTime()) || Number.isNaN(nowDate.getTime())) return null;
  return Math.floor((nowDate.getTime() - then.getTime()) / 86400000);
}

// ---------------------------------------------------------------------------
// Label suggestions
// ---------------------------------------------------------------------------
//
// Keyword → label map. Every suggestion carries the keyword that triggered
// it, so the agent can show a reason and the user can judge it. Labels are
// deliberately generic (they exist in most Jira projects); project-specific
// labels come from the issue's components instead.

export const LABEL_RULES = [
  { keywords: ['crash', 'exception', 'error', 'fail', 'failure', 'broken', 'bug', 'incorrect', 'wrong'], label: 'bug' },
  { keywords: ['slow', 'performance', 'latency', 'timeout', 'lag', 'memory', 'leak'], label: 'performance' },
  { keywords: ['login', 'logout', 'auth', 'authentication', 'password', 'permission', 'access', 'sso', 'oauth'], label: 'auth' },
  { keywords: ['button', 'layout', 'css', 'mobile', 'responsive', 'ui', 'screen', 'display', 'alignment'], label: 'ui' },
  { keywords: ['api', 'endpoint', 'webhook', 'request', 'response', 'integration'], label: 'api' },
  { keywords: ['doc', 'docs', 'documentation', 'readme', 'guide', 'tutorial'], label: 'docs' },
  { keywords: ['security', 'vulnerability', 'xss', 'injection', 'csrf', 'exploit'], label: 'security' },
  { keywords: ['database', 'query', 'migration', 'data', 'import', 'export'], label: 'data' },
  { keywords: ['test', 'flaky', 'ci', 'pipeline', 'build'], label: 'testing' },
  { keywords: ['regression', 'regressed', 'used-to-work', 'previously'], label: 'regression' },
  { keywords: ['onboarding', 'signup', 'sign-up', 'register', 'registration'], label: 'onboarding' },
  { keywords: ['payment', 'billing', 'invoice', 'subscription', 'checkout', 'refund'], label: 'billing' },
];

/** Escape a string for use inside a RegExp literal. */
function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Test whether `keyword` appears as a WHOLE word in `text` (word boundaries),
 * allowing common English inflections (crash/crashes/crashed/crashing,
 * doc/docs, test/tests/testing). The leading boundary is what blocks
 * substring false positives: "doctor" is not "doc", "contest" is not "test". */
function hasWholeWord(text, keyword) {
  return new RegExp(`\\b${escapeRegExp(keyword)}(es|s|ed|ing)?\\b`, 'i').test(text);
}

/**
 * Turn a Jira component name into a safe label slug, or null if it can't be
 * one clean word. "Customer Support" -> "customer-support"; "foo.bar" ->
 * "foo-bar" (no collision with "foobar"); names with other junk are rejected
 * rather than mangled.
 */
export function componentToLabel(component) {
  const slug = String(component || '')
    .trim()
    .toLowerCase()
    .replace(/[\s_./]+/g, '-')
    .replace(/[^a-z0-9-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  if (slug.length < 3 || slug.length > 20) return null;
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(slug)) return null;
  return slug;
}

/**
 * Suggest labels for an issue from its summary, description and components.
 * Returns [{ label, reason }] — reason names the evidence (keyword or component).
 * Keyword matching is WHOLE-WORD only: "doctor" must not trigger "docs",
 * "contest" must not trigger "testing", "capital" must not trigger "api".
 */
export function suggestLabelsForIssue({ summary = '', description = '', components = [] }) {
  const text = `${summary} ${description}`;
  const found = new Map(); // label -> reason
  for (const rule of LABEL_RULES) {
    const hit = rule.keywords.find((kw) => hasWholeWord(text, kw));
    if (hit && !found.has(rule.label)) {
      found.set(rule.label, `matches keyword "${hit}" in summary/description`);
    }
  }
  for (const component of components) {
    const label = componentToLabel(component);
    if (label && !found.has(label)) {
      found.set(label, `from component "${component}"`);
    }
  }
  return [...found.entries()].map(([label, reason]) => ({ label, reason }));
}

/**
 * Draft a fix plan from GROUNDED inputs only: related Confluence pages and
 * similar resolved issues that were actually retrieved. Steps reference their
 * source by key/title so the agent — and the user — can check them.
 * Nothing here invents a fix; if there is no grounding, the plan says so
 * explicitly and only offers generic reproduce + test steps.
 */
export function draftFixPlanFromGrounding({ issueKey, summary, relatedDocs = [], similarResolved = [] }) {
  const grounded = relatedDocs.length > 0 || similarResolved.length > 0;
  const steps = [];
  if (relatedDocs.length > 0) {
    const docList = relatedDocs.map((d) => `"${d.title}" (${d.url || d.id})`).join('; ');
    steps.push({
      step: `Read the related documentation before changing code: ${docList}.`,
      source: relatedDocs.map((d) => d.title),
    });
  }
  if (similarResolved.length > 0) {
    const refList = similarResolved.map((i) => `${i.key} — ${i.summary}`).join('; ');
    steps.push({
      step: `Check how similar issues were fixed before: ${refList}. Reuse the approach where it fits, and link the issue as related.`,
      source: similarResolved.map((i) => i.key),
    });
  }
  if (!grounded) {
    steps.push({
      step: `No related documentation or similar resolved issues were found for this issue, so there is no grounded fix plan yet. Investigate from scratch: search Confluence and past issues for the error text before writing code.`,
      source: [],
    });
  }
  steps.push({
    step: `Reproduce "${summary}" (${issueKey}) on a clean checkout, note the exact steps, then implement the smallest fix that addresses the root cause.`,
    source: [issueKey],
  });
  steps.push({
    step: `Add or update a test that fails without the fix and passes with it, then ask for review.`,
    source: [issueKey],
  });
  return {
    issueKey,
    summary,
    relatedDocs: relatedDocs.map((d) => ({ id: d.id || null, title: d.title, url: d.url || null })),
    similarResolved: similarResolved.map((i) => ({ key: i.key, summary: i.summary, status: i.status })),
    steps,
    grounded,
    groundingNote: grounded
      ? null
      : 'No related Confluence pages or similar resolved issues were found; the steps below are generic only.',
  };
}

/** Short, polite escalation draft for one stale issue. Pure text template. */
export function escalationDraft({ issueKey, summary, daysStale, assignee }) {
  const who = assignee ? ` (assignee: ${assignee})` : '';
  return (
    `Heads up: ${issueKey} — "${summary}" has had no update for ${daysStale} day${daysStale === 1 ? '' : 's'}${who}. ` +
    `Is this still relevant? If yes, please update the status or reassign; if not, let's close it so the backlog stays honest.`
  );
}

/**
 * Extract plain text from a Jira ADF (Atlassian Document Format) description.
 * Handles the common node types (paragraph, text, headings, lists). Anything
 * unknown is skipped rather than crashing — a missing description must never
 * break triage.
 */
export function extractText(adf) {
  if (!adf) return '';
  if (typeof adf === 'string') return adf;
  const parts = [];
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'text' && typeof node.text === 'string') parts.push(node.text);
    if (Array.isArray(node.content)) node.content.forEach(walk);
  };
  walk(adf);
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}
