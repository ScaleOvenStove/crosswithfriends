import _ from 'lodash';
import * as uuid from 'uuid';
import React, {useState, useEffect, useCallback, useMemo} from 'react';
import {useUpdateEffect} from '../../hooks/useUpdateEffect';
import {Helmet} from 'react-helmet-async';
import type {Socket} from 'socket.io-client';
import {useSocket} from '../../sockets/useSocket';
import {emitAsync} from '../../sockets/emitAsync';
import Player from '../Player';
import {transformGameToPlayerProps} from './transformGameToPlayerProps';
import {usePlayerActions} from './usePlayerActions';
import {useToolbarActions} from './useToolbarActions';
import {GameEvent} from '../../shared/fencingGameEvents/types/GameEvent';
import getLocalId from '../../localAuth';
import {FencingScoreboard} from './FencingScoreboard';
import {TEAM_IDS} from '../../shared/fencingGameEvents/constants';
import {FencingToolbar} from './FencingToolbar';
import nameGenerator from '../../lib/nameGenerator';
import {useGameEvents, GameEventsHook} from './useGameEvents';
import {getStartingCursorPosition} from '../../shared/fencingGameEvents/eventDefs/create';
import Nav from '../common/Nav';
import Chat from '../Chat';
import {FencingCountdown} from './FencingCountdown';
import Confetti from '../Game/Confetti.js';
import InfoDialog from '../common/InfoDialog';

function subscribeToGameEvents(socket: Socket | undefined, gid: string, eventsHook: GameEventsHook) {
  let connected = false;
  async function joinAndSync() {
    if (!socket) return;
    await emitAsync(socket, 'join_game', gid);
    socket.on('game_event', (event: any) => {
      if (!connected) return;
      eventsHook.addEvent(event);
    });
    const allEvents: GameEvent[] = (await emitAsync(socket, 'sync_all_game_events', gid)) as any;
    eventsHook.setEvents(allEvents);

    connected = true;
  }
  function unsubscribe() {
    if (!socket) return;
    console.log('unsubscribing from game events...');
    emitAsync(socket, 'leave_game', gid);
  }
  const syncPromise = joinAndSync();

  return {syncPromise, unsubscribe};
}
import './css/fencing.css';
/**
 * This component is parallel to Game -- will render a <Player/>
 * Will implement custom competitive crossword logic (see PR #145)
 */
