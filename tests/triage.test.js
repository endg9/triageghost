/**
 * Unit tests for src/triage.js — pure logic, no Atlassian API needed.
 * Run: npm test (from triageghost/)
 */

import {
  tokenize,
  jaccard,
  confidenceBand,
  rankDuplicates,
  escapeJqlString,
  buildDuplicateJql,
  buildStaleJql,
  daysSince,
  suggestLabelsForIssue,
  draftFixPlanFromGrounding,
  escalationDraft,
  extractText,
} from '../src/triage.js';

describe('tokenize', () => {
  test('lowercases, drops stopwords and short tokens', () => {
    const tokens = tokenize('The Login page crashes when I click Submit');
    expect(tokens.has('login')).toBe(true);
    expect(tokens.has('crashes')).toBe(true);
    expect(tokens.has('the')).toBe(false);
    expect(tokens.has('i')).toBe(false);
    expect(tokens.has('click')).toBe(true);
  });

  test('keeps non-ASCII letters (Indonesian / accented words)', () => {
    const tokens = tokenize('Pengguna tidak bisa masuk ke aplikasi café');
    expect(tokens.has('pengguna')).toBe(true);
    expect(tokens.has('café')).toBe(true);
    expect(tokens.has('masuk')).toBe(true);
  });

  test('empty input gives empty set', () => {
    expect(tokenize('').size).toBe(0);
    expect(tokenize(null).size).toBe(0);
  });
});

describe('jaccard', () => {
  test('identical sets score 1', () => {
    expect(jaccard(new Set(['a', 'b']), new Set(['a', 'b']))).toBe(1);
  });
  test('disjoint sets score 0', () => {
    expect(jaccard(new Set(['a']), new Set(['b']))).toBe(0);
  });
  test('partial overlap', () => {
    expect(jaccard(new Set(['a', 'b']), new Set(['b', 'c']))).toBeCloseTo(1 / 3);
  });
  test('empty set scores 0', () => {
    expect(jaccard(new Set(), new Set(['a']))).toBe(0);
  });
});

describe('confidenceBand', () => {
  test('bands', () => {
    expect(confidenceBand(0.8)).toBe('high');
    expect(confidenceBand(0.5)).toBe('high');
    expect(confidenceBand(0.4)).toBe('medium');
    expect(confidenceBand(0.29)).toBe('low');
  });
});

describe('rankDuplicates', () => {
  const candidates = [
    { key: 'TG-2', summary: 'Login page crashes on submit', status: 'To Do' },
    { key: 'TG-3', summary: 'Add dark mode to settings', status: 'Done' },
    { key: 'TG-4', summary: 'Login crashes after submit button', status: 'In Progress' },
  ];

  test('ranks most similar first, drops zero-similarity', () => {
    const ranked = rankDuplicates('Login page crashes when clicking submit', candidates);
    expect(ranked.map((r) => r.key)).toEqual(['TG-2', 'TG-4']);
    expect(ranked[0].similarity).toBeGreaterThanOrEqual(ranked[1].similarity);
    expect(ranked[0].confidence).toBeDefined();
  });

  test('respects limit and validates it', () => {
    const ranked = rankDuplicates('Login page crashes when clicking submit', candidates, 1);
    expect(ranked).toHaveLength(1);
    // invalid limit falls back to the default (5), not a surprise slice
    expect(rankDuplicates('Login page crashes when clicking submit', candidates, -1)).toHaveLength(2);
    expect(rankDuplicates('Login page crashes when clicking submit', candidates, null)).toHaveLength(2);
  });

  test('scores on summary only, raw score kept for sort', () => {
    const ranked = rankDuplicates('Login page crashes on submit', candidates);
    expect(ranked[0].key).toBe('TG-2');
    expect(ranked[0].similarity).toBe(1); // identical summary => raw 1
    expect(ranked[1].similarity).toBeCloseTo(0.6);
  });

  test('empty source text returns nothing', () => {
    expect(rankDuplicates('', candidates)).toEqual([]);
  });
});

describe('JQL builders', () => {
  test('buildDuplicateJql includes project, keywords, excludes self', () => {
    const jql = buildDuplicateJql('TG', ['login', 'crash'], 'TG-1');
    expect(jql).toContain('project = "TG"');
    expect(jql).toContain('summary ~ "login"');
    expect(jql).toContain('summary ~ "crash"');
    expect(jql).toContain('key != "TG-1"');
  });

  test('escapeJqlString escapes quotes and backslashes', () => {
    expect(escapeJqlString('a"b\\c')).toBe('a\\"b\\\\c');
  });

  test('buildStaleJql defaults to 30 days and excludes Done', () => {
    const jql = buildStaleJql('TG');
    expect(jql).toContain('updated <= "-30d"');
    expect(jql).toContain('statusCategory != Done');
    expect(buildStaleJql('TG', 14)).toContain('updated <= "-14d"');
  });
});

