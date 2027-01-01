import { test, expect } from '@playwright/test';
import { botsTookSeats } from '../../api/src/utils/botFill';

/**
 * A match where bots fill the empty seats moves no ratings, like a bot-filled matchmaking game.
 *
 * @tag api
 */

const side = (n: number) => ({
  players: Array.from({ length: n }, (_, i) => ({ steamid: `${i}` })),
});
const config = (a: number, b: number, more: object = {}) => ({
  bot_fill: true,
  players_per_team: 5,
  team1: side(a),
  team2: side(b),
  ...more,
});

test.describe('Bots took seats', () => {
  test('a short side is filled with bots', () => {
    expect(botsTookSeats(config(1, 1))).toBe(true);
    expect(botsTookSeats(config(5, 0))).toBe(true);
    expect(botsTookSeats(config(5, 4))).toBe(true);
    expect(botsTookSeats(JSON.stringify(config(1, 1)))).toBe(true);
  });

  test('two full teams play each other, bot fill or not', () => {
    expect(botsTookSeats(config(5, 5))).toBe(false);
    expect(botsTookSeats(config(6, 5))).toBe(false);
    expect(botsTookSeats(config(2, 2, { players_per_team: 2 }))).toBe(false);
  });

  test('without bot fill a short team is just short', () => {
    expect(botsTookSeats(config(1, 1, { bot_fill: false }))).toBe(false);
    expect(botsTookSeats(config(1, 1, { bot_fill: undefined }))).toBe(false);
  });

  test('players stored by Steam ID count the same', () => {
    const two = { players: { a: 'A', b: 'B' } };
    expect(botsTookSeats(config(0, 0, { players_per_team: 2, team1: two, team2: two }))).toBe(
      false
    );
    expect(botsTookSeats(config(0, 0, { players_per_team: 3, team1: two, team2: two }))).toBe(true);
  });

  test('no config: nothing to go by', () => {
    for (const none of [null, undefined, '', 'not json', '{}'])
      expect(botsTookSeats(none)).toBe(false);
  });
});
