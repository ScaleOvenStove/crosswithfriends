import {io} from 'socket.io-client';

vi.mock('socket.io-client', () => ({io: vi.fn()}));
vi.mock('../../api/constants', () => ({SOCKET_HOST: 'http://socket.test'}));
vi.mock('../../localAuth', () => ({default: () => 'dfac-1', getLocalSecret: async () => 'f'.repeat(64)}));

type Handler = (data?: unknown) => void;
type FakeSocket = {
  auth: Record<string, string>;
  connected: boolean;
  connect: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
  once: (event: string, cb: () => void) => void;
  on: (event: string, cb: Handler) => void;
  emit: (event: string, data?: unknown) => void;
  io: {on: () => void; engine: {on: () => void}};
};

function jwt(userId: string, n = 0) {
  const b64 = (o: object) => btoa(JSON.stringify(o)).replace(/=+$/, '');
  return `${b64({alg: 'HS256'})}.${b64({userId, n})}.sig`;
}

// What the fake server does on a handshake. 'token' accepts the token's
// account, as verifyAccessToken does for a valid one; null accepts a guest
// (an expired or rejected token); 'silent' is a server that predates the
// identity event.
let serverAccepts: 'token' | null | 'silent' = 'token';

function makeSocket(): FakeSocket {
  const handlers: Record<string, Handler[]> = {};
  const sock: FakeSocket = {
    auth: {},
    connected: true,
    connect: vi.fn(() => handshake()),
    disconnect: vi.fn(),
    once: (event, cb) => {
      if (event === 'connect') handshake();
      cb();
    },
    on: (event, cb) => {
      (handlers[event] ||= []).push(cb);
    },
    emit: (event, data) => (handlers[event] || []).forEach((cb) => cb(data)),
    io: {on: () => {}, engine: {on: () => {}}},
  };
  function handshake() {
    sock.emit('connect');
    if (serverAccepts === 'silent') return;
    const token = sock.auth.token;
    const userId = serverAccepts === 'token' && token ? JSON.parse(atob(token.split('.')[1])).userId : null;
    sock.emit('identity', {userId});
  }
  return sock;
}

// getSocket.ts keeps module state (the cached socket, the auth gate), so each
// test loads a fresh copy.
async function load() {
  vi.resetModules();
  return import('../getSocket');
}

let socket: FakeSocket;
beforeEach(() => {
  vi.useFakeTimers();
  serverAccepts = 'token';
  socket = makeSocket();
  vi.mocked(io)
    .mockReset()
    .mockImplementation(((_host: string, opts: any) => {
      socket.auth = opts?.auth ?? {};
      return socket;
    }) as any);
});
afterEach(() => vi.useRealTimers());

async function connectedAs(mod: Awaited<ReturnType<typeof load>>, token: string | null) {
  mod.setSocketAuthToken(token);
  mod.markSocketAuthReady();
  await mod.getSocket();
}

