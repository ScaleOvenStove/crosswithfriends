import _ from 'lodash';
import {makeGrid} from '../gameUtils';
import {pool} from './pool';
import {getPuzzle} from './puzzle';
import {getGameSnapshot, syncSnapshotChat} from './game_snapshot';
import {recordGamePlayer} from './game_players';

const INITIAL_CLOCK = {lastUpdated: 0, totalTime: 0, trueTotalTime: 0, paused: true};

/**
 * The parts of a game's initial state that come from its puzzle: the board
 * (makeGrid's numbered, empty grid), aligned clues and puzzle metadata.
 * Shared by game creation and by rebuilding a slim create event, so a
 * rebuilt game starts from exactly the board a stored one would have had.
 */
function puzzleGameBody(puzzle: any) {
  const {
    info = {},
    grid: solution = [['']],
    circles = [],
    shades = [],
    images = {},
    contest = false,
  } = puzzle;

  const gridObject = makeGrid(solution, images);
  const clues = gridObject.alignClues(puzzle.clues);
  const grid = gridObject.toArray();
  return {info, grid, solution, circles, shades, images, contest: !!contest, clues};
}

/**
 * Build a create event from the puzzles table. With a snapshot (a solved
 * game whose history was archived) the board, users, clock and chat come
 * from the snapshot and the game is solved; without one, the game starts
 * fresh, as addInitialGameEvent would have written it.
 */
async function buildCreateEventFromPuzzle(pid: string, snapshot: any | null): Promise<any | null> {
  const puzzle = await getPuzzle(pid);
  if (!puzzle) return null;

  const {info, grid, solution, circles, shades, images, contest, clues} = puzzleGameBody(puzzle);
  const solved = !!snapshot;
  const snap = (snapshot || {}) as any;

  return {
    user: '',
    timestamp: 0,
    type: 'create',
    params: {
      pid,
      version: 1.0,
      game: {
        info,
        grid: snap.grid || grid,
        solution,
        circles,
        shades,
        ...(Object.keys(images).length > 0 ? {images} : {}),
        ...(contest ? {contest} : {}),
        chat: snap.chat || {messages: []},
        cursor: {},
        clock: snap.clock || {...INITIAL_CLOCK},
        ...(solved ? {users: snap.users || {}} : {}),
        solved,
        ...(solved && contest ? {contestSolved: true} : {}),
        clues,
      },
    },
  };
}

function hasImageCells(game: any): boolean {
  const grid = game?.grid;
  if (!Array.isArray(grid)) return false;
  return grid.some((row: any) => Array.isArray(row) && row.some((cell: any) => cell?.isImage));
}

/**
 * New create events no longer embed puzzle images: an image puzzle's base64
 * PNGs run to ~800 KB, and copying them into every game's create event turned
 * one popular puzzle into gigabytes of game_events. The grid still marks image
 * cells (isImage), so restore the images from the puzzles table on read. Older
 * create events that still carry `images` are left as they are.
 */
async function attachPuzzleImages(createEvent: any): Promise<void> {
  const game = createEvent?.params?.game;
  // hasImages marks every create event written since images stopped being
  // embedded. isImage alone misses image backgrounds on cells that also hold a
  // letter (iPUZ imagebg), which makeGrid does not flag.
  if (!game || game.images || !(game.hasImages || hasImageCells(game))) return;
  const puzzle = await getPuzzle(createEvent.params.pid);
  if (puzzle?.images && Object.keys(puzzle.images).length > 0) game.images = puzzle.images;
}

/**
 * A slim create event keeps only pid, version and creator. New games are
 * written that way from the start (addInitialGameEvent), and the archive job
 * strips the puzzle body from solved games' older ones (SLIM_CREATE_EVENTS).
 * Rebuild the body from the puzzles table, starting from the snapshot's final
 * state when one is given and from a fresh board otherwise, keeping the stored
 * creator and timestamp. Returns null when the
 * puzzle is gone, like a missing create event.
 */
async function hydrateSlimCreateEvent(
  createEvent: any,
  snapshot: any | null,
  fallbackPid?: string
): Promise<any | null> {
  const pid = createEvent.params?.pid ?? snapshot?.pid ?? fallbackPid;
  if (!pid) return null;
  const rebuilt = await buildCreateEventFromPuzzle(pid, snapshot ? snapshot.snapshot : null);
  if (!rebuilt) return null;
  rebuilt.timestamp = createEvent.timestamp ?? rebuilt.timestamp;
  if (createEvent.params?.creator) rebuilt.params.creator = createEvent.params.creator;
  return rebuilt;
}

