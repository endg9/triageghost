/**
 * index.js — Forge function handlers for TriageGhost.
 *
 * Agent actions (rovo:agent) and MCP tools (rovo:mcp, read-only) both land
 * here. Every handler reads Jira/Confluence through jiraClient and returns
 * structured data; the Rovo agent phrases it for the user. No handler writes
 * anything — TriageGhost is read-only.
 *
 * The panel resolver (`handler`, used by jira:issuePanel) runs the same
 * triage for the issue the panel is open on and returns one summary object.
 */

import ResolverImport from '@forge/resolver';
import api from '@forge/api';

// @forge/resolver is CommonJS (exports.default = Resolver). Depending on the
// bundler/runtime interop, the default import is either the Resolver class
// itself, { default: Resolver }, or { default: { default: Resolver } }.
// Production bundle 11 Dec 2026 gave the namespace object and
// `new Resolver()` crashed at module load ("out_namespaceObject is not a
// constructor"), taking down every function in this file. Unwrap all shapes.
const Resolver = typeof ResolverImport === 'function'
  ? ResolverImport
  : (ResolverImport?.default?.default ?? ResolverImport?.default ?? ResolverImport);
import { createJiraClient } from './jiraClient.js';
import {
  tokenize,
  rankDuplicates,
  buildDuplicateJql,
  buildStaleJql,
  daysSince,
  suggestLabelsForIssue,
  draftFixPlanFromGrounding,
  escalationDraft,
} from './triage.js';

function requireIssueKey(payload) {
  const key = payload?.issueKey;
  if (typeof key !== 'string' || !/^[A-Za-z0-9]+-\d+$/.test(key.trim())) {
    throw new Error('issueKey is required and must look like TG-123');
  }
  return key.trim();
}

function requireProjectKey(payload) {
  const key = payload?.projectKey;
  if (typeof key !== 'string' || !/^[A-Za-z0-9]+$/.test(key.trim())) {
    throw new Error('projectKey is required and must look like TG');
  }
  return key.trim();
}

/**
 * Parse the daysStale input. Default 30 ONLY when absent. A present value
 * must be an integer in 1..365 (numeric strings are accepted, e.g. "60");
 * anything else is rejected with a clear error instead of silently
 * defaulting.
 */
function parseDaysStale(value) {
  if (value === undefined || value === null || value === '') return 30;
  const n = typeof value === 'string' ? Number(value.trim()) : value;
  if (!Number.isInteger(n) || n < 1 || n > 365) {
    throw new Error('daysStale must be a whole number of days between 1 and 365');
  }
  return n;
}

/** 1. Find duplicate issues for the given issue. */
export async function findDuplicates(payload) {
  const issueKey = requireIssueKey(payload);
  const jira = createJiraClient(api);
  const issue = await jira.getIssue(issueKey);
  const keywords = [...tokenize(`${issue.summary} ${issue.description}`)];
  if (keywords.length === 0) {
    return {
      issueKey: issue.key,
      summary: issue.summary,
      searchedKeywords: [],
      duplicates: [],
      found: 0,
      note: 'No searchable keywords could be extracted from this issue, so no duplicate search was run.',
    };
  }
  const jql = buildDuplicateJql(issue.projectKey, keywords, issueKey);
  const { issues } = await jira.searchIssues(jql, 20);
  const duplicates = rankDuplicates(issue.summary, issues, 5);
  return {
    issueKey: issue.key,
    summary: issue.summary,
    searchedKeywords: keywords.slice(0, 4),
    duplicates,
    found: duplicates.length,
  };
}

/** 2. Suggest labels for the given issue, with reasons. */
export async function suggestLabels(payload) {
  const issueKey = requireIssueKey(payload);
  const jira = createJiraClient(api);
  const issue = await jira.getIssue(issueKey);
  const suggestions = suggestLabelsForIssue({
    summary: issue.summary,
    description: issue.description,
    components: issue.components,
  });
  return { issueKey: issue.key, summary: issue.summary, suggestions };
}

/** 3. Draft a fix plan grounded in Confluence docs + resolved look-alikes. */
export async function draftFixPlan(payload) {
  const issueKey = requireIssueKey(payload);
  const jira = createJiraClient(api);
  const issue = await jira.getIssue(issueKey);
  const keywords = [...tokenize(`${issue.summary} ${issue.description}`)];

  // Confluence may not be activated on the site (or may error): degrade to
  // Jira-only grounding instead of failing the whole action.
  let relatedDocs = [];
  let confluenceAvailable = true;
  if (keywords.length > 0) {
    try {
      relatedDocs = await jira.searchConfluencePages(keywords, 5);
    } catch (err) {
      confluenceAvailable = false;
      console.error(`Confluence search unavailable: ${err.message}`);
    }
  }

  let similarResolved = [];
  if (keywords.length > 0) {
    const doneJql = `${buildDuplicateJql(issue.projectKey, keywords, issueKey)} AND statusCategory = Done`;
    const { issues } = await jira.searchIssues(doneJql, 20);
    similarResolved = rankDuplicates(issue.summary, issues, 3)
      .map((c) => ({ key: c.key, summary: c.summary, status: c.status }));
  }

  return {
    ...draftFixPlanFromGrounding({
      issueKey: issue.key,
      summary: issue.summary,
      relatedDocs,
      similarResolved,
    }),
    confluenceAvailable,
  };
}

/** 4. List stale issues in a project, with a draft escalation note each. */
export async function staleEscalation(payload) {
  const projectKey = requireProjectKey(payload);
  const days = parseDaysStale(payload?.daysStale);
  const jira = createJiraClient(api);
  const jql = buildStaleJql(projectKey, days);
  const { issues } = await jira.searchIssues(jql, 25);
  // Only issues with a valid, parseable updated date count as stale.
  // Issues without one are left out (never silently presented with a
  // made-up day count).
  const stale = issues
    .map((i) => {
      const daysStale = daysSince(i.updated);
      return { ...i, daysStale };
    })
    .filter((i) => Number.isFinite(i.daysStale) && i.daysStale >= days)
    .slice(0, 10)
    .map((i) => ({
      ...i,
      draft: escalationDraft({ issueKey: i.key, summary: i.summary, daysStale: i.daysStale, assignee: i.assignee }),
    }));
  return { projectKey, daysThreshold: days, stale, found: stale.length };
}

// ---------------------------------------------------------------------------
// Issue panel resolver (jira:issuePanel, UI Kit)
// ---------------------------------------------------------------------------

const resolver = new Resolver();

resolver.define('getTriageSummary', async ({ context }) => {
  const issueKey = context?.extension?.issue?.key;
  if (!issueKey) throw new Error('No issue in panel context');
  const jira = createJiraClient(api);
  const issue = await jira.getIssue(issueKey);
  const keywords = [...tokenize(`${issue.summary} ${issue.description}`)];
  let duplicates = [];
  if (keywords.length > 0) {
    const jql = buildDuplicateJql(issue.projectKey, keywords, issueKey);
    const { issues } = await jira.searchIssues(jql, 20);
    duplicates = rankDuplicates(issue.summary, issues, 3);
  }
  const labels = suggestLabelsForIssue({
    summary: issue.summary,
    description: issue.description,
    components: issue.components,
  });
  const daysStale = daysSince(issue.updated);
  return {
    issueKey: issue.key,
    summary: issue.summary,
    status: issue.status,
    assignee: issue.assignee,
    updated: issue.updated,
    daysSinceUpdate: daysStale,
    isStale: daysStale !== null && daysStale >= 30,
    duplicates,
    labels,
  };
});

export const handler = resolver.getDefinitions();
