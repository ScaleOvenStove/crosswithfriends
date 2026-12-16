import {beforeEach, describe, expect, it, vi} from 'vitest';

// localAuth caches the id and secret in module state, so each test loads a
// fresh copy of the module.
async function load() {
  vi.resetModules();
  return import('../localAuth');
}

describe('getLocalSecret', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it('creates a 64-hex-char secret and stores it next to the id', async () => {
    const {getLocalSecret} = await load();
    const secret = getLocalSecret();
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    expect(localStorage.getItem('dfac-secret')).toBe(secret);
    expect(localStorage.getItem('dfac-id')).toBeTruthy();
  });

  it('returns the same secret across page loads', async () => {
    const first = (await load()).getLocalSecret();
    const second = (await load()).getLocalSecret();
    expect(second).toBe(first);
  });

  it('replaces a malformed stored secret', async () => {
    localStorage.setItem('dfac-secret', 'not-a-secret');
    const {getLocalSecret} = await load();
    expect(getLocalSecret()).toMatch(/^[0-9a-f]{64}$/);
  });

  it('is null when storage is blocked (throwaway anon id)', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    const {default: getLocalId, getLocalSecret} = await load();
    expect(getLocalId().startsWith('anon')).toBe(true);
    expect(getLocalSecret()).toBeNull();
  });

  it('is null when the browser has no crypto RNG', async () => {
    vi.spyOn(window.crypto, 'getRandomValues').mockImplementation(() => {
      throw new Error('no rng');
    });
    const {getLocalSecret} = await load();
    expect(getLocalSecret()).toBeNull();
    expect(localStorage.getItem('dfac-secret')).toBeNull();
  });
});
