import {io} from 'socket.io-client';

vi.mock('socket.io-client', () => ({io: vi.fn()}));
vi.mock('../../api/constants', () => ({SOCKET_HOST: 'http://socket.test'}));
vi.mock('../../localAuth', () => ({default: () => 'dfac-1'}));

type FakeSocket = {
  auth: Record<string, string>;
  connected: boolean;
  connect: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
  once: (event: string, cb: () => void) => void;
  on: (event: string, cb: () => void) => void;
  emit: (event: string) => void;
  io: {on: () => void; engine: {on: () => void}};
};

function makeSocket(): FakeSocket {
  const handlers: Record<string, (() => void)[]> = {};
  const sock: FakeSocket = {
    auth: {},
    connected: true,
    connect: vi.fn(),
    disconnect: vi.fn(),
    // The initial 'connect' fires for both the on() listener and once().
    once: (event, cb) => {
      sock.emit(event);
      cb();
    },
    on: (event, cb) => {
      (handlers[event] ||= []).push(cb);
    },
    emit: (event) => (handlers[event] || []).forEach((cb) => cb()),
    io: {on: () => {}, engine: {on: () => {}}},
  };
  return sock;
}

function jwt(userId: string, n = 0, exp?: number) {
  const b64 = (o: object) => btoa(JSON.stringify(o)).replace(/=+$/, '');
  return `${b64({alg: 'HS256'})}.${b64({userId, n, exp})}.sig`;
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
  socket = makeSocket();
  vi.mocked(io)
    .mockReset()
    .mockImplementation(((_host: string, opts: any) => {
      socket.auth = opts?.auth ?? {};
      return socket;
    }) as any);
});
afterEach(() => vi.useRealTimers());

describe('getSocket auth', () => {
  it('waits for the session restore so a signed-in user connects with their token', async () => {
    const mod = await load();
    const pending = mod.getSocket();
    await Promise.resolve();
    expect(io).not.toHaveBeenCalled();

    mod.setSocketAuthToken(jwt('u1'));
    mod.markSocketAuthReady();
    await pending;

    expect(io).toHaveBeenCalledTimes(1);
    expect(socket.auth).toEqual({token: jwt('u1'), dfacId: 'dfac-1'});
    expect(socket.disconnect).not.toHaveBeenCalled();
  });

  it('connects as a guest once the wait times out', async () => {
    const mod = await load();
    const pending = mod.getSocket();
    await vi.advanceTimersByTimeAsync(mod.AUTH_READY_TIMEOUT_MS);
    await pending;
    expect(socket.auth).toEqual({dfacId: 'dfac-1'});
  });

  it('keeps the connection on a token refresh for the same user, but uses the new token next time', async () => {
    const mod = await load();
    mod.setSocketAuthToken(jwt('u1', 1));
    mod.markSocketAuthReady();
    await mod.getSocket();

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
    mod.setSocketAuthToken(before);
    mod.markSocketAuthReady();
    await mod.getSocket();

    mod.setSocketAuthToken(after);
    await vi.runAllTimersAsync();

    expect(socket.disconnect).toHaveBeenCalledTimes(1);
    expect(socket.connect).toHaveBeenCalledTimes(1);
    expect(socket.auth.token).toBe(after ?? undefined);
  });
});

// A suspended tab can resume after its token expired: the socket reconnects
// on its own with that token, the server rejects it and accepts a guest, and
// the refresh that follows is for the same account. It must still bounce.
it('reauthenticates when a refresh follows a reconnect that presented an expired token', async () => {
  const mod = await load();
  const expired = jwt('u1', 1, Math.floor(Date.now() / 1000) + 60);
  mod.setSocketAuthToken(expired);
  mod.markSocketAuthReady();
  await mod.getSocket();
  expect(socket.disconnect).not.toHaveBeenCalled();

  vi.setSystemTime(Date.now() + 120_000); // the token has expired
  socket.emit('connect'); // natural reconnect with it

  mod.setSocketAuthToken(jwt('u1', 2, Math.floor(Date.now() / 1000) + 900));
  await vi.runAllTimersAsync();

  expect(socket.disconnect).toHaveBeenCalledTimes(1);
  expect(socket.connect).toHaveBeenCalledTimes(1);
});

describe('tokenUserId', () => {
  it('reads userId from a token payload, and null for anything else', async () => {
    const {tokenUserId} = await load();
    expect(tokenUserId(jwt('u1'))).toBe('u1');
    expect(tokenUserId(null)).toBeNull();
    expect(tokenUserId('not-a-jwt')).toBeNull();
  });
});
