import {vi} from 'vitest';
import {Game} from '../Game';

const userColor = Object.getOwnPropertyDescriptor(Game.prototype, 'userColor').get;

const orange = 'hsl(36,100%,50%)';
const blue = 'hsl(207,90%,54%)';

// The routes render <Game /> with no id prop: the player's id is this.userId.
function page(users) {
  return {userId: 'me', props: {}, userColorKey: 'user_color', game: {users}};
}

describe('Game userColor', () => {
  beforeEach(() => localStorage.clear());

  it("keeps the player's remembered color once it is theirs in this game", () => {
    localStorage.setItem('user_color', orange);
    expect(userColor.call(page({}))).toBe(orange);
    // After their own updateColor lands, the color must not read as taken.
    expect(userColor.call(page({me: {color: orange}}))).toBe(orange);
  });

  it('does not take a remembered color another player in the game has', () => {
    localStorage.setItem('user_color', orange);
    const color = userColor.call(page({other: {color: orange}}));
    expect(color).not.toBe(orange);
    expect(localStorage.getItem('user_color')).toBe(orange);
  });

  it('keeps a clash-avoiding color stable once published', () => {
    localStorage.setItem('user_color', orange);
    expect(userColor.call(page({other: {color: orange}, me: {color: blue}}))).toBe(blue);
  });

  // JAVASCRIPT-REACT-8N: Firefox with corrupted site storage throws from
  // every localStorage call; the game page must still pick a color.
  it('picks a color when localStorage throws', () => {
    const fail = () => {
      throw new Error('NS_ERROR_FAILURE');
    };
    const get = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(fail);
    const set = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(fail);
    try {
      expect(userColor.call(page({}))).toEqual(expect.any(String));
    } finally {
      get.mockRestore();
      set.mockRestore();
    }
  });
});
