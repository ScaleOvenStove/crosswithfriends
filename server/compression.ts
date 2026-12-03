import compression from 'compression';
import type {ServerOptions} from 'socket.io';

// Render bills egress past the plan's included bandwidth, and the backend
// sent ~340 GB in November. Nothing it sends was compressed: Express had no
// compression middleware, and Socket.IO leaves WebSocket compression off by
// default. Game history and puzzle JSON are highly repetitive, so both
// compress several-fold.

// Responses under 1 KB aren't worth the CPU or the extra header bytes.
const THRESHOLD_BYTES = 1024;

/** gzip/brotli for HTTP responses, chosen from the request's Accept-Encoding. */
export function httpCompression() {
  return compression({threshold: THRESHOLD_BYTES});
}

/**
 * permessage-deflate for Socket.IO's WebSocket transport. Only messages over
 * THRESHOLD_BYTES are compressed: the full and incremental history syncs and
 * create events, not the stream of small cell edits and cursor moves.
 *
 * The backend holds hundreds of sockets open at once, so per-connection zlib
 * memory matters more than ratio. No context takeover means no compression
 * window is kept between messages; each large message is compressed on its
 * own, which costs some ratio on small repeats but keeps idle sockets from
 * pinning zlib state. memLevel 7 halves the deflate state from the default.
 * (The long-polling transport already gzips via Socket.IO's httpCompression.)
 */
export const SOCKET_PER_MESSAGE_DEFLATE: ServerOptions['perMessageDeflate'] = {
  threshold: THRESHOLD_BYTES,
  serverNoContextTakeover: true,
  clientNoContextTakeover: true,
  zlibDeflateOptions: {memLevel: 7, level: 6},
};
