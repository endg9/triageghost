/**
 * jiraClient.js — thin wrapper over @forge/api for Jira + Confluence reads.
 *
 * READ-ONLY by design: every call is a GET. TriageGhost never writes to Jira
 * or Confluence (no comments posted, no fields changed, no transitions).
 * URLs use the documented `route` template tag, which URL-encodes the
 * interpolated values. The wrapper takes the `api` object as a parameter so
 * unit tests can inject a fake without touching @forge/api.
 *
 * SECURITY NOTE (conscious decision, P2 of the Xingchi review): all reads use
 * `api.asApp()`, i.e. the app's identity, not the calling user's. That is the
 * standard Forge pattern for Rovo agents (the agent needs to read issues the
 * user may not have open), but it means a summary or doc title from a
 * restricted project could reach a caller who lacks access to it. Mitigation
 * in place: the MCP tools are read-only and external MCP exposure is OFF by
 * default (opt-in per site in Atlassian Admin) — do NOT enable external
 * exposure until this is re-decided. A future hardening step is `asUser()`
 * where Forge supports it for the agent/panel paths.
 */

import api, { route } from '@forge/api';
import { extractText } from './triage.js';

export function createJiraClient(apiOverride) {
  const client = apiOverride || api;

  async function getJson(requestPromise) {
    const res = await requestPromise;
    if (!res.ok) {
      // Never leak the raw error body to the caller: it can contain internal
      // details or the query that was sent. Log it for diagnostics (Forge
      // logs are not user-visible) and throw a stable generic error.
      const body = await res.text().catch(() => '');
      console.error(`Atlassian API error ${res.status}: ${body.slice(0, 300)}`);
      throw new Error(`Atlassian API error: HTTP ${res.status}`);
    }
    return res.json();
  }

  return {
    /** Fetch one issue with the fields triage needs. */
    async getIssue(issueKey) {
      const data = await getJson(
        client.asApp().requestJira(route`/rest/api/3/issue/${issueKey}?fields=summary,description,status,updated,assignee,components,project`)
      );
      return {
        key: data.key,
        summary: data.fields?.summary || '',
        description: extractText(data.fields?.description),
        status: data.fields?.status?.name || '',
        statusCategory: data.fields?.status?.statusCategory?.key || '',
        updated: data.fields?.updated || null,
        assignee: data.fields?.assignee?.displayName || null,
        components: (data.fields?.components || []).map((c) => c.name),
        projectKey: data.fields?.project?.key || (() => { throw new Error(`Issue ${issueKey} has no project in the response`); })(),
      };
    },

    /** Run a JQL search, returning a slim list of issues.
     *
     * Uses GET /rest/api/3/search/jql — the legacy /rest/api/3/search
     * endpoint was fully removed by Atlassian (CHANGE-2046, rollout done
     * Aug–Oct 2025) and now returns 410 Gone. The new endpoint defaults to
     * fields=id, so `fields` is always sent explicitly. Pagination is cursor
     * based (nextPageToken); this wrapper reads a single page only (callers
     * cap maxResults at 25) and returns `nextPageToken` when present so a
     * caller can page if it ever needs more.
     */
    async searchIssues(jql, maxResults = 20) {
      const data = await getJson(
        client.asApp().requestJira(route`/rest/api/3/search/jql?jql=${jql}&maxResults=${maxResults}&fields=summary,status,updated,assignee`)
      );
      return {
        issues: (data.issues || []).map((i) => ({
          key: i.key,
          summary: i.fields?.summary || '',
          status: i.fields?.status?.name || '',
          updated: i.fields?.updated || null,
          assignee: i.fields?.assignee?.displayName || null,
        })),
        nextPageToken: data.nextPageToken || null,
      };
    },

    /** Search Confluence pages by CQL text query. Returns title + URL.
     * `_links.webui` is a RELATIVE path, so it is resolved against the
     * response-level `_links.base` to produce a complete, portable URL.
     */
    async searchConfluencePages(keywords, limit = 5) {
      const cql = keywords
        .slice(0, 4)
        .map((kw) => `text ~ "${kw.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`)
        .join(' OR ');
      if (!cql) return [];
      const data = await getJson(
        client.asApp().requestConfluence(route`/wiki/rest/api/content/search?cql=${`type=page AND (${cql})`}&limit=${limit}`)
      );
      const base = (data._links?.base || '').replace(/\/$/, '');
      return (data.results || []).map((p) => ({
        id: p.id,
        title: p.title,
        url: p._links?.webui ? `${base}${p._links.webui}` : null,
      }));
    },
  };
}
