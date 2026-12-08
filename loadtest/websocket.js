// Load test: Socket.IO / WebSocket connections.
//
// Simulates concurrent players joining games, sending events, and
// disconnecting — the pattern that causes the most real-world load.
//
// k6 doesn't have native Socket.IO support, so we use the raw WebSocket
// API with the Socket.IO protocol (EIO=4, transport=websocket).
//
// Environment variables:
//   BASE_URL     – target server (default: http://localhost:3021)
//   WS_BASE_URL  – where Socket.IO lives, if not at BASE_URL. Deployed
//                  frontends proxy only /api/* to the backend and answer
//                  /socket.io/ with index.html, so against one of those this
//                  must name the backend host (the frontend's VITE_API_URL).
//   TEST_GIDS    – comma-separated game IDs to join (default: seeded lt-game-*)

import ws from 'k6/ws';
import {check, sleep} from 'k6';
import {Rate, Counter, Trend} from 'k6/metrics';
import {BASE_URL, getStages} from './config.js';

const WS_URL = (__ENV.WS_BASE_URL || BASE_URL).replace(/^http/, 'ws');

const connectionDuration = new Trend('ws_connection_duration', true);
const joinDuration = new Trend('ws_join_duration', true);
const messagesSent = new Counter('ws_messages_sent');
const messagesReceived = new Counter('ws_messages_received');
const connectionErrors = new Rate('ws_connection_errors');
const joined = new Rate('ws_joined');
const synced = new Rate('ws_synced');

export const options = {
  stages: getStages(),
  thresholds: {
    ws_connection_errors: ['rate<0.05'], // less than 5% connection failures
    ws_connecting: ['p(95)<2000'], // handshake within 2s
    // A session that never upgrades raises no 'error' event, so the two above
    // pass while nothing connects at all. These fail the run instead.
    checks: ['rate>0.95'],
    ws_joined: ['rate>0.95'],
    ws_synced: ['rate>0.95'],
  },
};

// Engine.IO packet types: 0=open, 2=ping, 3=pong, 4=message.
// Socket.IO packet types (inside an Engine.IO message): 0=connect, 2=event,
// 3=ack, 4=connect_error. An event carrying an ack id is "42<id>[...]" and the
// server answers it with "43<id>[...]".
const JOIN_ACK = 1;
const SYNC_ACK = 2;

function encodeSocketIOEvent(event, data, ackId) {
  return `42${ackId ?? ''}${JSON.stringify([event, data])}`;
}

function parseAck(msg, ackId) {
  const prefix = `43${ackId}`;
  if (!msg.startsWith(prefix) || msg[prefix.length] !== '[') return undefined;
  try {
    return JSON.parse(msg.slice(prefix.length))[0];
  } catch {
    return null;
  }
}

// How long each simulated player stays in the game.
const SESSION_MS = 3000;

export default function () {
  // Default gids from seed.sql (lt-game-1 through lt-game-2000)
  const gids = __ENV.TEST_GIDS
    ? __ENV.TEST_GIDS.split(',')
    : ['lt-game-1', 'lt-game-10', 'lt-game-50', 'lt-game-100'];
  const gid = gids[Math.floor(Math.random() * gids.length)];
  const socketUrl = `${WS_URL}/socket.io/?EIO=4&transport=websocket`;

  const startTime = Date.now();
  let didJoin = false;
  let didSync = false;

  // k6 runs these handlers only once this function returns, so nothing here
  // may block: sleep() would stall the event loop, and a close() at the end of
  // the function would end the session before any handler ran. Everything
  // after the upgrade is scheduled with socket.setTimeout instead.
  const res = ws.connect(socketUrl, {}, function (socket) {
    let joinSentAt = 0;

    const send = (msg) => {
      socket.send(msg);
      messagesSent.add(1);
    };

    socket.on('open', function () {
      connectionDuration.add(Date.now() - startTime);
    });

    socket.on('message', function (msg) {
      messagesReceived.add(1);

      // Engine.IO open packet — start the Socket.IO handshake on namespace /
      if (msg.startsWith('0{')) {
        send('40');
        return;
      }

      // Socket.IO connect ack — join a game, asking for an ack
      if (msg === '40' || msg.startsWith('40{')) {
        joinSentAt = Date.now();
        send(encodeSocketIOEvent('join_game', gid, JOIN_ACK));
        return;
      }

      // Socket.IO connect_error (e.g. auth middleware refused us)
      if (msg.startsWith('44')) {
        console.error(`Socket.IO connect_error: ${msg}`);
        socket.close();
        return;
      }

      const joinAck = parseAck(msg, JOIN_ACK);
      if (joinAck !== undefined) {
        if (!joinAck || joinAck.error) {
          console.error(`join_game failed for ${gid}: ${msg}`);
          return;
        }
        didJoin = true;
        joinDuration.add(Date.now() - joinSentAt);

        // Simulate user activity once in the room.
        socket.setTimeout(function () {
          // Cursor update (ephemeral event — broadcast only, not persisted)
          send(
            encodeSocketIOEvent('game_event', {
              gid,
              event: {
                type: 'updateCursor',
                params: {
                  cell: {r: 0, c: 0},
                  id: `k6-user-${__VU}`,
                  timestamp: Date.now(),
                },
              },
            })
          );
        }, 500);

        socket.setTimeout(function () {
          // Request sync (triggers DB read of all game events)
          send(encodeSocketIOEvent('sync_all_game_events', gid, SYNC_ACK));
        }, 800);
        return;
      }

      const syncAck = parseAck(msg, SYNC_ACK);
      if (syncAck !== undefined) {
        // Every seeded game's history starts with a create event. The server
        // answers a failed history read with [] rather than an error, so an
        // array alone proves nothing: a query timeout or a missing seed would
        // still count as synced.
        didSync = Array.isArray(syncAck) && syncAck.some((event) => event && event.type === 'create');
        if (!didSync) console.error(`sync_all_game_events failed for ${gid}: ${msg.slice(0, 200)}`);
        return;
      }

      // Engine.IO ping — respond with pong
      if (msg === '2') {
        socket.send('3');
      }
    });

    socket.on('error', function (e) {
      connectionErrors.add(1);
      console.error(`WebSocket error: ${e.error ? e.error() : e}`);
    });

    // Hold the connection open to simulate a real user session, then leave.
    socket.setTimeout(function () {
      if (didJoin) send(encodeSocketIOEvent('leave_game', gid));
      socket.close();
    }, SESSION_MS);
  });

  const upgraded = !!res && res.status === 101;
  check(res, {
    'ws: connected successfully': () => upgraded,
  });
  // Only judge sessions that upgraded: a failed upgrade is already counted
  // by the check above.
  if (upgraded) {
    joined.add(didJoin);
    synced.add(didSync);
  }

  sleep(1);
}
