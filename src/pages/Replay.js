import * as Sentry from '@sentry/react';
import './css/replay.css';
import React, {Component} from 'react';
import {Helmet} from 'react-helmet-async';
import {MdPlayArrow, MdPause, MdChevronLeft, MdChevronRight} from 'react-icons/md';
import _ from 'lodash';

import {GameModel} from '../store';
import AuthContext from '../lib/AuthContext';

import HistoryWrapper from '../lib/wrappers/HistoryWrapper';
import Player from '../components/Player';
import Chat from '../components/Chat';
import Nav from '../components/common/Nav';
import {Timeline} from '../components/Timeline/Timeline';
import {isMobile, toArr} from '../lib/jsUtils';

import {SERVER_URL} from '../api/constants';
import {getStoredItem} from '../lib/safeStorage';

const SCRUB_SPEED = 50; // 30 actions per second
const AUTOPLAY_SPEEDS = getStoredItem('premium') ? [1, 10, 100, 1000] : [1, 10, 100];

const formatTime = (seconds) => {
  const hr = Math.floor(seconds / 3600);
  const min = Math.floor((seconds - hr * 3600) / 60);
  const sec = Math.floor(seconds - hr * 3600 - min * 60);
  if (hr) {
    return `${hr}:${min < 10 ? '0' : ''}${min}:${sec < 10 ? '0' : ''}${sec}`;
  }
  return `${min}:${sec < 10 ? '0' : ''}${sec}`;
};
import withRouter from '../lib/withRouter';

class Replay extends Component {
  static contextType = AuthContext;

  constructor() {
    super();
    this.state = {
      history: [],
      filteredHistory: [],
      position: 0,
      positionToRender: 0,
      autoplayEnabled: false,
      autoplaySpeed: 10,
      colorAttributionMode: false,
      listMode: false,
      replayRetained: null, // null = unknown, true/false = fetched from server
      savingReplay: false,
      hasSnapshot: false,
    };
    this.followCursor = -1;
    this.historyWrapper = null;

    this.gameRef = React.createRef();
    this.chatRef = React.createRef();
    this.controlsRef = React.createRef();
    this.scrubLeftRef = React.createRef();
    this.scrubRightRef = React.createRef();

    this.handleToggleColorAttributionMode = this.handleToggleColorAttributionMode.bind(this);
    this.handleToggleListView = this.handleToggleListView.bind(this);
    this.handleToggleExpandMenu = this.handleToggleExpandMenu.bind(this);
    this.handleSetAutoplaySpeed = this.handleSetAutoplaySpeed.bind(this);
  }

  handleToggleColorAttributionMode() {
    this.setState((prevState) => ({colorAttributionMode: !prevState.colorAttributionMode}));
  }

  handleToggleListView() {
    this.setState((prevState) => ({
      listMode: !prevState.listMode,
    }));
  }

  handleToggleExpandMenu() {
    this.setState((prevState) => ({expandMenu: !prevState.expandMenu}));
  }

  handleSetAutoplaySpeed(e) {
    if (e.type === 'keydown' && e.key !== 'Enter' && e.key !== ' ') return;
    const speed = Number(e.currentTarget.dataset.speed);
    this.setState({autoplaySpeed: speed});
  }

  handleSetPosition = (position, isAutoplay = false) => {
    if (this.state.history.length === 0) return;
    const clampedPosition = Math.min(
      position,
      this.state.history[this.state.history.length - 1].gameTimestamp
    );
    this.setState({position: clampedPosition});
    this.setPositionToRender(clampedPosition);
    if (!isAutoplay && this.state.autoplayEnabled) {
      this.setState({
        autoplayEnabled: false,
      });
    }
  };

  setPositionToRender = _.throttle((positionToRender) => {
    this.setState({positionToRender});
    this.controlsRef.current.focus();
  }, 200);

  get gid() {
    return this.props.match.params.gid;
  }

  get game() {
    // compute the game state corresponding to current playback time
    const {positionToRender} = this.state;
    if (!this.historyWrapper || !this.historyWrapper.ready) return null;
    return this.historyWrapper.getSnapshotAt(positionToRender);
  }

