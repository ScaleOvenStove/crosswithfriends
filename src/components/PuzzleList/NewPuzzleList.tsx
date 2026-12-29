import * as Sentry from '@sentry/react';
import _ from 'lodash';
import React, {useCallback, useContext, useEffect, useRef, useState} from 'react';
import {PuzzleJson, PuzzleStatsJson, ListPuzzleRequestFilters} from '../../shared/types';
import {fetchPuzzleList} from '../../api/puzzle_list';
import {getUserStats} from '../../api/user_stats';
import {fetchGuestPuzzleStatuses} from '../../api/user_games';
import getLocalId from '../../localAuth';
import AuthContext from '../../lib/AuthContext';
import './css/puzzleList.css';
import Entry, {EntryProps} from './Entry';
import {searchTerms} from './highlight';

interface PuzzleStatuses {
  [pid: string]: 'solved' | 'started';
}
interface NewPuzzleListProps {
  filter: ListPuzzleRequestFilters;
  statusFilter: {
    Complete: boolean;
    'In progress': boolean;
    New: boolean;
  };
  puzzleStatuses: PuzzleStatuses;
  uploadedPuzzles: number;
  fencing?: boolean;
}

const NewPuzzleList: React.FC<NewPuzzleListProps> = (props) => {
  const {accessToken, user, preferences} = useContext(AuthContext) as {
    accessToken: string | null;
    user: {id: string} | null;
    preferences: {zenMode?: boolean} | null;
  };
  const containerRef = useRef<HTMLDivElement>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  // Fetch puzzle statuses from PostgreSQL (with localStorage cache for instant rendering)
  const statusCacheKey = user?.id ? `puzzleStatuses:${user.id}` : 'puzzleStatuses:guest';
  const [pgStatuses, setPgStatuses] = useState<PuzzleStatuses>({});
  useEffect(() => {
    // Immediately load cached statuses for this user/guest key
    try {
      const cached = localStorage.getItem(statusCacheKey);
      if (cached) setPgStatuses(JSON.parse(cached));
    } catch {
      // ignore
    }
    let stale = false;
    const updateStatuses = (statuses: PuzzleStatuses) => {
      if (stale) return;
      setPgStatuses(statuses);
      try {
        localStorage.setItem(statusCacheKey, JSON.stringify(statuses));
      } catch {
        // localStorage full or unavailable — ignore
      }
    };
    if (user?.id && accessToken) {
      // Authenticated: fetch from user stats endpoint
      getUserStats(user.id, accessToken)
        .then((stats) => {
          if (stale || !stats) return;
          // Skip when any input to the map below is missing — the server omits
          // a field it couldn't read, rather than sending an empty value. Each
          // one contributes entries (snapshotStatuses and inProgress carry
          // older started games; solvedPids the Complete badges), so a partial
          // map would overwrite the cache with a view that looks authoritative.
          //
          // Deliberately not gated on the response-level `degraded` flag: an
          // unrelated section timing out (solve stats, uploads) leaves this map
          // valid, and skipping there would strand the previous session's map —
          // this effect doesn't re-run until its deps change or we remount.
          if (
            stats.solvedPids === undefined ||
            stats.snapshotStatuses === undefined ||
            stats.inProgress === undefined
          ) {
            return;
          }
          const statuses: PuzzleStatuses = {};
          // Apply snapshot-based statuses first (fallback from game_snapshots)
          if (stats.snapshotStatuses) {
            Object.assign(statuses, stats.snapshotStatuses);
          }
          // Overlay in-progress (only if not already marked)
          (stats.inProgress || []).forEach((item) => {
            if (!statuses[item.pid]) statuses[item.pid] = 'started';
          });
          // Overlay solved from puzzle_solves (highest priority). solvedPids is
          // the full distinct-pid set; history is capped and was silently
          // dropping the Complete badge for users with many solves.
          stats.solvedPids.forEach((pid) => {
            statuses[pid] = 'solved';
          });
          updateStatuses(statuses);
        })
        .catch((err: unknown) => console.warn('Failed to fetch user stats:', err));
    } else {
      // Guest: fetch by dfac_id
      const dfacId = getLocalId();
      fetchGuestPuzzleStatuses(dfacId)
        .then((statuses) => {
          if (stale) return;
          updateStatuses(statuses);
        })
        .catch((err: unknown) => console.warn('Failed to fetch guest puzzle statuses:', err));
    }
    return () => {
      stale = true;
    };
  }, [user?.id, accessToken, statusCacheKey]);
  const [fullyLoaded, setFullyLoaded] = useState<boolean>(false);
  const [page, setPage] = useState<number>(0);
  const pageSize = 50;
  const [puzzles, setPuzzles] = useState<
    {
      pid: string;
      content: PuzzleJson;
      stats: PuzzleStatsJson;
      isPublic?: boolean;
    }[]
  >([]);
  const fullyScrolled = useCallback((): boolean => {
    if (!containerRef.current) return false;
    const {scrollTop, scrollHeight, clientHeight} = containerRef.current;
    const buffer = 600; // 600 pixels of buffer, i guess?
    return scrollTop + clientHeight + buffer > scrollHeight;
  }, []);

  // eslint-disable-next-line react-hooks/exhaustive-deps
  const fetchMore = React.useCallback(
    _.throttle(
      async (
        currentPuzzles: {
          pid: string;
          content: PuzzleJson;
          stats: PuzzleStatsJson;
          isPublic?: boolean;
        }[],
        currentPage: number
      ) => {
        if (loading) return;
        setLoading(true);
        try {
          setError(null);
          const nextPage = await fetchPuzzleList(
            {page: currentPage, pageSize, filter: props.filter},
            accessToken
          );
          setPuzzles([...currentPuzzles, ...nextPage.puzzles]);
          setPage(currentPage + 1);
          setFullyLoaded(_.size(nextPage.puzzles) < pageSize);
        } catch (err) {
          Sentry.captureException(err);
          setError(
            import.meta.env.VITE_MAINTENANCE_MESSAGE ||
              'Cross with Friends backend is currently unavailable. Please try again later.'
          );
        } finally {
          setLoading(false);
        }
      },
      500,
      {trailing: true}
    ),
    [loading, JSON.stringify(props.filter), accessToken]
  );
  useEffect(() => {
    // it is debatable if we want to blank out the current puzzles here or not,
    // for now we only change the puzzles when the reload happens.
    fetchMore([], 0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [JSON.stringify(props.filter), props.uploadedPuzzles, !!accessToken]);

  const handleScroll = useCallback(async () => {
    if (fullyLoaded) return;
    if (fullyScrolled()) {
      await fetchMore(puzzles, page);
    }
  }, [fullyLoaded, fullyScrolled, fetchMore, puzzles, page]);
  const handleRetry = useCallback(() => {
    fetchMore([], 0);
  }, [fetchMore]);
  const handleTouchEnd = useCallback(async () => {
    if (containerRef.current) return;
    await handleScroll();
  }, [handleScroll]);

  const puzzleData: {
    entryProps: EntryProps;
  }[] = puzzles
    .map((puzzle) => ({
      entryProps: {
        info: {
          type: puzzle.content.info.type!, // XXX not the best form
        },
        grid: puzzle.content.grid,
        title: puzzle.content.info.titleOverride || puzzle.content.info.title,
        author: puzzle.content.info.authorOverride || puzzle.content.info.author,
        originalTitle: puzzle.content.info.titleOverride ? puzzle.content.info.title : undefined,
        originalAuthor: puzzle.content.info.authorOverride ? puzzle.content.info.author : undefined,
        pid: puzzle.pid,
        stats: puzzle.stats,
        status: pgStatuses[puzzle.pid],
        fencing: props.fencing,
        isPublic: puzzle.isPublic,
        contest: puzzle.content.contest,
        // Zen mode is account-only — a guest must not inherit a stale
        // localStorage flag left over from a previous logged-in session.
        zenMode: !!user && preferences?.zenMode,
      },
    }))
    .filter((data) => {
      const mappedStatus = {
        undefined: 'New' as const,
        solved: 'Complete' as const,
        started: 'In progress' as const,
      }[data.entryProps.status];
      return props.statusFilter[mappedStatus];
    });
  const highlightTerms = searchTerms(props.filter.nameOrTitleFilter);

  return (
    <div
      ref={containerRef}
      style={{
        display: 'flex',
        flexWrap: 'wrap',
        overflowY: 'auto',
      }}
      className="puzzlelist"
      onScroll={handleScroll}
      onTouchEnd={handleTouchEnd}
    >
      {error && (
        <div className="puzzlelist--error">
          <p className="puzzlelist--error--message">{error}</p>
          <p className="puzzlelist--error--discord">
            Reach out on{' '}
            <a href="https://discord.gg/RmjCV8EZ73" target="_blank" rel="noopener noreferrer">
              Discord
            </a>{' '}
            for more info.
          </p>
          <button type="button" className="puzzlelist--error--retry" onClick={handleRetry}>
            Try again
          </button>
        </div>
      )}
      {puzzleData.map(({entryProps}) => (
        <div className="entry--container" key={entryProps.pid}>
          <Entry
            info={entryProps.info}
            grid={entryProps.grid}
            title={entryProps.title}
            author={entryProps.author}
            originalTitle={entryProps.originalTitle}
            originalAuthor={entryProps.originalAuthor}
            pid={entryProps.pid}
            stats={entryProps.stats}
            status={entryProps.status}
            fencing={entryProps.fencing}
            isPublic={entryProps.isPublic}
            contest={entryProps.contest}
            zenMode={entryProps.zenMode}
            highlightTerms={highlightTerms}
          />
        </div>
      ))}
    </div>
  );
};

export default NewPuzzleList;