// Events that change the board.
const BOARD_EVENT_TYPES = new Set(['updateCell', 'reveal', 'check', 'reset', 'revealAllClues']);

/**
 * Whether the events after a solved game's create event still include its
 * original solve, as opposed to only what arrived after the archive job
 * deleted that history.
 *
 * What tells them apart is the state the first telling event starts from. A
 * solve history starts unsolved: it opens with a move, or, for a contest game
 * marked solved with no cell filled in, with markSolved. After the archive the
 * game is solved, and a solved board takes no moves: all it offers is "Reset
 * this game", which sends a reset with force set (the reducer ignores any
 * other reset on a solved board), and, for a contest game, unmarking it. So
 * leftovers that open with either of those, or hold only chat, names and
 * colors, are not a history.
 */
function keepsSolveHistory(laterEvents: any[]): boolean {
  for (const event of laterEvents) {
    const type = event?.type;
    if (type === 'unmarkSolved') return false;
    if (type === 'reset' && event.params?.force) return false;
    if (type === 'markSolved' || BOARD_EVENT_TYPES.has(type)) return true;
  }
  return false;
}

/**
 * Drop chat events whose message the snapshot already holds, for a game that
 * replays its events on top of that snapshot. syncSnapshotChat copies messages
 * sent after the solve into it, so replaying them would show each one twice.
 */
function withoutSnapshotChat(events: any[], snapshot: any): any[] {
  const key = (senderId: any, timestamp: any, text: any) => JSON.stringify([senderId, timestamp, text]);
  const messages = snapshot?.chat?.messages;
  if (!Array.isArray(messages)) return events;
  const held = new Set(messages.map((m: any) => key(m?.senderId, m?.timestamp, m?.text)));
  return events.filter(
    (e: any) => e?.type !== 'chat' || !held.has(key(e.params?.senderId, e.timestamp, e.params?.text))
  );
}

export async function getGameEvents(gid: string) {
  // Check for a snapshot FIRST — if a non-replay snapshot exists, we only need
  // the create event (1 row) instead of loading the entire event history.
  // This dramatically reduces I/O for solved games which may have thousands of events.
  const snapshot = await getGameSnapshot(gid);
  if (snapshot && !snapshot.replayRetained) {
    // Only fetch the create event — skip all updateCell/check/reveal/chat events
    const createRes = await pool.query(
      "SELECT event_payload FROM game_events WHERE gid=$1 AND event_type='create' ORDER BY ts ASC LIMIT 1",
      [gid]
    );
    if (createRes.rows.length > 0 && !createRes.rows[0].event_payload.params?.game) {
      const rebuilt = await hydrateSlimCreateEvent(createRes.rows[0].event_payload, snapshot);
      return rebuilt ? [rebuilt] : [];
    }
    if (createRes.rows.length > 0) {
      const createEvent = createRes.rows[0].event_payload;
      await attachPuzzleImages(createEvent);
      const game = createEvent.params.game;
      const snap = snapshot.snapshot as any;
      if (snap.grid) game.grid = snap.grid;
      if (snap.users) game.users = snap.users;
      if (snap.clock) game.clock = snap.clock;
      if (snap.chat) game.chat = snap.chat;
      game.solved = true;
      if (game.contest) game.contestSolved = true;
      return [createEvent];
    }

    // Create event was archived — reconstruct from puzzles table
    const syntheticEvent = await buildCreateEventFromPuzzle(snapshot.pid, snapshot.snapshot);
    if (syntheticEvent) return [syntheticEvent];
  }

  // No snapshot or replay retained — load all events
  const res = await pool.query('SELECT event_payload FROM game_events WHERE gid=$1 ORDER BY ts ASC', [gid]);
  const events = _.map(res.rows, 'event_payload');
  const createIdx = events.findIndex((e: any) => e?.type === 'create');
  if (createIdx !== -1) {
    const createEvent = events[createIdx];
    if (!createEvent.params?.game) {
      // A slim create event: the body has to come from the puzzle, or the
      // client has nothing to render. Unsolved games, and solved games whose
      // solve history is still here (replay retained), start from the fresh
      // board: the client replays the moves on top of it, and a solved board
      // would reject them. A solved game whose history was archived before
      // its replay was retained has nothing to replay, so its snapshot is the
      // only state there is, and whatever arrived since is replayed on top of
      // it (see keepsSolveHistory).
      const fromSnapshot = snapshot && !keepsSolveHistory(events.slice(createIdx + 1)) ? snapshot : null;
      const rebuilt = await hydrateSlimCreateEvent(createEvent, fromSnapshot, snapshot?.pid);
      if (!rebuilt) return [];
      events[createIdx] = rebuilt;
      if (fromSnapshot) {
        // Only chat is dropped, but any before the create event would shift it.
        const kept = withoutSnapshotChat(events, fromSnapshot.snapshot);
        return hydrateLaterCreateEvents(kept, kept.indexOf(rebuilt));
      }
    } else {
      await attachPuzzleImages(createEvent);
    }
    return hydrateLaterCreateEvents(events, createIdx);
  }
  return events;
}

