import type {Socket} from 'socket.io-client';
import {emitAsync} from './emitAsync';

/**
 * Send a room event, rejoining the room once if the server says this socket
 * isn't in it. The server only accepts room events from members, and forgets
 * membership when a connection drops. The room page rejoins on 'connect', but
 * Socket.IO flushes messages buffered while offline before it fires
 * 'connect', so an event sent during the outage reaches the server first and
 * is refused. Rejoining and resending here keeps it from being lost.
 */
export async function sendRoomEvent(socket: Socket, rid: string, event: unknown): Promise<unknown> {
  const ack = (await emitAsync(socket, 'room_event', {rid, event})) as {error?: string} | undefined;
  if (ack?.error !== 'not in room') return ack;
  await emitAsync(socket, 'join_room', rid);
  return emitAsync(socket, 'room_event', {rid, event});
}
