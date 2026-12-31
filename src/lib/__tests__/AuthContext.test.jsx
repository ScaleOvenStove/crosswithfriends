import {act, useContext} from 'react';
import {createRoot} from 'react-dom/client';
import AuthContext, {AuthProvider, tokenExpiresAt} from '../AuthContext';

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

// A JWT-shaped token whose payload carries exp; the signature is never checked
// on the client.
const jwt = (expMs, tag = 'a') => {
  const payload = btoa(JSON.stringify({sub: 'u1', exp: Math.floor(expMs / 1000), tag}))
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

describe('tokenExpiresAt', () => {
  it('reads exp from a JWT, in milliseconds', () => {
    expect(tokenExpiresAt(jwt(1_700_000_000_000))).toBe(1_700_000_000_000);
  });

  it('returns null for anything that is not a readable JWT', () => {
    expect(tokenExpiresAt('not-a-jwt')).toBeNull();
    expect(tokenExpiresAt('a.b.c')).toBeNull();
  });
});

describe('AuthProvider token refresh', () => {
  it('refreshes at once when the page comes back after the token expired', async () => {
    const first = jwt(Date.now() + 15 * 60 * 1000, 'first');
    const second = jwt(Date.now() + 60 * 60 * 1000, 'second');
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

  it('leaves a token with plenty of time left alone when the page comes back', async () => {
    auth.refreshAccessToken.mockResolvedValue({accessToken: jwt(Date.now() + 15 * 60 * 1000)});
    await mount();
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('focus'));
    });
    expect(auth.refreshAccessToken).toHaveBeenCalledTimes(1);
  });

  it('shares one refresh between callers that ask at the same time', async () => {
    const first = jwt(Date.now() + 15 * 60 * 1000, 'first');
    const second = jwt(Date.now() + 60 * 60 * 1000, 'second');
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
    auth.refreshAccessToken.mockResolvedValueOnce({accessToken: jwt(Date.now() + 15 * 60 * 1000)});
    await mount();
    auth.refreshAccessToken.mockResolvedValueOnce(null);
    let result;
    await act(async () => {
      result = await ctx.refreshSession();
    });
    expect(result).toBeNull();
  });
});
