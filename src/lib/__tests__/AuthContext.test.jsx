import {act, useContext} from 'react';
import {createRoot} from 'react-dom/client';
import AuthContext, {AuthProvider, tokenLifetimeMs} from '../AuthContext';

const auth = vi.hoisted(() => ({
  refreshAccessToken: vi.fn(),
  getMe: vi.fn(),
  linkIdentity: vi.fn(),
  updatePreferences: vi.fn(),
  logout: vi.fn(),
}));
vi.mock('../../api/auth', () => auth);
vi.mock('../../sockets/getSocket', () => ({setSocketAuthToken: vi.fn(), markSocketAuthReady: vi.fn()}));
vi.mock('../../localAuth', () => ({default: () => 'dfac-1'}));

window.IS_REACT_ACT_ENVIRONMENT = true;

// A JWT-shaped token issued at serverNow (the server's clock, which can differ
// from the device's) and good for lifetimeMs; the signature is never checked
// on the client.
const jwt = (lifetimeMs, tag = 'a', serverNow = Date.now()) => {
  const iat = Math.floor(serverNow / 1000);
  const payload = btoa(JSON.stringify({sub: 'u1', iat, exp: iat + Math.floor(lifetimeMs / 1000), tag}))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  return `h.${payload}.s`;
};

let container;
let root;
let ctx;

function Probe() {
  ctx = useContext(AuthContext);
  return null;
}

beforeEach(() => {
  vi.clearAllMocks();
  auth.getMe.mockResolvedValue({id: 'u1', preferences: {darkMode: '0'}});
  auth.linkIdentity.mockResolvedValue(undefined);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

async function mount() {
  await act(async () => {
    root.render(
      <AuthProvider>
        <Probe />
      </AuthProvider>
    );
  });
}

describe('tokenLifetimeMs', () => {
  it('reads exp - iat from a JWT, in milliseconds, whatever the clock', () => {
    expect(tokenLifetimeMs(jwt(15 * 60 * 1000, 'a', 1_700_000_000_000))).toBe(15 * 60 * 1000);
  });

  it('returns null for anything that is not a readable JWT', () => {
    expect(tokenLifetimeMs('not-a-jwt')).toBeNull();
    expect(tokenLifetimeMs('a.b.c')).toBeNull();
  });
});

describe('AuthProvider token refresh', () => {
  it('refreshes at once when the page comes back after the token expired', async () => {
    const first = jwt(15 * 60 * 1000, 'first');
    const second = jwt(60 * 60 * 1000, 'second');
    auth.refreshAccessToken
      .mockResolvedValueOnce({accessToken: first})
      .mockResolvedValue({accessToken: second});
    await mount();
    expect(ctx.accessToken).toBe(first);

    // The phone slept for 20 minutes: the 14-minute timer never ran.
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + 20 * 60 * 1000);
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(auth.refreshAccessToken).toHaveBeenCalledTimes(2);
    expect(ctx.accessToken).toBe(second);
  });

  it('refreshes on wake even when the device clock runs behind the server', async () => {
    // The server's clock is 5 minutes ahead, so exp looks 20 minutes away.
    const first = jwt(15 * 60 * 1000, 'first', Date.now() + 5 * 60 * 1000);
    const second = jwt(15 * 60 * 1000, 'second');
    auth.refreshAccessToken
      .mockResolvedValueOnce({accessToken: first})
      .mockResolvedValue({accessToken: second});
    await mount();

    // 16 minutes later the token is dead on the server, though exp - Date.now()
    // still reads 4 minutes.
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + 16 * 60 * 1000);
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(auth.refreshAccessToken).toHaveBeenCalledTimes(2);
    expect(ctx.accessToken).toBe(second);
  });

  it('leaves a token with plenty of time left alone when the page comes back', async () => {
    auth.refreshAccessToken.mockResolvedValue({accessToken: jwt(15 * 60 * 1000)});
    await mount();
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('focus'));
    });
    expect(auth.refreshAccessToken).toHaveBeenCalledTimes(1);
  });

  it('shares one refresh between callers that ask at the same time', async () => {
    const first = jwt(15 * 60 * 1000, 'first');
    const second = jwt(60 * 60 * 1000, 'second');
    auth.refreshAccessToken.mockResolvedValueOnce({accessToken: first});
    await mount();

    let finish;
    auth.refreshAccessToken.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    let a;
    let b;
    await act(async () => {
      a = ctx.refreshSession();
      b = ctx.refreshSession();
      finish({accessToken: second});
    });
    expect(auth.refreshAccessToken).toHaveBeenCalledTimes(2); // one at mount, one shared
    expect(await a).toBe(second);
    expect(await b).toBe(second);
    expect(ctx.accessToken).toBe(second);
  });

  it('resolves to null when the session cannot be refreshed', async () => {
    auth.refreshAccessToken.mockResolvedValueOnce({accessToken: jwt(15 * 60 * 1000)});
    await mount();
    auth.refreshAccessToken.mockResolvedValueOnce(null);
    let result;
    await act(async () => {
      result = await ctx.refreshSession();
    });
    expect(result).toBeNull();
  });
});
