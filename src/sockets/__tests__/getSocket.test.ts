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
  on: () => void;
  io: {on: () => void; engine: {on: () => void}};
};

function makeSocket(): FakeSocket {
  return {
    auth: {},
    connected: true,
    connect: vi.fn(),
    disconnect: vi.fn(),
    once: (_event, cb) => cb(),
    on: () => {},
    io: {on: () => {}, engine: {on: () => {}}},
  };
}

function jwt(userId: string, n = 0) {
  const b64 = (o: object) => btoa(JSON.stringify(o)).replace(/=+$/, '');
  return `${b64({alg: 'HS256'})}.${b64({userId, n})}.sig`;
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

describe('tokenUserId', () => {
  it('reads userId from a token payload, and null for anything else', async () => {
    const {tokenUserId} = await load();
    expect(tokenUserId(jwt('u1'))).toBe('u1');
    expect(tokenUserId(null)).toBeNull();
    expect(tokenUserId('not-a-jwt')).toBeNull();
  });
});
