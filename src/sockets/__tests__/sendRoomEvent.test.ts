import {describe, expect, it, vi} from 'vitest';
import {sendRoomEvent} from '../sendRoomEvent';

// A socket whose acks come from a queue of canned replies, recording calls.
function fakeSocket(replies: Record<string, unknown[]>) {
  const calls: [string, unknown][] = [];
  const socket = {
    emit: vi.fn((name: string, payload: unknown, ack: (r?: unknown) => void) => {
      calls.push([name, payload]);
      ack(replies[name]?.shift());
    }),
  };
  return {socket: socket as any, calls};
}

const event = {type: 'SET_GAME', params: {gid: 'g1'}};

describe('sendRoomEvent', () => {
  it('sends once when the server accepts it', async () => {
    const {socket, calls} = fakeSocket({room_event: [undefined]});
    await sendRoomEvent(socket, 'r1', event);
    expect(calls).toEqual([['room_event', {rid: 'r1', event}]]);
  });

  it('rejoins and resends when the event arrived before the rejoin', async () => {
    const {socket, calls} = fakeSocket({room_event: [{error: 'not in room'}, undefined]});
    const ack = await sendRoomEvent(socket, 'r1', event);
    expect(calls.map(([name]) => name)).toEqual(['room_event', 'join_room', 'room_event']);
    expect(calls[1][1]).toBe('r1');
    expect(ack).toBeUndefined();
  });

  it('does not retry other rejections', async () => {
    const {socket, calls} = fakeSocket({room_event: [{error: 'invalid event'}]});
    const ack = await sendRoomEvent(socket, 'r1', event);
    expect(calls).toHaveLength(1);
    expect(ack).toEqual({error: 'invalid event'});
  });

  it('retries only once', async () => {
    const {socket, calls} = fakeSocket({room_event: [{error: 'not in room'}, {error: 'not in room'}]});
    const ack = await sendRoomEvent(socket, 'r1', event);
    expect(calls).toHaveLength(3);
    expect(ack).toEqual({error: 'not in room'});
  });
});
