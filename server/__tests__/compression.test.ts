import http from 'http';
import type {AddressInfo, Socket} from 'net';
import express from 'express';
import request from 'supertest';
import {Server} from 'socket.io';
import {io as ioClient, Socket as ClientSocket} from 'socket.io-client';
import {httpCompression, SOCKET_PER_MESSAGE_DEFLATE} from '../compression';

// A history-sized payload shaped like real game events: repetitive JSON.
function bigHistory(n: number) {
  return Array.from({length: n}, (_, i) => ({
    id: `evt-${i}`,
    type: 'updateCell',
    timestamp: 1764600000000 + i,
    params: {cell: {r: i % 15, c: (i * 7) % 15}, value: 'A', color: 'hsl(210,40%,60%)', id: 'dfac-1'},
  }));
}

describe('httpCompression', () => {
  const app = express();
  app.use(httpCompression());
  app.get('/big', (_req, res) => {
    res.json(bigHistory(500));
  });
  app.get('/small', (_req, res) => {
    res.json({ok: true});
  });

  it('gzips large JSON when the client accepts it', async () => {
    const res = await request(app).get('/big').set('Accept-Encoding', 'gzip');
    expect(res.headers['content-encoding']).toBe('gzip');
    expect(res.body).toHaveLength(500);
  });

  it('leaves responses under the threshold alone', async () => {
    const res = await request(app).get('/small').set('Accept-Encoding', 'gzip');
    expect(res.headers['content-encoding']).toBeUndefined();
  });

  it('sends identity when the client does not accept compression', async () => {
    const res = await request(app).get('/big').set('Accept-Encoding', 'identity');
    expect(res.headers['content-encoding']).toBeUndefined();
    expect(res.body).toHaveLength(500);
  });
});

describe('SOCKET_PER_MESSAGE_DEFLATE', () => {
  // Starts a real Socket.IO server, has it send one large and one small
  // message over the WebSocket transport, and counts the bytes the server
  // actually wrote to its TCP sockets: the egress Render bills.
  async function bytesForPayloads(perMessageDeflate: typeof SOCKET_PER_MESSAGE_DEFLATE | false) {
    const httpServer = http.createServer();
    const tcpSockets: Socket[] = [];
    httpServer.on('connection', (tcp) => tcpSockets.push(tcp));
    const written = () => tcpSockets.reduce((sum, tcp) => sum + tcp.bytesWritten, 0);
    const io = new Server(httpServer, {perMessageDeflate});
    io.on('connection', (socket) => {
      socket.on('send', (ack: () => void) => {
        socket.emit('big', bigHistory(2000));
        socket.emit('small', {r: 1, c: 2, value: 'B'});
        ack();
      });
    });
    await new Promise<void>((resolve) => httpServer.listen(0, resolve));
    const {port} = httpServer.address() as AddressInfo;
    const client: ClientSocket = ioClient(`http://127.0.0.1:${port}`, {
      transports: ['websocket'],
      forceNew: true,
    });
    try {
      await new Promise<void>((resolve, reject) => {
        client.on('connect', () => resolve());
        client.on('connect_error', reject);
      });
      const before = written();
      const received = new Promise<[any[], any]>((resolve) => {
        let big: any[];
        client.on('big', (b: any[]) => {
          big = b;
        });
        client.on('small', (s: any) => resolve([big, s]));
      });
      await new Promise<void>((resolve) => client.emit('send', resolve));
      const [big, small] = await received;
      return {bytes: written() - before, big, small};
    } finally {
      client.close();
      io.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  }

  it('delivers messages intact and compresses large ones on the wire', async () => {
    const plain = await bytesForPayloads(false);
    const deflated = await bytesForPayloads(SOCKET_PER_MESSAGE_DEFLATE);

    expect(deflated.big).toEqual(bigHistory(2000));
    expect(deflated.small).toEqual({r: 1, c: 2, value: 'B'});
    // Repetitive event JSON should shrink well past half; assert a margin
    // rather than an exact ratio so zlib version changes don't break it.
    expect(deflated.bytes).toBeLessThan(plain.bytes / 3);
  });
});