describe('daysSince', () => {
  test('computes whole days', () => {
    const now = new Date('2026-12-11T00:00:00Z');
    expect(daysSince('2026-12-01T00:00:00Z', now)).toBe(10);
    expect(daysSince('not-a-date', now)).toBeNull();
  });

  test('null / 0 / non-string input returns null, not epoch math', () => {
    const now = new Date('2026-12-11T00:00:00Z');
    expect(daysSince(null, now)).toBeNull();
    expect(daysSince(undefined, now)).toBeNull();
    expect(daysSince(0, now)).toBeNull();
  });
});

describe('suggestLabelsForIssue', () => {
  test('keyword hits with reasons', () => {
    const out = suggestLabelsForIssue({
      summary: 'Login fails with timeout on slow network',
      description: '',
      components: [],
    });
    const labels = out.map((s) => s.label);
    expect(labels).toContain('auth');
    expect(labels).toContain('performance');
    expect(out.find((s) => s.label === 'auth').reason).toMatch(/login/);
  });

  test('component names become clean slug labels', () => {
    const out = suggestLabelsForIssue({ summary: 'Minor tweak', description: '', components: ['Checkout'] });
    expect(out.map((s) => s.label)).toContain('checkout');
  });

  test('multi-word components slugify with hyphens, dotted names do not collide', () => {
    const out = suggestLabelsForIssue({ summary: 'Minor tweak', description: '', components: ['Customer Support', 'foo.bar'] });
    const labels = out.map((s) => s.label);
    expect(labels).toContain('customer-support');
    expect(labels).not.toContain('customersupport');
    expect(labels).toContain('foo-bar');
    expect(labels).not.toContain('foobar');
  });

  test('whole-word matching only: no substring false positives', () => {
    const out = suggestLabelsForIssue({
      summary: 'The doctor joined the contest about capital metadata',
      description: '',
      components: [],
    });
    const labels = out.map((s) => s.label);
    expect(labels).not.toContain('docs');
    expect(labels).not.toContain('testing');
    expect(labels).not.toContain('api');
    expect(labels).not.toContain('data');
    expect(labels).toEqual([]);
  });

  test('no evidence gives no labels', () => {
    expect(suggestLabelsForIssue({ summary: 'Zebra', description: '', components: [] })).toEqual([]);
  });
});

describe('draftFixPlanFromGrounding', () => {
  test('grounded plan references docs and resolved issues', () => {
    const plan = draftFixPlanFromGrounding({
      issueKey: 'TG-1',
      summary: 'Login crashes',
      relatedDocs: [{ title: 'Auth guide', url: '/wiki/auth' }],
      similarResolved: [{ key: 'TG-9', summary: 'Login crash fixed', status: 'Done' }],
    });
    expect(plan.grounded).toBe(true);
    expect(plan.steps.length).toBeGreaterThanOrEqual(3);
    expect(JSON.stringify(plan.steps)).toContain('TG-9');
    expect(JSON.stringify(plan.steps)).toContain('Auth guide');
  });

  test('ungrounded plan says so honestly', () => {
    const plan = draftFixPlanFromGrounding({ issueKey: 'TG-1', summary: 'Weird bug', relatedDocs: [], similarResolved: [] });
    expect(plan.grounded).toBe(false);
    expect(plan.groundingNote).toMatch(/No related Confluence pages/);
    expect(plan.steps.length).toBe(3); // explicit no-grounding note + reproduce + test
    expect(plan.steps[0].step).toMatch(/No related documentation/);
  });
});

describe('escalationDraft', () => {
  test('mentions key, days and assignee', () => {
    const draft = escalationDraft({ issueKey: 'TG-7', summary: 'Old bug', daysStale: 45, assignee: 'Dewi' });
    expect(draft).toContain('TG-7');
    expect(draft).toContain('45 days');
    expect(draft).toContain('Dewi');
  });
});

describe('extractText', () => {
  test('flattens ADF paragraphs', () => {
    const adf = {
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'Hello' }, { type: 'text', text: 'world' }] },
        { type: 'heading', content: [{ type: 'text', text: 'Title' }] },
      ],
    };
    expect(extractText(adf)).toBe('Hello world Title');
  });

  test('passes strings through, empty for null', () => {
    expect(extractText('plain')).toBe('plain');
    expect(extractText(null)).toBe('');
  });
});