  recomputeHistory = () => {
    const history = [this.historyWrapper.createEvent, ...this.historyWrapper.history];
    const filteredHistory = history.filter((event) => event.type !== 'updateCursor' && event.type !== 'chat');
    const position = this.state.position || history[0].gameTimestamp;
    // If no meaningful events beyond create, replay data has been pruned
    const replayUnavailable = filteredHistory.length <= 1;
    this.setState({
      history,
      filteredHistory,
      position,
      replayUnavailable,
    });
    if (replayUnavailable && !this.state.snapshotData && !this.snapshotFetched) {
      this.fetchSnapshot();
    }
    if (!replayUnavailable && this.state.replayRetained === null && !this.replayStatusFetched) {
      this.fetchReplayStatus();
    }
  };

  fetchSnapshot = async () => {
    this.snapshotFetched = true;
    try {
      const resp = await fetch(`${SERVER_URL}/api/game-snapshot/${this.gid}`);
      if (resp.ok) {
        const data = await resp.json();
        this.setState({snapshotData: data});
      }
    } catch (e) {
      Sentry.captureException(e);
      console.error('Failed to fetch game snapshot:', e);
    }
  };

  fetchReplayStatus = async () => {
    this.replayStatusFetched = true;
    try {
      const resp = await fetch(`${SERVER_URL}/api/game-snapshot/${this.gid}`);
      if (resp.ok) {
        const data = await resp.json();
        // Only enable Save Replay for real snapshots, not solution-only fallbacks
        const hasSnapshot = data.type !== 'solution_only';
        this.setState({replayRetained: data.replayRetained || false, hasSnapshot});
      }
    } catch (_e) {
      // Snapshot may not exist yet — that's fine
    }
  };

