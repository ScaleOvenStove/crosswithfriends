import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

// localAuth caches the id and secret in module state, so each test loads a
// fresh copy of the module (a fresh copy is also how a second tab looks).
async function load() {
  vi.resetModules();
  return import('../localAuth');
}

describe('getLocalSecret', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    delete navigator.locks;
  });

  it('creates a 64-hex-char secret and stores it next to the id', async () => {
    const {getLocalSecret} = await load();
    const secret = await getLocalSecret();
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    expect(localStorage.getItem('dfac-secret')).toBe(secret);
    expect(localStorage.getItem('dfac-id')).toBeTruthy();
  });

  it('returns the same secret across page loads', async () => {
    const first = await (await load()).getLocalSecret();
    const second = await (await load()).getLocalSecret();
    expect(second).toBe(first);
  });

  it('replaces a malformed stored secret', async () => {
    localStorage.setItem('dfac-secret', 'not-a-secret');
    const {getLocalSecret} = await load();
    expect(await getLocalSecret()).toMatch(/^[0-9a-f]{64}$/);
  });

  it('creates the secret under a cross-tab lock, so tabs opening together share one', async () => {
    // A lock manager shared by both "tabs": runs callbacks one at a time.
    let tail = Promise.resolve();
    const request = vi.fn((name, cb) => {
      const run = tail.then(() => cb());
      tail = run.catch(() => {});
      return run;
    });
    navigator.locks = {request};
    const tabA = await load();
    const tabB = await load();
    const [a, b] = await Promise.all([tabA.getLocalSecret(), tabB.getLocalSecret()]);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(b).toBe(a);
    expect(request).toHaveBeenCalledWith('dfac-secret', expect.any(Function));
  });

  it('still gets a secret when the lock request fails', async () => {
    navigator.locks = {request: vi.fn().mockRejectedValue(new Error('no locks'))};
    const {getLocalSecret} = await load();
    expect(await getLocalSecret()).toMatch(/^[0-9a-f]{64}$/);
  });

  it('is null when storage is blocked (throwaway anon id)', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    const {default: getLocalId, getLocalSecret} = await load();
    expect(getLocalId().startsWith('anon')).toBe(true);
    expect(await getLocalSecret()).toBeNull();
  });

  it('is null when the browser has no crypto RNG', async () => {
    vi.spyOn(window.crypto, 'getRandomValues').mockImplementation(() => {
      throw new Error('no rng');
    });
    const {getLocalSecret} = await load();
    expect(await getLocalSecret()).toBeNull();
    expect(localStorage.getItem('dfac-secret')).toBeNull();
  });
});
