/**
 * Handler tests for src/index.js — full handler flow with a FAKE @forge/api.
 * No Atlassian account, no network. The fake mimics the real `route` tag
 * (URL-encodes interpolated values) and returns canned Jira/Confluence data.
 *
 * NOTE: this project is ESM ("type": "module"), so mocks use
 * jest.unstable_mockModule + dynamic import — plain jest.mock does NOT apply
 * to ESM imports.
 *
 * Run: npm test (from triageghost/)
 */

import { jest } from '@jest/globals';

const FAKE_ISSUE = {
  key: 'TG-1',
  fields: {
    summary: 'Login page crashes on submit',
    description: {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Clicking the login button crashes the app.' }] }],
    },
    status: { name: 'To Do', statusCategory: { key: 'new' } },
    updated: '2026-11-01T00:00:00.000Z',
    assignee: { displayName: 'Dewi' },
    components: [{ name: 'Auth' }],
    project: { key: 'TG' },
  },
};

const FAKE_SEARCH = {
  issues: [
    { key: 'TG-2', fields: { summary: 'Login page crashes on submit', status: { name: 'To Do' }, updated: '2026-12-10T00:00:00.000Z', assignee: { displayName: 'Budi' } } },
    { key: 'TG-3', fields: { summary: 'Add dark mode to settings', status: { name: 'Done' }, updated: '2026-12-09T00:00:00.000Z', assignee: null } },
    { key: 'TG-9', fields: { summary: 'Login crash fixed by retry', status: { name: 'Done' }, updated: '2026-10-01T00:00:00.000Z', assignee: { displayName: 'Dewi' } } },
  ],
};

const FAKE_CONFLUENCE = {
  _links: { base: 'https://example.atlassian.net/wiki' },
  results: [
    { id: '111', title: 'Auth troubleshooting guide', _links: { webui: '/spaces/TG/pages/111/Auth+troubleshooting+guide' } },
  ],
};

const FAKE_EMPTY_ISSUE = {
  key: 'TG-2',
  fields: {
    summary: 'The',
    description: null,
    status: { name: 'To Do', statusCategory: { key: 'new' } },
    updated: '2026-12-10T00:00:00.000Z',
    assignee: null,
    components: [],
    project: { key: 'TG' },
  },
};

function fakeResponse(json) {
  return { ok: true, json: async () => json, text: async () => JSON.stringify(json) };
}

const fakeApi = {
  asApp: () => ({
    requestJira: async (url) => {
      const decoded = decodeURIComponent(String(url));
      if (decoded.includes('/rest/api/3/issue/TG-1')) return fakeResponse(FAKE_ISSUE);
      if (decoded.includes('/rest/api/3/issue/TG-2')) return fakeResponse(FAKE_EMPTY_ISSUE);
      if (decoded.includes('/rest/api/3/search/jql')) return fakeResponse(FAKE_SEARCH);
      throw new Error(`unexpected Jira URL in fake: ${decoded}`);
    },
    requestConfluence: async () => fakeResponse(FAKE_CONFLUENCE),
  }),
  asUser: () => { throw new Error('asUser must not be used (read-only asApp design)'); },
};

jest.unstable_mockModule('@forge/api', () => ({
  __esModule: true,
  default: fakeApi,
  route: (strings, ...values) =>
    strings.reduce((acc, s, i) => acc + s + (values[i] !== undefined ? encodeURIComponent(String(values[i])) : ''), ''),
}));

// @forge/resolver's default import is the Resolver class in Forge's bundler,
// but plain Node ESM interop resolves it to the CJS exports object instead.
// Mock it with a faithful-enough stand-in. The store lives on the mocked
// class itself. The runtime dispatch shape (how Forge routes invoke() to a
// definition) is NOT simulated here — that wiring is verified live at deploy
// in real Jira.
jest.unstable_mockModule('@forge/resolver', () => {
  const store = {};
  class FakeResolver {
    define(key, fn) { store[key] = fn; return this; }
    getDefinitions() { return async () => ({ mocked: true }); }
  }
  FakeResolver.store = store;
  return { __esModule: true, default: FakeResolver };
});

const { findDuplicates, suggestLabels, draftFixPlan, staleEscalation, handler } = await import('../src/index.js');
const ResolverMock = (await import('@forge/resolver')).default;
const capturedDefinitions = ResolverMock.store;

