import {act} from 'react';
import {createRoot, type Root} from 'react-dom/client';
import {HelmetProvider} from 'react-helmet-async';
import {vi} from 'vitest';

// Socket arrives after mount, as in production, so the subscribe effect runs.
const fakeSocket = {on: vi.fn()};
let socketValue: typeof fakeSocket | undefined;
vi.mock('../../../sockets/useSocket', () => ({useSocket: () => socketValue}));

const emitAsync = vi.fn();
vi.mock('../../../sockets/emitAsync', () => ({emitAsync: (...args: unknown[]) => emitAsync(...args)}));

vi.mock('../../Player', () => ({default: () => null}));
vi.mock('../../Chat', () => ({default: () => null}));
vi.mock('../../common/Nav', () => ({default: () => null}));
vi.mock('../../Game/Confetti.js', () => ({default: () => null}));
vi.mock('../../common/InfoDialog', () => ({default: () => null}));

const {Fencing} = await import('../Fencing');

(window as any).IS_REACT_ACT_ENVIRONMENT = true;

describe('Fencing', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    socketValue = undefined;
    emitAsync.mockReset();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  const render = () =>
    root.render(
      <HelmetProvider>
        <Fencing gid="missing-gid" />
      </HelmetProvider>
    );

  // Sentry JAVASCRIPT-REACT-79: a gid with no create event syncs with no game,
  // and placing the new player's cursor read game.grid off null.
  it('joins a team without placing a cursor when the game has no create event', async () => {
    emitAsync.mockImplementation(async (_socket, name) => (name === 'sync_all_game_events' ? [] : undefined));

    await act(async () => render());
    socketValue = fakeSocket;
    await act(async () => render());

    const sentTypes = emitAsync.mock.calls
      .filter(([, name]) => name === 'game_event')
      .map(([, , payload]) => payload.event.type);
    expect(sentTypes).toContain('updateTeamId');
    expect(sentTypes).not.toContain('updateCursor');
    expect(container.textContent).toContain('Loading your game');
  });
});
