import {io, Socket} from 'socket.io-client';
import {SOCKET_HOST} from '../api/constants';
import getLocalId, {getLocalSecret} from '../localAuth';

let websocketPromise: Promise<Socket> | undefined;
let currentAuthToken: string | null = null;
// The account the server accepted the live connection as, from its
// 'identity' event: null for a guest, undefined until the server has said
// (just connected, or a server too old to send it). While unknown, any token
// change reconnects, which is always safe.
let handshakeUserId: string | null | undefined;

// The first connection waits for AuthProvider's session restore, so a
// signed-in user's socket opens with their token instead of opening as a
// guest and bouncing a moment later when the token arrives. Capped, so a slow
// or hanging refresh call never holds a guest's game hostage.
export const AUTH_READY_TIMEOUT_MS = 3000;
let resolveAuthReady: () => void = () => {};
const authReady = new Promise<void>((resolve) => {
  resolveAuthReady = resolve;
});

export function markSocketAuthReady() {
  resolveAuthReady();
}

/** The account a token belongs to, or null for a guest or an unreadable token. */
export function tokenUserId(token: string | null): string | null {
  if (!token) return null;
  try {
    const payload = token.split('.')[1];
    const userId = JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/')))?.userId;
    return typeof userId === 'string' ? userId : null;
  } catch {
    return null;
  }
}

// Resolved before the first connection (getLocalSecret is async: it may wait
// on a cross-tab lock), so buildAuth stays synchronous for token refreshes.
let localSecret: string | null = null;

function buildAuth(): Record<string, string> {
  const auth: Record<string, string> = {};
  if (currentAuthToken) auth.token = currentAuthToken;
  const dfacId = getLocalId();
  if (dfacId) auth.dfacId = dfacId;
  if (dfacId && localSecret) auth.dfacSecret = localSecret;
  return auth;
}

export function setSocketAuthToken(token: string | null) {
  if (currentAuthToken === token) return;
  currentAuthToken = token;
  if (!websocketPromise) return;
  websocketPromise
    .then((socket) => {
      // handshake.auth is read only when a connection opens, so always store
      // the new token for the next (re)connect.
      socket.auth = buildAuth();
      // The server reads the identity once, at the handshake, and keeps it for
      // the connection's life (socket.data.authUser: the owner bypass in
      // join_game, verifiedUserId on game events). A refreshed token for the
      // same account changes nothing there, so only bounce when the account
      // changes: sign-in, sign-out, a different user. Bouncing on every
      // refresh (~14 min) and on the token's arrival after page load cost a
      // full resync of the game each time. The same Socket instance is reused
      // so GameModel's listeners stay attached and its reconnect handler
      // re-issues join_game.
      if (handshakeUserId !== undefined && tokenUserId(currentAuthToken) === handshakeUserId) return;
      handshakeUserId = undefined;
      if (socket.connected) socket.disconnect();
      socket.connect();
    })
    .catch(() => {});
}

// Drop the cached socket promise. Used after we deliberately disconnect
// the underlying socket (forceDisconnect on kick) so the next caller gets
// a fresh connection instead of a dead one. Without this, subsequent game
// sessions in the same SPA tab would reuse the disconnected socket and
// never rejoin/sync until a full page reload.
export function resetSocket() {
  websocketPromise = undefined;
  handshakeUserId = undefined;
  (window as any).socket = undefined;
  (window as any).connectionStatus = undefined;
}

export const getSocket = () => {
  if (!websocketPromise) {
    websocketPromise = (async () => {
      await Promise.race([authReady, new Promise((resolve) => setTimeout(resolve, AUTH_READY_TIMEOUT_MS))]);
      localSecret = await getLocalSecret().catch(() => null);
      // Start with long-polling (works on every network we care about,
      // including ones that strip WebSocket Upgrade headers — corporate
      // proxies, some mobile carriers, captive portals) and let Engine.IO
      // upgrade to WebSocket once connected. This is the canonical
      // Engine.IO transport order and the recommended approach when you
      // care about connection reliability — it guarantees a connection
      // for any user whose network can handle plain HTTP requests.
      //
      // Trade-off: ~1 extra polling round-trip on initial connect for
      // users on healthy WS networks (most of them). The upgrade itself
      // happens transparently and subsequent traffic is full-duplex over
      // WS as before. Worth it to make multiplayer reachable for the
      // tail of users behind WS-hostile intermediaries.
      const socketOptions: Record<string, any> = {transports: ['polling', 'websocket']};
      // dfacId always travels — it's the guest identity. The server uses
      // both this and the JWT-derived userId for ban/lock checks.
      const auth = buildAuth();
      if (Object.keys(auth).length > 0) socketOptions.auth = auth;
      const socket = io(SOCKET_HOST, socketOptions);
      // Track the identity the server accepted on every handshake, reconnects
      // included. A tab resumed after its token expired reconnects as a guest,
      // so the same-account refresh that follows must still reconnect; and the
      // client's clock can't decide expiry, since the server judges it.
      socket.on('connect', () => {
        handshakeUserId = undefined;
      });
      socket.on('identity', (data: {userId?: unknown} | undefined) => {
        handshakeUserId = typeof data?.userId === 'string' ? data.userId : null;
      });

      (window as any).socket = socket;

      // In socket.io v4, ping/pong is handled by Engine.IO — measure round-trip latency.
      // The Manager replaces its engine on each reconnect, so we must rebind listeners
      // every time a new engine is created.
      let pingStart = 0;
      const bindEngineListeners = () => {
        socket.io.engine.on('ping', () => {
          pingStart = Date.now();
        });
        socket.io.engine.on('pong', () => {
          (window as any).connectionStatus = {
            connected: true,
            latency: pingStart ? Date.now() - pingStart : 0,
            timestamp: Date.now(),
          };
        });
      };
      bindEngineListeners();
      socket.io.on('open', bindEngineListeners);
      socket.on('disconnect', () => {
        (window as any).connectionStatus = undefined;
        // No live connection, so no confirmed identity. The automatic
        // reconnect may already be handshaking with the token it had when the
        // connection dropped; a token that arrives meanwhile must restart that
        // handshake rather than be judged against the dead connection's
        // identity, or an expired token could connect as a guest while a
        // fresh one for the same account sits unused.
        handshakeUserId = undefined;
      });

      console.log('Connecting to', SOCKET_HOST);
      await new Promise<void>((resolve) => {
        socket.once('connect', resolve);
      });
      return socket;
    })();
  }
  return websocketPromise;
};
