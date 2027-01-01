import { test, expect } from '@playwright/test';
import {
  errorBody,
  factionId,
  matchStatus,
  paged,
  pageOf,
  rosterIds,
  skillLevel,
  statusesOfType,
  tournamentStatusesOfType,
  winnerFaction,
  winProbability,
} from '../../api/src/services/dataApi/format';
import {
  mapLabel,
  ownStats,
  playerStats,
  recordStats,
  totalStats,
  winStreaks,
  type StatLine,
} from '../../api/src/services/dataApi/statLabels';

/**
 * The pure part of the Data API (api/src/services/dataApi): paging, statuses,
 * levels, win chances and the names of the statistics.
 *
 * @tag api
 */

const TAGS = { tag: ['@api'] };

const line = (metrics: Record<string, number>, over: Partial<StatLine> = {}): StatLine => ({
  matchSlug: 'm1',
  mapNumber: 0,
  mapName: 'de_mirage',
  playerId: '76561190000000001',
  team: 'team1',
  metrics,
  ...over,
});

test('paging: defaults, the most a call gives, and bad values', TAGS, () => {
  expect(pageOf({})).toEqual({ offset: 0, limit: 20 });
  expect(pageOf({ offset: '5', limit: '500' })).toEqual({ offset: 5, limit: 100 });
  expect(pageOf({ limit: '80' }, 50)).toEqual({ offset: 0, limit: 50 });
  for (const query of [{ limit: '0' }, { limit: '-1' }, { offset: 'x' }, { offset: '1.5' }]) {
    expect(() => pageOf(query)).toThrow(/must be/);
  }
  expect(paged([1, 2, 3, 4], { offset: 1, limit: 2 })).toEqual({ items: [2, 3], start: 1, end: 3 });
  expect(paged([1], { offset: 5, limit: 2 })).toEqual({ items: [], start: 5, end: 5 });
});

test('statuses, in both directions', TAGS, () => {
  expect(matchStatus('pending', false)).toBe('SCHEDULED');
  expect(matchStatus('pending', true)).toBe('VOTING');
  expect(matchStatus('ready', false)).toBe('CONFIGURING');
  expect(matchStatus('loaded', false)).toBe('READY');
  expect(matchStatus('live', false)).toBe('ONGOING');
  expect(matchStatus('completed', false)).toBe('FINISHED');
  expect(matchStatus('cancelled', false)).toBe('CANCELLED');
  expect(matchStatus('needs_decision', false)).toBe('MANUAL_RESULT');
  expect(statusesOfType(undefined)).toBeNull();
  expect(statusesOfType('ongoing')).toContain('live');
  expect(tournamentStatusesOfType('past')).toEqual(['completed', 'cancelled']);
  expect(() => statusesOfType('later')).toThrow(/type must be/);
});

test('levels go from 1 to 10, on both rating scales', TAGS, () => {
  expect([0, 500, 501, 1000, 1500, 2000, 2001, 3500].map(skillLevel)).toEqual([
    1, 1, 2, 4, 7, 9, 10, 10,
  ]);
  expect([6000, 15000, 30000].map(skillLevel)).toEqual([3, 6, 10]);
});

test('win chances add up to 1 and follow the ratings', TAGS, () => {
  const even = winProbability([{ mu: 25, sigma: 8 }], [{ mu: 25, sigma: 8 }]);
  expect(even).toEqual({ team1: 0.5, team2: 0.5 });
  const better = winProbability([{ mu: 30, sigma: 3 }], [{ mu: 25, sigma: 3 }]);
  expect(better?.team1).toBeGreaterThan(0.6);
  expect((better?.team1 ?? 0) + (better?.team2 ?? 0)).toBeCloseTo(1);
  expect(winProbability([], [{ mu: 25, sigma: 8 }])).toBeNull();
});

test('sides, rosters and errors', TAGS, () => {
  expect(winnerFaction('team2')).toBe('faction2');
  expect(winnerFaction(null)).toBe('');
  expect(factionId('m1', 'team1', null)).toBe('m1:team1');
  expect(factionId('m1', 'team1', 'alpha')).toBe('alpha');
  expect(rosterIds('[{"steamId":"1"},{"name":"x"},{"steamId":"2"}]')).toEqual(['1', '2']);
  expect(rosterIds('broken')).toEqual([]);
  expect(errorBody(404, 'The match was not found')).toEqual({
    message: 'The match was not found',
    errors: [
      {
        message: 'The match was not found',
        code: 'err_not_found',
        http_status: 404,
        parameters: [],
      },
    ],
  });
});

test('a player line: what was recorded, and nothing else', TAGS, () => {
  const full = line({
    kills: 20,
    deaths: 10,
    headshots: 8,
    damage: 1800,
    rounds_played: 20,
    kast_rounds: 14,
    entry_kills: 3,
    entry_deaths: 1,
  });
  expect(playerStats(full, true)).toEqual({
    Result: '1',
    Kills: '20',
    Deaths: '10',
    Headshots: '8',
    Damage: '1800',
    'First Kills': '3',
    'Entry Count': '4',
    'Entry Wins': '3',
    'K/D Ratio': '2',
    'Headshots %': '40',
    'K/R Ratio': '1',
    ADR: '90',
  });
  expect(ownStats(full)).toEqual({ rating: null, kast: 70, clutches_won: null, rounds_played: 20 });
  expect(playerStats(line({}), null)).toEqual({ Result: '0' });
});

test('totals, averages and the record', TAGS, () => {
  const stats = totalStats([
    line({ kills: 20, deaths: 10, headshots: 10 }),
    line({ kills: 10, deaths: 10, headshots: 1 }, { mapNumber: 1 }),
  ]);
  expect(stats).toMatchObject({
    Kills: '30',
    'Total Headshots': '11',
    'Average Kills': '15',
    'K/D Ratio': '1.5',
    'Average K/D Ratio': '1.5',
    'Headshots %': '37',
    'Average Headshots %': '30',
  });
  expect(totalStats([])).toEqual({});
  expect(winStreaks([true, true, false, true, true, true])).toEqual({ current: 2, longest: 3 });
  expect(winStreaks([])).toEqual({ current: 0, longest: 0 });
  expect(recordStats([true, false, true])).toEqual({
    Matches: '3',
    Wins: '2',
    'Win Rate %': '67',
    'Current Win Streak': '1',
    'Longest Win Streak': '1',
    'Recent Results': ['1', '0', '1'],
  });
  expect(mapLabel('de_dust2')).toBe('Dust2');
});
