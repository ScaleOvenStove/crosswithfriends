import {act} from 'react';
import {createRoot} from 'react-dom/client';
import {HelmetProvider} from 'react-helmet-async';
import {MemoryRouter, Route, Routes, useLocation, useNavigationType} from 'react-router';

import AuthContext from '../../lib/AuthContext';
import {createGame} from '../../api/create_game';
import {fetchUserGames} from '../../api/user_games';
import Play from '../Play';

vi.mock('../../components/common/Nav', () => ({default: () => null}));
vi.mock('../../actions', () => ({default: {getNextGid: vi.fn((cb) => Promise.resolve(cb('42-test')))}}));
vi.mock('../../api/create_game', () => ({createGame: vi.fn(() => Promise.resolve()), dismissGame: vi.fn()}));
vi.mock('../../api/puzzle', () => ({
  fetchPuzzleInfo: vi.fn(() => Promise.resolve(null)),
  fetchPuzzleStats: vi.fn(() => Promise.resolve(null)),
}));
vi.mock('../../api/user_games', () => ({fetchUserGames: vi.fn()}));
vi.mock('../../localAuth', () => ({default: () => 'dfac-1'}));

window.IS_REACT_ACT_ENVIRONMENT = true;

function GamePage() {
  const location = useLocation();
  const navigationType = useNavigationType();
  return <div id="game">{`${location.pathname} ${navigationType}`}</div>;
}

describe('Play redirects', () => {
  let container;
  let root;

  beforeEach(() => {
    vi.clearAllMocks();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  async function renderPlay(url) {
    await act(async () => {
      root.render(
        <HelmetProvider>
          <AuthContext.Provider value={{accessToken: null, loading: false}}>
            <MemoryRouter initialEntries={['/', url]} initialIndex={1}>
              <Routes>
                <Route path="/beta/play/:pid" element={<Play />} />
                <Route path="/beta/game/:gid" element={<GamePage />} />
              </Routes>
            </MemoryRouter>
          </AuthContext.Provider>
        </HelmetProvider>
      );
    });
    await vi.waitFor(() => expect(container.querySelector('#game')).not.toBeNull());
    return container.querySelector('#game').textContent;
  }

  // Pushing left /beta/play/:pid in history, so Back from the new game
  // re-ran autocreate and made another blank game.
  it('replaces the play entry when it autocreates a game', async () => {
    fetchUserGames.mockResolvedValue([]);
    expect(await renderPlay('/beta/play/p1?new=1')).toBe('/beta/game/42-test REPLACE');
    expect(createGame).toHaveBeenCalledTimes(1);
  });

  it('replaces the play entry when it autojoins the only game', async () => {
    fetchUserGames.mockResolvedValue([{gid: '7-join', v2: true}]);
    expect(await renderPlay('/beta/play/p1')).toBe('/beta/game/7-join REPLACE');
    expect(createGame).not.toHaveBeenCalled();
  });
});
