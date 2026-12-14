import {pool, resetPoolMocks} from '../../__mocks__/pool';

jest.mock('../../model/pool', () => require('../../__mocks__/pool'));

import {makeGrid} from '../../gameUtils';
import {computeGamesProgress} from '../../model/game_progress';

// 2x2 with one black square: three fillable cells.
const solution = [
  ['A', 'B'],
  ['C', '.'],
];

function row(gid: string, type: string, params: any) {
  return {gid, event_type: type, event_payload: {type, params}};
}

function cell(gid: string, r: number, c: number, value: string) {
  return row(gid, 'updateCell', {cell: {r, c}, value});
}

beforeEach(() => resetPoolMocks());

describe('computeGamesProgress', () => {
  it('reads the board from a full create event', async () => {
    const grid = makeGrid(solution, {}).toArray();
    pool.query.mockResolvedValueOnce({
      rows: [row('g1', 'create', {pid: 'p1', game: {grid, solution}}), cell('g1', 0, 0, 'A')],
    });

    expect((await computeGamesProgress(['g1'])).get('g1')).toBe(33);
    expect(pool.query).toHaveBeenCalledTimes(1);
  });

  it('builds the board from the puzzle for slim create events, one query for all pids', async () => {
    pool.query
      .mockResolvedValueOnce({
        rows: [
          row('g1', 'create', {pid: 'p1'}),
          cell('g1', 0, 0, 'A'),
          cell('g1', 0, 1, 'B'),
          row('g2', 'create', {pid: 'p1'}),
          cell('g2', 1, 0, 'C'),
        ],
      })
      .mockResolvedValueOnce({rows: [{pid: 'p1', solution, images: null}]});

    const progress = await computeGamesProgress(['g1', 'g2']);

    expect(progress.get('g1')).toBe(67);
    // g1's moves must not leak into g2 through a shared board.
    expect(progress.get('g2')).toBe(33);
    expect(pool.query).toHaveBeenCalledTimes(2);
    expect(pool.query.mock.calls[1][1]).toEqual([['p1']]);
  });

  it('reports 0 when a slim create event points at a deleted puzzle', async () => {
    pool.query
      .mockResolvedValueOnce({rows: [row('g1', 'create', {pid: 'gone'}), cell('g1', 0, 0, 'A')]})
      .mockResolvedValueOnce({rows: []});

    expect((await computeGamesProgress(['g1'])).get('g1')).toBe(0);
  });

  it('ignores coordinates that are not in-range integer indices', async () => {
    const grid = makeGrid(solution, {}).toArray();
    const mapBefore = Array.prototype.map;
    const bad = [
      {r: '__proto__', c: 'map'},
      {r: 'constructor', c: 'prototype'},
      {r: 0, c: '__proto__'},
      {r: -1, c: 0},
      {r: 0.5, c: 0},
      {r: 0, c: 5},
      {r: '0', c: '0'},
    ];
    pool.query.mockResolvedValueOnce({
      rows: [
        row('g1', 'create', {pid: 'p1', game: {grid, solution}}),
        ...bad.map(({r, c}) => row('g1', 'updateCell', {cell: {r, c}, value: 'X'})),
        row('g1', 'reveal', {scope: [...bad, null]}),
        row('g1', 'reset', {scope: [...bad, null]}),
        row('g1', 'reveal', {scope: 'not-an-array'}),
      ],
    });

    expect((await computeGamesProgress(['g1'])).get('g1')).toBe(0);
    expect(Array.prototype.map).toBe(mapBefore);
    expect(Object.prototype.hasOwnProperty.call(Array.prototype, 'value')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(Object.prototype, 'value')).toBe(false);
  });
});
