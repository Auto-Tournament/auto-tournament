import { test, expect } from '@playwright/test';
import {
  convertSkill,
  displayRating,
  isTypedRating,
  parseRatingScale,
  seedSkill,
  skillAt,
  type TournamentStanding,
} from '../../api/src/services/matchmaking/ratingScale';
import {
  parseLeaderboardMinGames,
  parseSearchWindow,
  rescaleSearchWindow,
  searchWindow,
} from '../../api/src/services/matchmaking/rules';

/**
 * The scale matchmaking ratings are shown on: standard (1500 for a new
 * player) or CS2 Premier (10,000), and what moves with it.
 *
 * @tag api
 */

const TAGS = { tag: ['@api', '@matchmaking'] };

const standing = (elo: number, over: Partial<TournamentStanding> = {}): TournamentStanding => ({
  ...skillAt(elo, 'standard', 25 / 3),
  elo,
  matchCount: 0,
  startingElo: elo,
  ...over,
});

test('a new player: 1500 on the standard scale, 10,000 on Premier', TAGS, () => {
  expect(parseRatingScale(null)).toBe('standard');
  expect(parseRatingScale('premier')).toBe('premier');
  expect(displayRating(seedSkill(undefined, 'premier'), 'premier')).toBe(10000);
  // Their tournament rating never moved: still a new player.
  expect(displayRating(seedSkill(standing(1500), 'premier'), 'premier')).toBe(10000);
});

test('Premier: a player starts with the rating typed in for them', TAGS, () => {
  for (const elo of [4200, 14200, 28000])
    expect(displayRating(seedSkill(standing(elo), 'premier'), 'premier')).toBe(elo);
  // One that grew from 1500 through matches is not a Premier number.
  const grown = standing(1900, { matchCount: 12, startingElo: 1500 });
  expect(isTypedRating(grown)).toBe(false);
  expect(displayRating(seedSkill(grown, 'premier'), 'premier')).not.toBe(1900);
});

test('Premier: a gap of 1,400 points is 2 mu, whoever typed the numbers', TAGS, () => {
  const a = seedSkill(standing(14200), 'premier');
  const b = seedSkill(standing(12800), 'premier');
  expect(a.sigma).toBe(b.sigma);
  expect(a.mu - b.mu).toBeCloseTo(2, 5);
});

test('switching the scale: a typed number stays, others keep their strength', TAGS, () => {
  const typed = skillAt(14200, 'standard', 6.5);
  expect(displayRating(convertSkill(typed, 'standard', 'premier', true), 'premier')).toBe(14200);
  const a = convertSkill({ mu: 27, sigma: 3 }, 'standard', 'premier', false);
  const b = convertSkill({ mu: 25, sigma: 3 }, 'standard', 'premier', false);
  expect(a.mu - b.mu).toBeCloseTo(2, 5);
  // And back again.
  for (const sigma of [2, 3, 6.5, 8.265, 25 / 3])
    for (const keep of [true, false]) {
      const there = convertSkill({ mu: 27, sigma }, 'standard', 'premier', keep);
      const back = convertSkill(there, 'premier', 'standard', keep);
      expect(back.mu).toBeCloseTo(27, 5);
      expect(back.sigma).toBeCloseTo(sigma, 5);
    }
  // A player who only started: near the start of the other scale.
  const fresh = convertSkill({ mu: 25, sigma: 25 / 3 }, 'standard', 'premier', false);
  expect(Math.abs(displayRating(fresh, 'premier') - 10000)).toBeLessThan(5);
});

test('the search window follows the scale, the same width in skill', TAGS, () => {
  const standard = parseSearchWindow(null);
  const premier = parseSearchWindow(null, 'premier');
  expect(premier.start).toBe(standard.start * 3.5);
  expect(searchWindow(0, premier)).toBeCloseTo(searchWindow(0, standard), 5);
  const own = JSON.stringify({ start: 200, step: 40, cap: 600, uncappedAfterMinutes: null });
  const moved = rescaleSearchWindow(own, 'standard', 'premier');
  expect(JSON.parse(moved!)).toEqual({
    start: 700,
    step: 140,
    cap: 2100,
    uncappedAfterMinutes: null,
  });
  expect(JSON.parse(rescaleSearchWindow(moved, 'premier', 'standard')!)).toEqual(JSON.parse(own));
  expect(rescaleSearchWindow(null, 'standard', 'premier')).toBeNull();
});

test('matches for a place on the leaderboard: the stored setting, else 10', TAGS, () => {
  expect([null, '', '0', '101', '2.5', 'x'].map(parseLeaderboardMinGames)).toEqual(
    Array(6).fill(10)
  );
  expect(parseLeaderboardMinGames('3')).toBe(3);
});
