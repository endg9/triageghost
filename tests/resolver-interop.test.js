/**
 * Regression test — production crash 11 Dec 2026:
 * "TypeError: out_namespaceObject is not a constructor" at module load,
 * because the default import of CJS @forge/resolver resolved to a namespace
 * object ({ default: Resolver }), not the class. handlers.test.js mocks
 * @forge/resolver, so it never caught this. This file imports the REAL
 * @forge/resolver (no mocks) and asserts src/index.js loads and exports a
 * callable panel handler.
 */

describe('resolver interop (real @forge/resolver, no mocks)', () => {
  test('src/index.js loads and handler is a function', async () => {
    const mod = await import('../src/index.js');
    expect(typeof mod.handler).toBe('function');
    expect(typeof mod.findDuplicates).toBe('function');
  });
});