describe('findDuplicates handler', () => {
  test('returns ranked duplicates for TG-1', async () => {
    const out = await findDuplicates({ issueKey: 'TG-1' });
    expect(out.issueKey).toBe('TG-1');
    expect(out.found).toBeGreaterThanOrEqual(1);
    expect(out.duplicates[0].key).toBe('TG-2');
    expect(out.duplicates[0].confidence).toBe('high');
    expect(out.duplicates.map((d) => d.key)).not.toContain('TG-3');
  });

  test('missing issueKey throws', async () => {
    await expect(findDuplicates({})).rejects.toThrow('issueKey is required');
  });

  test('malformed issueKey throws (no guessing)', async () => {
    await expect(findDuplicates({ issueKey: 'not-a-key' })).rejects.toThrow('issueKey is required');
    await expect(findDuplicates({ issueKey: 123 })).rejects.toThrow('issueKey is required');
  });

  test('issue with no searchable keywords returns an explicit note, no fake duplicates', async () => {
    const out = await findDuplicates({ issueKey: 'TG-2' });
    expect(out.found).toBe(0);
    expect(out.duplicates).toEqual([]);
    expect(out.note).toMatch(/No searchable keywords/);
  });
});

describe('suggestLabels handler', () => {
  test('suggests auth + bug labels with reasons', async () => {
    const out = await suggestLabels({ issueKey: 'TG-1' });
    const labels = out.suggestions.map((s) => s.label);
    expect(labels).toContain('auth');
    expect(labels).toContain('bug');
    expect(out.suggestions.every((s) => s.reason)).toBe(true);
  });
});

describe('draftFixPlan handler', () => {
  test('grounded plan cites the Confluence doc and TG-9, with an absolute URL', async () => {
    const out = await draftFixPlan({ issueKey: 'TG-1' });
    expect(out.grounded).toBe(true);
    expect(out.relatedDocs[0].title).toBe('Auth troubleshooting guide');
    expect(out.relatedDocs[0].id).toBe('111');
    expect(out.relatedDocs[0].url).toBe('https://example.atlassian.net/wiki/spaces/TG/pages/111/Auth+troubleshooting+guide');
    expect(out.similarResolved.map((i) => i.key)).toContain('TG-9');
    expect(JSON.stringify(out.steps)).toContain('TG-9');
  });
});

describe('staleEscalation handler', () => {
  test('returns stale issues with drafts', async () => {
    const out = await staleEscalation({ projectKey: 'TG', daysStale: 30 });
    expect(out.projectKey).toBe('TG');
    expect(out.daysThreshold).toBe(30);
    expect(out.found).toBeGreaterThanOrEqual(1);
    expect(out.stale[0].draft).toContain(out.stale[0].key);
  });

  test('defaults daysStale to 30', async () => {
    const out = await staleEscalation({ projectKey: 'TG' });
    expect(out.daysThreshold).toBe(30);
  });

  test('accepts a numeric string for daysStale', async () => {
    const out = await staleEscalation({ projectKey: 'TG', daysStale: '60' });
    expect(out.daysThreshold).toBe(60);
    expect(out.found).toBeGreaterThanOrEqual(1); // TG-9 is 71 days old
  });

  test('rejects invalid daysStale instead of silently defaulting', async () => {
    await expect(staleEscalation({ projectKey: 'TG', daysStale: 0 })).rejects.toThrow('daysStale must be');
    await expect(staleEscalation({ projectKey: 'TG', daysStale: 400 })).rejects.toThrow('daysStale must be');
    await expect(staleEscalation({ projectKey: 'TG', daysStale: 'soon' })).rejects.toThrow('daysStale must be');
  });

  test('rejects a malformed projectKey', async () => {
    await expect(staleEscalation({ projectKey: 'tg project' })).rejects.toThrow('projectKey is required');
  });
});

describe('panel resolver (getTriageSummary callback)', () => {
  test('returns the triage summary for the issue in context', async () => {
    const fn = capturedDefinitions['getTriageSummary'];
    expect(typeof fn).toBe('function');
    const out = await fn({ context: { extension: { issue: { key: 'TG-1' } } } });
    expect(out.issueKey).toBe('TG-1');
    expect(out.duplicates[0].key).toBe('TG-2');
    expect(out.labels.map((l) => l.label)).toContain('auth');
    // TG-1 updated 2026-11-01; today is Dec 2026 in real time => stale
    expect(out.isStale).toBe(true);
    expect(out.daysSinceUpdate).toBeGreaterThanOrEqual(30);
  });

  test('throws without an issue in context', async () => {
    const fn = capturedDefinitions['getTriageSummary'];
    await expect(fn({ context: {} })).rejects.toThrow('No issue in panel context');
  });
});
