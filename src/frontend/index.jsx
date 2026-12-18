/**
 * src/frontend/index.jsx — TriageGhost issue panel (UI Kit).
 *
 * Shows, for the issue the panel is open on: duplicate candidates with
 * confidence, suggested labels with reasons, and a stale warning when the
 * issue has not been updated for 30+ days. All data comes from the panel
 * resolver (src/index.js `getTriageSummary`); this file only renders it.
 *
 * The panel does NOT read the issue key itself — the resolver gets it from
 * the panel context (context.extension.issue.key). That is why there is no
 * useProductContext here.
 *
 * NOTE: `invoke` lives in '@forge/bridge' (verified in installed v5.17.0);
 * components live in '@forge/react' (verified in installed v11.17.0).
 */

import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Text,
  Heading,
  SectionMessage,
  Stack,
  Box,
  Strong,
  Button,
} from '@forge/react';
import { invoke } from '@forge/bridge';

/** Normalize a resolver response so a malformed shape can never crash render. */
function normalizeSummary(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const duplicates = Array.isArray(raw.duplicates) ? raw.duplicates : [];
  const labels = Array.isArray(raw.labels) ? raw.labels : [];
  return {
    ...raw,
    duplicates: duplicates.map((d) => ({
      ...d,
      similarity: Number.isFinite(d?.similarity) ? Math.min(1, Math.max(0, d.similarity)) : null,
    })),
    labels,
  };
}

const App = () => {
  const [summary, setSummary] = useState(null);
  const [error, setError] = useState(null);
  const [reloadCount, setReloadCount] = useState(0);

  useEffect(() => {
    setError(null);
    invoke('getTriageSummary')
      .then((raw) => {
        const normalized = normalizeSummary(raw);
        if (!normalized || !normalized.issueKey) {
          throw new Error('Triage summary came back in an unexpected format');
        }
        setSummary(normalized);
      })
      .catch((e) => setError(e?.message || 'Failed to load triage summary'));
  }, [reloadCount]);

  if (error) {
    return (
      <Stack space="space.200">
        <SectionMessage title="TriageGhost could not load" appearance="warning">
          <Text>{error}</Text>
        </SectionMessage>
        <Button onClick={() => setReloadCount((n) => n + 1)}>Try again</Button>
      </Stack>
    );
  }

  if (!summary) {
    return (
      <Stack space="space.200">
        <Text>Loading triage summary…</Text>
      </Stack>
    );
  }

  return (
    <Stack space="space.200">
      <Heading as="h3">TriageGhost — {summary.issueKey}</Heading>
      <Text>
        {summary.summary} — {summary.status}
        {summary.assignee ? ` · ${summary.assignee}` : ''}
      </Text>

      {summary.isStale && (
        <SectionMessage title="Stale issue" appearance="warning">
          <Text>
            No update for {summary.daysSinceUpdate} days. Consider re-triaging
            or closing it so the backlog stays honest.
          </Text>
        </SectionMessage>
      )}

      <Heading as="h4">Possible duplicates</Heading>
      {summary.duplicates.length === 0 ? (
        <Text>No similar issues found in this project.</Text>
      ) : (
        summary.duplicates.map((d) => (
          <Box key={d.key}>
            <Text>
              <Strong>{d.key}</Strong> — {d.summary} ({d.status}) · confidence:{' '}
              {d.confidence}
              {d.similarity !== null ? ` (${Math.round(d.similarity * 100)}%)` : ' (n/a)'}
            </Text>
          </Box>
        ))
      )}

      <Heading as="h4">Suggested labels</Heading>
      {summary.labels.length === 0 ? (
        <Text>No label suggestions for this issue.</Text>
      ) : (
        summary.labels.map((l) => (
          <Box key={l.label}>
            <Text>
              <Strong>{l.label}</Strong> — {l.reason}
            </Text>
          </Box>
        ))
      )}

      <Text>
        Full triage (fix-plan drafts, stale lists) is available from the
        TriageGhost agent in Rovo chat.
      </Text>
    </Stack>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
