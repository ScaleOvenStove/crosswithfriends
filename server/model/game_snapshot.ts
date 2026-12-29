import * as Sentry from '@sentry/node';
import {pool} from './pool';
import {markGamePlayersSolved} from './game_players';

/** SQL for a snapshot's chat messages, as an empty array when it has none. */
const chatMessagesSql = (snapshot: string) =>
  `(CASE WHEN jsonb_typeof(${snapshot}#>'{chat,messages}') = 'array'
         THEN ${snapshot}#>'{chat,messages}' ELSE '[]'::jsonb END)`;

// The messages in game $1's chat events, shaped exactly as the game reducer
// shapes them, so a message a client already put in its snapshot is equal to
// the one built here. A resent event is stored twice under one id; the first
// copy is the one clients keep.
const CHAT_EVENT_MESSAGES_SQL = `
  SELECT DISTINCT ON (COALESCE(e.event_payload->>'id', e.ctid::text))
         jsonb_strip_nulls(jsonb_build_object(
           'text', e.event_payload->'params'->'text',
           'senderId', e.event_payload->'params'->'senderId',
           'sender', e.event_payload->'params'->'sender',
           'timestamp', e.event_payload->'timestamp'
         )) AS message
  FROM game_events e
  WHERE e.gid = $1 AND e.event_type = 'chat'
  ORDER BY COALESCE(e.event_payload->>'id', e.ctid::text), e.ts`;

/**
 * Copy a solved game's chat events into its snapshot. A solved game loads from
 * the snapshot alone, and the archive job deletes its events, so a message sent
 * after the solve is lost unless it is in there. Does nothing for a game
 * without a snapshot, or whose snapshot already has every message.
 *
 * Runs both after a chat event is stored and after a snapshot is saved: when
 * the two overlap, whichever finishes last sees the other's row.
 *
 * Best-effort: the event is already stored, and the next message copies
 * whatever this one missed.
 */
export async function syncSnapshotChat(gid: string): Promise<void> {
  try {
    await pool.query(
      `UPDATE game_snapshots gs
       SET snapshot = jsonb_set(gs.snapshot, '{chat}', jsonb_build_object('messages', (
         SELECT COALESCE(jsonb_agg(m.message ORDER BY m.message->'timestamp'), '[]'::jsonb)
         FROM (
           SELECT jsonb_array_elements(${chatMessagesSql('gs.snapshot')}) AS message
           UNION
           SELECT c.message FROM (${CHAT_EVENT_MESSAGES_SQL}) c
         ) m
       )))
       WHERE gs.gid = $1
         AND EXISTS (
           SELECT 1 FROM (${CHAT_EVENT_MESSAGES_SQL}) c
           WHERE NOT ${chatMessagesSql('gs.snapshot')} @> jsonb_build_array(c.message)
         )`,
      [gid]
    );
  } catch (err) {
    console.error(`Failed to copy chat into the snapshot for gid=${gid}:`, err);
    Sentry.captureException(err, {level: 'warning', extra: {gid, note: 'snapshot chat sync'}});
  }
}

export async function saveGameSnapshot(
  gid: string,
  pid: string,
  snapshot: object,
  replayRetained = false
): Promise<void> {
  // Every player's client saves the snapshot, some of them late. Keep messages
  // already in it: their events may be archived, so a client that missed one
  // would otherwise erase it for good.
  await pool.query(
    `INSERT INTO game_snapshots (gid, pid, snapshot, replay_retained)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (gid) DO UPDATE SET
       snapshot = CASE
         WHEN ${chatMessagesSql('game_snapshots.snapshot')} <@ ${chatMessagesSql('EXCLUDED.snapshot')}
           THEN EXCLUDED.snapshot
         ELSE jsonb_set(EXCLUDED.snapshot, '{chat}', jsonb_build_object('messages', (
           SELECT jsonb_agg(m.message ORDER BY m.message->'timestamp')
           FROM (
             SELECT jsonb_array_elements(${chatMessagesSql('game_snapshots.snapshot')}) AS message
             UNION
             SELECT jsonb_array_elements(${chatMessagesSql('EXCLUDED.snapshot')})
           ) m
         )))
       END,
       replay_retained = game_snapshots.replay_retained OR $4`,
    [gid, pid, JSON.stringify(snapshot), replayRetained]
  );
  await syncSnapshotChat(gid);
  // A saved snapshot is what makes a game solved; mirror it onto every
  // player's game_players row. Best-effort: it never fails the save.
  await markGamePlayersSolved(gid, pid);
}

export async function getGameSnapshot(
  gid: string
): Promise<{gid: string; pid: string; snapshot: object; replayRetained: boolean} | null> {
  const {rows} = await pool.query(
    `SELECT gid, pid, snapshot, replay_retained FROM game_snapshots WHERE gid = $1`,
    [gid]
  );
  if (rows.length === 0) return null;
  return {
    gid: rows[0].gid,
    pid: rows[0].pid,
    snapshot: rows[0].snapshot,
    replayRetained: rows[0].replay_retained,
  };
}

export async function setReplayRetained(gid: string, retained: boolean): Promise<boolean> {
  const result = await pool.query(`UPDATE game_snapshots SET replay_retained = $2 WHERE gid = $1`, [
    gid,
    retained,
  ]);
  return (result.rowCount || 0) > 0;
}