/**
 * A game has one create event, but nothing in the schema enforces that, and a
 * gid that was created twice has two. addInitialGameEvent refuses the second
 * one now; rows written before it did remain, and the testing database has
 * hundreds, because its seed used to rewind the gid counter onto ids that
 * earlier runs had used.
 *
 * The client takes every create event it is sent as the board, so the last one
 * wins there, and a slim one sent as stored has no board at all: the reducer
 * throws on it and the page falls over to the error screen. So each later
 * create event gets its board too. It starts fresh, as it was stored before
 * create events went slim. One whose puzzle is gone is left out.
 */
async function hydrateLaterCreateEvents(events: any[], firstCreateIdx: number): Promise<any[]> {
  const unloadable = new Set<number>();
  for (let i = firstCreateIdx + 1; i < events.length; i += 1) {
    const event = events[i];
    if (event?.type !== 'create' || event.params?.game) continue;
    const rebuilt = await hydrateSlimCreateEvent(event, null);
    if (rebuilt) events[i] = rebuilt;
    else unloadable.add(i);
  }
  return unloadable.size > 0 ? events.filter((_event, i) => !unloadable.has(i)) : events;
}

/**
 * Events stamped at or after `sinceMs`, for a client resyncing an already
 * loaded game after a reconnect. Leaves out the create event: the client
 * already has its board, and re-sending the create event (with a puzzle's
 * images, up to ~800 KB) on every reconnect is what made full resyncs costly.
 * Served by the (gid, ts) index.
 */
export async function getGameEventsSince(gid: string, sinceMs: number) {
  const res = await pool.query(
    `SELECT event_payload FROM game_events
     WHERE gid = $1 AND ts >= $2 AND event_type <> 'create'
     ORDER BY ts ASC`,
    // Same ISO-string conversion addGameEvent uses to write ts, so both sides
    // of the comparison go through one timestamp-without-time-zone cast.
    [gid, new Date(sinceMs).toISOString()]
  );
  return _.map(res.rows, 'event_payload');
}

export async function getGameInfo(gid: string) {
  const res = await pool.query("SELECT event_payload FROM game_events WHERE gid=$1 AND event_type='create'", [
    gid,
  ]);
  const payload = res.rowCount === 1 ? res.rows[0].event_payload : undefined;
  const info = payload?.params?.game?.info;
  if (info) {
    return info;
  }

  // Slim create event (no stored body): the info lives on the puzzle.
  if (payload?.params?.pid) {
    const puzzle = await getPuzzle(payload.params.pid);
    if (puzzle) return puzzle.info || {};
  }

  // Create event was archived — fall back to puzzles table via snapshot pid
  const snapshot = await getGameSnapshot(gid);
  if (snapshot) {
    const puzzle = await getPuzzle(snapshot.pid);
    if (puzzle) return puzzle.info || {};
  }

  return {};
}

// The puzzle id a game was created for, taken from the create event's
// params.pid. Returns null when there's no create event (archived game).
// Used to verify a claimed gid actually belongs to the puzzle a solve is
// being recorded against.
export async function getGamePid(gid: string): Promise<string | null> {
  const res = await pool.query<{pid: string | null}>(
    `SELECT event_payload->'params'->>'pid' AS pid
     FROM game_events
     WHERE gid = $1 AND event_type = 'create'
     ORDER BY ts ASC
     LIMIT 1`,
    [gid]
  );
  return res.rows[0]?.pid ?? null;
}