export const Fencing: React.FC<{gid: string}> = (props) => {
  const {gid} = props;
  const socket = useSocket();

  const eventsHook = useGameEvents();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  async function sendEvent(event: GameEvent) {
    (event as any).timestamp = Date.now();
    (event as any).id = uuid.v4();
    console.log('sending event', socket, event);
    eventsHook.addOptimisticEvent(event);
    if (socket) {
      emitAsync(socket, 'game_event', {gid, event});
    } else {
      console.warn('Cannot send event; not connected to server');
    }
  }

  const [isInitialized, setIsInitialized] = useState(false);
  useUpdateEffect(() => {
    eventsHook.setEvents([]);
    const {syncPromise, unsubscribe} = subscribeToGameEvents(socket, gid, eventsHook);
    syncPromise.then(() => {
      setIsInitialized(true);
    });
    return unsubscribe;
  }, [gid, socket]);
  const gameState = eventsHook.gameState;

  const id = getLocalId();
  const teamId = gameState.users[id]?.teamId;
  const isGameComplete =
    gameState.game?.grid.every((row) => row.every((cell) => cell.good || cell.black)) ?? false;
  const [hasRevealedAll, setHasRevealedAll] = useState(false);

  // for revealing all cells on game completion
  // separate from useUpdateEffect bc we want it to work when you join an already-completed game
  useEffect(() => {
    if (isGameComplete && !hasRevealedAll && gameState.loaded && gameState.started) {
      console.log('Game complete, revealing all clues for all teams...');
      sendEvent({
        type: 'revealAllClues',
        params: {},
      });
      setHasRevealedAll(true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isGameComplete, hasRevealedAll, gameState.loaded, gameState.started]);
  useUpdateEffect(() => {
    if (isInitialized) {
      console.log('initializing for the first time', id, teamId);
      if (!gameState) {
        return; // shouldn't happen
      }
      if (!gameState.users[id]?.displayName) {
        sendEvent({
          type: 'updateDisplayName',
          params: {
            id,
            displayName: nameGenerator(),
          },
        });
      }
      if (!teamId) {
        const nTeamId = _.minBy(
          TEAM_IDS,
          (t) => _.filter(_.values(gameState.users), (user) => user.teamId === t).length
        )!;
        sendEvent({
          type: 'updateTeamId',
          params: {
            id,
            teamId: nTeamId,
          },
        });
        // A gid with no create event (never created, or its events were
        // archived) syncs with no game; there is no grid to place a cursor on
        // (Sentry JAVASCRIPT-REACT-79/6A).
        if (gameState.game) {
          sendEvent({
            type: 'updateCursor',
            params: {
              id,
              cell: getStartingCursorPosition(gameState.game, nTeamId),
            },
          });
        }
      }
    }
  }, [isInitialized]);

  console.log('Game State:', gameState);

  const toolbarActions = useToolbarActions(sendEvent, gameState, id);
  const playerActions = usePlayerActions(sendEvent, id);

  const changeName = useCallback(
    (newName: string): void => {
      const displayName = newName.trim().length === 0 ? nameGenerator() : newName;
      sendEvent({
        type: 'updateDisplayName',
        params: {
          id,
          displayName,
        },
      });
    },
    [id, sendEvent]
  );
  const changeTeamName = useCallback(
    (newName: string): void => {
      if (!teamId) return;
      const teamName = newName.trim().length === 0 ? nameGenerator() : newName;
      sendEvent({
        type: 'updateTeamName',
        params: {
          teamId,
          teamName,
        },
      });
    },
    [teamId, sendEvent]
  );
  const joinTeam = useCallback(
    (newTeamId: number) => {
      sendEvent({
        type: 'updateTeamId',
        params: {
          id,
          teamId: newTeamId,
        },
      });
    },
    [id, sendEvent]
  );
  const spectate = useCallback(() => {
    sendEvent({
      type: 'updateTeamId',
      params: {
        id,
        teamId: teamId ? 0 : 1,
      },
    });
  }, [id, teamId, sendEvent]);
  const handleChat = useCallback(
    (username: string, chatId: string, message: string) => {
      sendEvent({
        type: 'sendChatMessage',
        params: {
          id: chatId,
          message,
        },
      });
      sendEvent({
        type: 'chat' as any,
        params: {
          id: chatId,
          text: message,
        },
      });
    },
    [sendEvent]
  );
  const handleUpdateDisplayName = useCallback(
    (_userId: string, name: string) => changeName(name),
    [changeName]
  );
  const [showFencingInfo, setShowFencingInfo] = useState(false);
  const handleShowFencingInfo = useCallback(() => setShowFencingInfo(true), []);
  const fencingInfoDialog = useMemo(
    () => (
      <InfoDialog open={showFencingInfo} onOpenChange={setShowFencingInfo} title="Fencing Mode" icon={null}>
        <ul style={{margin: 0, paddingLeft: 20, lineHeight: 1.6}}>
          <li>Teams race to fill in the crossword grid.</li>
          <li>Correct letters score points for your team.</li>
          <li>Wrong guesses count against you.</li>
          <li>The team with the most correct cells wins!</li>
        </ul>
      </InfoDialog>
    ),
    [showFencingInfo]
  );
  const fencingScoreboard = (
    <FencingScoreboard
      gameState={gameState}
      currentUserId={id}
      changeName={changeName}
      changeTeamName={changeTeamName}
      joinTeam={joinTeam}
      spectate={spectate}
      isGameComplete={isGameComplete}
    />
  );
  return (
    <div className="flex--column" style={{flex: 1}}>
      <Nav hidden={false} divRef={null} linkStyle={null} mobile={null} />
      <div className="flex" style={{flex: 1, overflow: 'auto'}}>
        <div className="fencing--container">
          <Helmet title={`Fencing ${gid}`} />
          <div style={{flex: 1}}>
            <FencingCountdown playerActions={playerActions} gameState={gameState} gameEventsHook={eventsHook}>
              {gameState.loaded && gameState.started && (
                <>
                  {' '}
                  <FencingToolbar toolbarActions={toolbarActions} />
                  <Player
                    // eslint-disable-next-line react/jsx-props-no-spreading
                    {...transformGameToPlayerProps(
                      gameState.game!,
                      _.values(gameState.users),
                      playerActions,
                      id,
                      teamId
                    )}
                  />
                </>
              )}
            </FencingCountdown>
          </div>
        </div>
        <div className="flex--column" style={{flexBasis: 500}}>
          {!gameState.loaded && <div>Loading your game...</div>}
          {gameState.game && (
            <Chat
              isFencing
              subheader={
                <>
                  <div className="fencing--mode-header">
                    <span className="fencing--mode-label">Fencing Mode</span>
                    <button
                      className="fencing--mode-info"
                      onClick={handleShowFencingInfo}
                      aria-label="Fencing mode info"
                    >
                      &#9432;
                    </button>
                  </div>
                  {fencingInfoDialog}
                  <div className="fencing--scoreboard-container">{fencingScoreboard}</div>
                </>
              }
              info={gameState.game.info}
              teams={gameState.teams}
              path={`/fencing/${gid}`}
              data={gameState.chat}
              game={gameState.game}
              gid={gid}
              users={gameState.users}
              id={id}
              myColor={null}
              onChat={handleChat}
              mobile={false}
              updateSeenChatMessage={null}
              onUpdateDisplayName={handleUpdateDisplayName}
            />
          )}
        </div>
      </div>
      {isGameComplete && <Confetti />}
    </div>
  );
};