  handleSaveReplay = async () => {
    const accessToken = this.context?.accessToken;
    if (!accessToken) return;
    this.setState({savingReplay: true});
    try {
      const resp = await fetch(`${SERVER_URL}/api/game-snapshot/${this.gid}/keep-replay`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
      });
      if (resp.ok) {
        this.setState({replayRetained: true, savingReplay: false});
      } else {
        this.setState({savingReplay: false});
      }
    } catch (e) {
      Sentry.captureException(e);
      console.error('Failed to save replay:', e);
      this.setState({savingReplay: false});
    }
  };

  debouncedRecomputeHistory = _.debounce(this.recomputeHistory);

  componentDidMount() {
    this.gameModel = new GameModel(`/game/${this.gid}`);
    this.historyWrapper = new HistoryWrapper();
    this.gameModel.on('wsEvent', (event) => {
      this.historyWrapper.addEvent(event);
      this.debouncedRecomputeHistory();
    });
    this.gameModel.on('wsCreateEvent', (event) => {
      this.historyWrapper.setCreateEvent(event);
      this.debouncedRecomputeHistory();
    });
    this.gameModel.attach();

    // compute it here so the grid doesn't go crazy
    this.screenWidth = window.innerWidth - 1;
    if (this.controlsRef.current) {
      setTimeout(() => {
        this.controlsRef.current.focus();
      }, 100);
    }

    this.autoplayInterval = setInterval(() => {
      if (this.state.autoplayEnabled && this.state.history.length > 0) {
        if (this.state.position < this.state.history[this.state.history.length - 1].gameTimestamp) {
          this.handleSetPosition(this.state.position + 100 * this.state.autoplaySpeed, true);
        } else {
          this.setState({autoplayEnabled: false});
        }
      }
    }, 100);
  }

  componentWillUnmount() {
    clearInterval(this.autoplayInterval);
  }

  componentDidUpdate(prevProps, prevState) {
    if (prevState.position !== this.state.position) {
      if (!this.gameRef.current) return;
      if (!this.game.cursors) return;
      const gameCursors = this.game.cursors;
      if (this.followCursor === -1) {
        // follow a random cursor in the beginning
        if (gameCursors.length > 0) {
          this.followCursor = gameCursors[0].id;
        }
      }

      if (this.followCursor !== undefined) {
        const innerGameCursors = this.game.cursors;
        const cursorEntry = _.find(innerGameCursors, (c) => c.id === this.followCursor);
        if (cursorEntry) {
          this.gameRef.current.setSelected({
            r: cursorEntry.r,
            c: cursorEntry.c,
          });
        }
      }
    }
  }

  setDirection = (direction, value) => {
    this.setState({
      [direction]: value,
    });
  };

  focus = () => {
    if (this.controlsRef.current) {
      this.controlsRef.current.focus();
    }
  };

  handleUpdateCursor = ({r, c}) => {
    const currentCursors = this.game.cursors;
    const matchedCursor = _.find(currentCursors, (cur) => cur.r === r && cur.c === c);
    if (matchedCursor !== undefined) {
      this.followCursor = matchedCursor.id;
    } else {
      this.followCursor = undefined;
    }
  };

  handleMouseDownLeft = (e) => {
    e.preventDefault();
    this.focus();
    clearInterval(this.interval);
    this.interval = setInterval(this.scrubLeft, 1000 / SCRUB_SPEED);
  };

  handleMouseDownRight = (e) => {
    e.preventDefault();
    this.focus();
    clearInterval(this.interval);
    this.interval = setInterval(this.scrubRight, 1000 / SCRUB_SPEED);
  };

  handleMouseUpLeft = () => {
    clearInterval(this.interval);
    this.setState({left: false});
  };

  handleMouseUpRight = () => {
    clearInterval(this.interval);
    this.setState({right: false});
  };

  handleKeyDown = (e) => {
    e.preventDefault();
    const shift = e.shiftKey;
    if (e.key === 'ArrowLeft') {
      this.scrubLeft({shift});
    } else if (e.key === 'ArrowRight') {
      this.scrubRight({shift});
    } else if (e.key === ' ') {
      this.handleToggleAutoplay();
    }
  };

  handleKeyUp = (e) => {
    e.preventDefault();
    if (e.key === 'ArrowLeft') {
      this.setState({left: false});
    } else if (e.key === 'ArrowRight') {
      this.setState({right: false});
    }
  };

  handleAutoplayKeyDown = (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      this.handleToggleAutoplay();
    }
  };

  handleToggleAutoplay = () => {
    const index = _.findIndex(this.state.history, (event) => event.gameTimestamp > this.state.position);
    if (index === -1) {
      // restart
      this.handleSetPosition(0);
    }
    this.setState({
      autoplayEnabled: !this.state.autoplayEnabled,
    });
  };

  scrubLeft = ({shift = false} = {}) => {
    const {position, history, filteredHistory} = this.state;
    const events = shift ? filteredHistory : history;
    const index = _.findLastIndex(events, (event) => event.gameTimestamp < position);
    if (!this.state.left) {
      this.setState({
        left: true,
      });
    }
    if (index === -1) return;
    this.handleSetPosition(events[index].gameTimestamp);
  };

  scrubRight = ({shift = false} = {}) => {
    const {position, history, filteredHistory} = this.state;
    const events = shift ? filteredHistory : history;
    const index = _.findIndex(events, (event) => event.gameTimestamp > position);
    if (!this.state.right) {
      this.setState({
        right: true,
      });
    }
    if (index === -1) return;
    this.handleSetPosition(events[index].gameTimestamp);
    // this.setState({
    //   position: events[index].gameTimestamp,
    // });
  };

  renderHeader() {
    if (this.state.error) {
      return null;
    }
    let info;
    if (this.game) {
      info = this.game.info;
    } else if (this.state.snapshotData?.type === 'solution_only') {
      info = this.state.snapshotData.info;
    }
    if (!info) return null;
    const {title, author, type, titleOverride, authorOverride} = info;
    const displayTitle = titleOverride || title;
    const displayAuthor = authorOverride || author;
    const hasOverride = titleOverride || authorOverride;
    return (
      <div>
        <div className="header--title">{displayTitle}</div>
        <div className="header--subtitle">{type && `${type} | By ${displayAuthor}`}</div>
        {hasOverride && (
          <div className="header--original">
            Originally: {title}
            {authorOverride ? ` by ${author}` : ''}
          </div>
        )}
      </div>
    );
  }

  renderSnapshotFallback() {
    const {snapshotData} = this.state;
    if (!snapshotData) {
      return (
        <div className="replay--unavailable">
          <p>Replay is no longer available for this game.</p>
          <p>Game event data has been archived.</p>
        </div>
      );
    }

    let grid;
    let clues;

    if (snapshotData.type === 'snapshot') {
      // Full snapshot — show the solved grid as captured at solve time
      grid = snapshotData.snapshot.grid;
      clues = this.game && this.game.clues;
    } else if (snapshotData.type === 'solution_only') {
      // Solution-only fallback — build a grid from the puzzle solution
      grid = snapshotData.solution.map((row) =>
        row.map((value) => ({
          value: value === '.' ? '' : value,
          black: value === '.',
          good: value !== '.',
        }))
      );
      clues = snapshotData.clues;
    } else {
      return (
        <div className="replay--unavailable">
          <p>Replay is no longer available for this game.</p>
        </div>
      );
    }

    if (!grid) {
      return (
        <div className="replay--unavailable">
          <p>Replay is no longer available for this game.</p>
        </div>
      );
    }

    const screenWidth = this.screenWidth;
    const cols = grid[0].length;
    const rows = grid.length;
    const width = Math.min((35 * 15 * cols) / rows, screenWidth - 20);
    const size = width / cols;

    return (
      <div className="flex--column flex--grow">
        <Player
          size={size}
          grid={grid}
          circles={[]}
          shades={[]}
          clues={clues ? {across: toArr(clues.across), down: toArr(clues.down)} : {across: [], down: []}}
          cursors={[]}
          frozen
          myColor="#000000"
          updateGrid={_.noop}
          updateCursor={_.noop}
          onPressEnter={_.noop}
          mobile={isMobile()}
          users={{}}
          colorAttributionMode={false}
          listMode={false}
        />
      </div>
    );
  }

  renderPlayer() {
    if (this.state.error) {
      return <div>Error loading replay</div>;
    }
    if (!this.game) {
      return <div>Loading...</div>;
    }
    if (this.state.replayUnavailable) {
      return this.renderSnapshotFallback();
    }

    const {grid, circles, shades, cursors, clues, solved, users} = this.game;
    const screenWidth = this.screenWidth;
    const cols = grid[0].length;
    const rows = grid.length;
    const width = Math.min((35 * 15 * cols) / rows, screenWidth - 20);
    const size = width / cols;
    return (
      <Player
        ref={this.gameRef}
        size={size}
        grid={grid}
        circles={circles}
        shades={shades}
        clues={{
          across: toArr(clues.across),
          down: toArr(clues.down),
        }}
        cursors={cursors}
        frozen={solved}
        myColor={this.color}
        updateGrid={_.noop}
        updateCursor={this.handleUpdateCursor}
        onPressEnter={_.noop}
        mobile={isMobile()}
        users={users}
        colorAttributionMode={this.state.colorAttributionMode}
        listMode={this.state.listMode}
      />
    );
  }

  renderChat() {
    if (this.state.error || !this.game) {
      return null;
    }

    return (
      <div className="replay--chat">
        <Chat
          ref={this.chatRef}
          info={this.game.info}
          data={this.game.chat}
          colors={this.game.colors}
          hideChatBar
        />
      </div>
    );
  }

  renderControls() {
    const {position, history, left, right, autoplayEnabled} = this.state;
    const width = isMobile() ? this.screenWidth - 20 : 1000;

    // renders the controls / state
    return (
      <div
        ref={this.controlsRef}
        style={{
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          padding: '4px 8px',
          outline: 'none',
          width,
        }}
        role="toolbar"
        tabIndex={0}
        onKeyDown={this.handleKeyDown}
        onKeyUp={this.handleKeyUp}
      >
        {history.length > 0 ? (
          <Timeline
            width={width}
            history={history}
            position={position}
            onSetPosition={this.handleSetPosition}
          />
        ) : null}
        <div className="replay--control-row">
          <div className="replay--control-icons">
            <MdChevronLeft
              ref={this.scrubLeftRef}
              className={`scrub ${left ? 'active' : ''}`}
              onMouseDown={this.handleMouseDownLeft}
              onMouseUp={this.handleMouseUpLeft}
              onTouchStart={this.handleMouseDownLeft}
              onTouchEnd={this.handleMouseUpLeft}
              onMouseLeave={this.handleMouseUpLeft}
            />
            <div
              className="scrub--autoplay"
              role="button"
              tabIndex={0}
              onClick={this.handleToggleAutoplay}
              onKeyDown={this.handleAutoplayKeyDown}
            >
              {autoplayEnabled && <MdPause />}
              {!autoplayEnabled && <MdPlayArrow />}
            </div>
            <MdChevronRight
              title="Shortcut: Right Arrow"
              ref={this.scrubRightRef}
              className={`scrub ${right ? 'active' : ''}`}
              onMouseDown={this.handleMouseDownRight}
              onTouchStart={this.handleMouseDownRight}
              onTouchEnd={this.handleMouseUpRight}
              onMouseUp={this.handleMouseUpRight}
              onMouseLeave={this.handleMouseUpRight}
            />
          </div>
          <div className="replay--time">
            {history.length > 0 && (
              <span>
                {formatTime(position / 1000)} / {formatTime(_.last(history).gameTimestamp / 1000)}
              </span>
            )}
          </div>
          <div className="scrub--speeds">
            {AUTOPLAY_SPEEDS.map((speed) => (
              <div
                className={`scrub--speed--option${speed === this.state.autoplaySpeed ? ' selected' : ''}`}
                onClick={this.handleSetAutoplaySpeed}
                data-speed={speed}
                role="button"
                tabIndex={0}
                onKeyDown={this.handleSetAutoplaySpeed}
                key={speed}
              >
                {speed}x
              </div>
            ))}
          </div>
        </div>
        {this.renderSaveReplayButton()}
      </div>
    );
  }

  renderSaveReplayButton() {
    const {replayRetained, savingReplay, replayUnavailable, hasSnapshot} = this.state;
    const isAuthenticated = this.context?.isAuthenticated;

    // Only show when a real snapshot exists, user is logged in, and replay isn't already saved
    if (replayUnavailable || !isAuthenticated || !hasSnapshot || replayRetained === null || replayRetained) {
      if (replayRetained) {
        return <div className="replay--save-status">Replay saved</div>;
      }
      return null;
    }

    return (
      <button className="replay--save-btn" onClick={this.handleSaveReplay} disabled={savingReplay}>
        {savingReplay ? 'Saving...' : 'Save Replay'}
      </button>
    );
  }

  getSnapshotMessage() {
    const {snapshotData} = this.state;
    if (!snapshotData) return null;
    if (snapshotData.type === 'snapshot')
      return 'Replay data has been cleaned up. Showing the final solved state.';
    if (snapshotData.type === 'solution_only')
      return 'Replay data is no longer available. Showing the puzzle solution.';
    return null;
  }

  getPuzzleTitle() {
    const game = this.game;
    if (game && game.info) return game.info.titleOverride || game.info.title;
    if (this.state.snapshotData?.info)
      return this.state.snapshotData.info.titleOverride || this.state.snapshotData.info.title;
    return '';
  }

  render() {
    return (
      <div className="flex--column replay">
        {!isMobile() && <Nav />}
        <Helmet>
          <title>{`Replay ${this.gid}: ${this.getPuzzleTitle()}`}</title>
        </Helmet>
        <div
          style={{
            paddingLeft: isMobile() ? 8 : 20,
            paddingTop: isMobile() ? 4 : 8,
            paddingBottom: 4,
          }}
        >
          {this.renderHeader()}
        </div>

        {!this.state.replayUnavailable && (
          <div className="replay--controls-container">{this.renderControls()}</div>
        )}
        {this.state.replayUnavailable && this.getSnapshotMessage() && (
          <div className="replay--unavailable">
            <p>{this.getSnapshotMessage()}</p>
          </div>
        )}
        <div
          className="flex--column flex--grow"
          style={{
            padding: isMobile() ? 0 : 4,
            border: isMobile() ? 'none' : '1px solid #E2E2E2',
          }}
        >
          <div
            className="flex flex--grow"
            style={{padding: isMobile() ? 0 : 8, overflow: isMobile() ? 'hidden' : 'auto'}}
          >
            {this.renderPlayer()}
          </div>
        </div>
      </div>
    );
  }
}

export default withRouter(Replay);