export interface GameEvent {
  user?: string; // always null actually
  timestamp: number;
  type: string; // todo string literal union type
  params: any; // todo extend GameEvent w/ specific types of game events
}

export interface InitialGameEvent extends GameEvent {
  type: 'create';
  params: {
    pid: string;
    version: string;
    game: any;
  };
}

/**
 * Returns true if the gid is a real, bootstrapped game (has a create event
 * or a snapshot). Used to gate non-create event persistence so legacy/orphan
 * gids don't accumulate stray events (#478).
 */
export async function gameExists(gid: string): Promise<boolean> {
  const {rowCount} = await pool.query(
    "SELECT 1 FROM game_events WHERE gid=$1 AND event_type='create' LIMIT 1",
    [gid]
  );
  if (rowCount && rowCount > 0) return true;
  const snapshot = await getGameSnapshot(gid);
  return snapshot !== null;
}

export async function addGameEvent(gid: string, event: GameEvent) {
  // event.user is historically always null; fall back to params.id (the player's dfac_id)
  const uid = event.user || event.params?.id || null;
  const ts = new Date(event.timestamp).toISOString();
  await pool.query(
    `
      INSERT INTO game_events (gid, uid, ts, event_type, event_payload)
      VALUES ($1, $2, $3, $4, $5)`,
    [gid, uid, ts, event.type, event]
  );
  // Before the caller broadcasts and acks, so a reload right after sees it.
  if (event.type === 'chat') await syncSnapshotChat(gid);
  // Keep the player's game_players row current. Best-effort and throttled:
  // at most one write per player per game every few minutes. Not awaited:
  // the caller broadcasts and acknowledges the move after this returns, and
  // the client resends a move whose ack takes over 10s. An upkeep write
  // waiting on a row lock (the backfill holds some) must not cost a
  // duplicate move. recordGamePlayer catches and reports its own errors.
  if (uid) void recordGamePlayer(gid, uid, ts);
}

export type GameCreator = {userId?: string | null; dfacId?: string | null};

export async function addInitialGameEvent(gid: string, pid: string, creator?: GameCreator) {
  // Two checks in one round trip, before anything is written.
  //
  // An unknown pid fails fast: a slim create event for a missing puzzle would
  // make a game no one can load.
  //
  // So does a gid that already has a game (a create event, or the snapshot of
  // a solved game whose events were archived). A second create event would
  // put two games under one gid: the server takes the first as the game (its
  // owner, its pid), while the client replays every event of both onto the
  // board of the last. It would also let anyone who knows a gid replace that
  // game's board by posting a new create for it.
  const {rows} = await pool.query(
    `SELECT EXISTS (SELECT 1 FROM puzzles WHERE pid = $2) AS puzzle_exists,
            (EXISTS (SELECT 1 FROM game_events WHERE gid = $1 AND event_type = 'create')
             OR EXISTS (SELECT 1 FROM game_snapshots WHERE gid = $1)) AS game_exists`,
    [gid, pid]
  );
  if (!rows[0]?.puzzle_exists) throw new Error(`Puzzle not found: ${pid}`);
  if (rows[0].game_exists) throw new Error(`Game already exists: ${gid}`);

  // Persist creator identity so we can check ownership later for kick/lock.
  // Only set keys that are actually present so the payload stays compact.
  const creatorPayload: {userId?: string; dfacId?: string} = {};
  if (creator?.userId) creatorPayload.userId = creator.userId;
  if (creator?.dfacId) creatorPayload.dfacId = creator.dfacId;

  // The create event no longer copies the puzzle (grid, solution, clues,
  // info: 10-17 KB per game, about 4 GB of game_events). Puzzle content is
  // never edited in place, so getGameEvents rebuilds the identical initial
  // board from the puzzles table on read (hydrateSlimCreateEvent).
  const initialEvent = {
    user: '',
    timestamp: Date.now(),
    type: 'create',
    params: {
      pid,
      version: 1.0,
      ...(Object.keys(creatorPayload).length > 0 ? {creator: creatorPayload} : {}),
    },
  };
  await addGameEvent(gid, initialEvent);
  return gid;
}