describe('getSocket auth', () => {
  it('waits for the session restore so a signed-in user connects with their token', async () => {
    const mod = await load();
    const pending = mod.getSocket();
    await Promise.resolve();
    expect(io).not.toHaveBeenCalled();

    mod.setSocketAuthToken(jwt('u1'));
    mod.markSocketAuthReady();
    await pending;
    await vi.runAllTimersAsync();

    expect(io).toHaveBeenCalledTimes(1);
    expect(socket.auth).toEqual({token: jwt('u1'), dfacId: 'dfac-1', dfacSecret: 'f'.repeat(64)});
    expect(socket.disconnect).not.toHaveBeenCalled();
  });

  it('connects as a guest once the wait times out', async () => {
    const mod = await load();
    const pending = mod.getSocket();
    await vi.advanceTimersByTimeAsync(mod.AUTH_READY_TIMEOUT_MS);
    await pending;
    expect(socket.auth).toEqual({dfacId: 'dfac-1', dfacSecret: 'f'.repeat(64)});
  });

  it('restarts an in-flight reconnect when a refreshed token arrives before its handshake finishes', async () => {
    const mod = await load();
    await connectedAs(mod, jwt('u1', 1));

    // The connection drops; socket.io starts reconnecting with the token it
    // has, which the server will now reject as expired.
    socket.emit('disconnect');
    serverAccepts = null;
    // The refresh for the same account lands before that handshake completes.
    mod.setSocketAuthToken(jwt('u1', 2));
    serverAccepts = 'token';
    await vi.runAllTimersAsync();

    // The pending handshake is restarted with the fresh token instead of
    // being left to connect as a guest.
    expect(socket.connect).toHaveBeenCalledTimes(1);
    expect(socket.auth.token).toBe(jwt('u1', 2));
  });

  it('keeps the connection on a token refresh for the same user, but uses the new token next time', async () => {
    const mod = await load();
    await connectedAs(mod, jwt('u1', 1));

    mod.setSocketAuthToken(jwt('u1', 2));
    await vi.runAllTimersAsync();

    expect(socket.disconnect).not.toHaveBeenCalled();
    expect(socket.connect).not.toHaveBeenCalled();
    expect(socket.auth.token).toBe(jwt('u1', 2));
  });

  it.each([
    ['sign-in', null, jwt('u1')],
    ['sign-out', jwt('u1'), null],
    ['a different user', jwt('u1'), jwt('u2')],
  ])('reconnects on %s so the server sees the new identity', async (_label, before, after) => {
    const mod = await load();
    await connectedAs(mod, before);

    mod.setSocketAuthToken(after);
    await vi.runAllTimersAsync();

    expect(socket.disconnect).toHaveBeenCalledTimes(1);
    expect(socket.connect).toHaveBeenCalledTimes(1);
    expect(socket.auth.token).toBe(after ?? undefined);
  });

  // A suspended tab can resume after its token expired: the socket reconnects
  // on its own, the server accepts it as a guest, and the refresh that follows
  // is for the same account. It must still reconnect.
  it('reauthenticates when a refresh follows a reconnect the server accepted as a guest', async () => {
    const mod = await load();
    await connectedAs(mod, jwt('u1', 1));

    serverAccepts = null;
    (socket as any).emit('connect');
    socket.emit('identity', {userId: null});
    serverAccepts = 'token';

    mod.setSocketAuthToken(jwt('u1', 2));
    await vi.runAllTimersAsync();

    expect(socket.disconnect).toHaveBeenCalledTimes(1);
    expect(socket.connect).toHaveBeenCalledTimes(1);
  });

  // The client never judges a token's expiry itself: a clock running ahead
  // would call a live token expired and skip the sign-out reconnect, leaving
  // the socket authenticated as the signed-out account.
  it('reconnects on sign-out whenever the server accepted the account, whatever the client clock says', async () => {
    const mod = await load();
    await connectedAs(mod, jwt('u1'));
    vi.setSystemTime(Date.now() + 20 * 60_000);

    mod.setSocketAuthToken(null);
    await vi.runAllTimersAsync();

    expect(socket.disconnect).toHaveBeenCalledTimes(1);
  });

  it('reconnects on every token change while the server has not confirmed an identity', async () => {
    serverAccepts = 'silent';
    const mod = await load();
    await connectedAs(mod, jwt('u1', 1));

    mod.setSocketAuthToken(jwt('u1', 2));
    await vi.runAllTimersAsync();

    expect(socket.disconnect).toHaveBeenCalledTimes(1);
  });
});

describe('tokenUserId', () => {
  it('reads userId from a token payload, and null for anything else', async () => {
    const {tokenUserId} = await load();
    expect(tokenUserId(jwt('u1'))).toBe('u1');
    expect(tokenUserId(null)).toBeNull();
    expect(tokenUserId('not-a-jwt')).toBeNull();
  });
});
