import {pool} from './pool';

// Enough for every paper and size combination anyone has asked for, and a
// ceiling on what one account can store.
export const MAX_SAVED_SEARCHES = 20;

export interface SavedSearchFilter {
  search: string;
  sortBy: string;
  minRating: number;
  statusFilter: Record<string, boolean>;
  sizeFilter: Record<string, boolean>;
  typeFilter: Record<string, boolean>;
  dayOfWeekFilter: Record<string, boolean>;
}

export interface SavedSearch {
  id: string;
  name: string;
  filter: SavedSearchFilter;
  createdAt: string;
}

export type SaveResult = {ok: true; savedSearch: SavedSearch} | {ok: false; reason: 'limit' | 'duplicate'};

interface Row {
  id: string;
  name: string;
  filter: SavedSearchFilter;
  created_at: Date | string;
}

const toSavedSearch = (row: Row): SavedSearch => ({
  id: String(row.id),
  name: row.name,
  filter: row.filter,
  createdAt: new Date(row.created_at).toISOString(),
});

const isUniqueViolation = (err: unknown) => (err as {code?: string})?.code === '23505';

export async function listSavedSearches(userId: string): Promise<SavedSearch[]> {
  const {rows} = await pool.query<Row>(
    `SELECT id, name, filter, created_at FROM saved_searches WHERE user_id = $1 ORDER BY created_at, id`,
    [userId]
  );
  return rows.map(toSavedSearch);
}

export async function createSavedSearch(
  userId: string,
  name: string,
  filter: SavedSearchFilter
): Promise<SaveResult> {
  try {
    // The count and the insert are one statement, so the cap holds for
    // requests from one tab; two tabs racing can at worst land one over it.
    const {rows} = await pool.query<Row>(
      `INSERT INTO saved_searches (user_id, name, filter)
       SELECT $1, $2, $3
       WHERE (SELECT count(*) FROM saved_searches WHERE user_id = $1) < $4
       RETURNING id, name, filter, created_at`,
      [userId, name, JSON.stringify(filter), MAX_SAVED_SEARCHES]
    );
    if (rows.length === 0) return {ok: false, reason: 'limit'};
    return {ok: true, savedSearch: toSavedSearch(rows[0])};
  } catch (err) {
    if (isUniqueViolation(err)) return {ok: false, reason: 'duplicate'};
    throw err;
  }
}

// Returns null when the user has no saved search with that id.
export async function renameSavedSearch(
  userId: string,
  id: string,
  name: string
): Promise<SaveResult | null> {
  try {
    const {rows} = await pool.query<Row>(
      `UPDATE saved_searches SET name = $3 WHERE id = $2 AND user_id = $1
       RETURNING id, name, filter, created_at`,
      [userId, id, name]
    );
    if (rows.length === 0) return null;
    return {ok: true, savedSearch: toSavedSearch(rows[0])};
  } catch (err) {
    if (isUniqueViolation(err)) return {ok: false, reason: 'duplicate'};
    throw err;
  }
}

// Returns whether a row was deleted.
export async function deleteSavedSearch(userId: string, id: string): Promise<boolean> {
  const {rowCount} = await pool.query(`DELETE FROM saved_searches WHERE id = $2 AND user_id = $1`, [
    userId,
    id,
  ]);
  return (rowCount ?? 0) > 0;
}
