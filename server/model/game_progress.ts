import {makeGrid} from '../gameUtils';
import {pool} from './pool';

interface CellState {
  black?: boolean;
  isImage?: boolean;
  value?: string;
}

/**
 * Compute percent complete for a batch of games by replaying their events.
 * Returns a map of gid → percentComplete (0–100).
 */
export async function computeGamesProgress(gids: string[]): Promise<Map<string, number>> {
  if (gids.length === 0) return new Map();

  // Fetch all events for these games in one query, ordered by timestamp
  const result = await pool.query(
    `SELECT gid, event_type, event_payload
     FROM game_events
     WHERE gid = ANY($1)
     ORDER BY gid, ts ASC`,
    [gids]
  );

  // Group events by gid
  const eventsByGid = new Map<string, any[]>();
  for (const row of result.rows) {
    const list = eventsByGid.get(row.gid) || [];
    list.push(row);
    eventsByGid.set(row.gid, list);
  }

  const boards = await loadSlimCreateBoards(result.rows);

  const progressMap = new Map<string, number>();

  for (const gid of gids) {
    const events = eventsByGid.get(gid) || [];
    const percent = computeSingleGameProgress(events, boards);
    progressMap.set(gid, percent);
  }

  return progressMap;
}

type Board = {grid: CellState[][]; solution: string[][]};

/**
 * Slim create events carry no board, only the pid (see addInitialGameEvent).
 * Build the initial board for each such pid in one puzzles query, the same
 * way game creation does, so progress counts the same cells either way.
 */
async function loadSlimCreateBoards(rows: any[]): Promise<Map<string, Board>> {
  const pids = new Set<string>();
  for (const row of rows) {
    const payload = row.event_payload;
    if ((row.event_type || payload?.type) !== 'create' || payload?.params?.game) continue;
    if (payload?.params?.pid) pids.add(payload.params.pid);
  }
  const boards = new Map<string, Board>();
  if (pids.size === 0) return boards;
  const {rows: puzzles} = await pool.query(
    `SELECT pid, content->'grid' AS solution, content->'images' AS images
     FROM puzzles WHERE pid = ANY($1)`,
    [[...pids]]
  );
  for (const p of puzzles) {
    const solution = p.solution || [['']];
    boards.set(p.pid, {grid: makeGrid(solution, p.images || {}).toArray(), solution});
  }
  return boards;
}

// Event coordinates come straight from stored client payloads. Without this
// check, {r: '__proto__', c: 'map'} resolves grid[r] to Array.prototype and the
// write below replaces Array.prototype.map for the whole server process.
function cellAt(grid: CellState[][], r: unknown, c: unknown): CellState | null {
  if (!Number.isInteger(r) || !Number.isInteger(c)) return null;
  const row = grid[r as number];
  if (!Array.isArray(row) || (c as number) < 0 || (c as number) >= row.length) return null;
  return row[c as number] || null;
}

function computeSingleGameProgress(events: any[], boards: Map<string, Board> = new Map()): number {
  let grid: CellState[][] | null = null;
  let solution: string[][] | null = null;

  for (const event of events) {
    const payload = event.event_payload;
    const type = event.event_type || payload.type;

    if (type === 'create') {
      const game = payload.params?.game;
      if (game) {
        grid = game.grid;
        solution = game.solution;
      } else {
        const board = boards.get(payload.params?.pid);
        // Copy the shared board's rows: updates below replace cells in place.
        grid = board ? board.grid.map((row) => row.slice()) : null;
        solution = board ? board.solution : null;
      }
    } else if (type === 'updateCell' && grid) {
      const {cell, value} = payload.params || {};
      const gridCell = cell && cellAt(grid, cell.r, cell.c);
      if (gridCell && !gridCell.black) {
        grid[cell.r][cell.c] = {...gridCell, value: value || ''};
      }
    } else if (type === 'reveal' && grid && solution) {
      const scope = Array.isArray(payload.params?.scope) ? payload.params.scope : [];
      for (const {r, c} of scope.map((pos: any) => pos ?? {})) {
        const gridCell = cellAt(grid, r, c);
        if (gridCell && solution[r]?.[c]) {
          grid[r][c] = {...gridCell, value: solution[r][c]};
        }
      }
    } else if (type === 'reset' && grid) {
      const scope = Array.isArray(payload.params?.scope) ? payload.params.scope : [];
      for (const {r, c} of scope.map((pos: any) => pos ?? {})) {
        const gridCell = cellAt(grid, r, c);
        if (gridCell) {
          grid[r][c] = {...gridCell, value: ''};
        }
      }
    }
  }

  if (!grid) return 0;

  let total = 0;
  let filled = 0;
  for (const row of grid) {
    for (const cell of row) {
      if (!cell.black && !cell.isImage) {
        total += 1;
        if (cell.value && cell.value !== '') filled += 1;
      }
    }
  }

  if (total === 0) return 0;
  const percent = Math.round((filled / total) * 100);
  return filled < total ? Math.min(percent, 99) : 100;
}
