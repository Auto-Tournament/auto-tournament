import { test, expect } from '@playwright/test';
import {
  roundStops,
  idleRecorderCount,
  parseClipIds,
  parseClipStarts,
  parseMarkers,
  nextPlayer,
  loadedMapOf,
  pickMoments,
  isDuel,
  pickSeriesClips,
  playersPerRecorder,
  recorderBusy,
  seriesReelReady,
  reelReady,
  pickMapClips,
  type Moment,
  stageLabel,
} from '../../api/src/integrations/cs2/demos/highlights';
import { pickTournamentReel } from '../../api/src/integrations/cs2/demos/highlightViews';
import { bigPlaysOnly, withinBudget } from '../../api/src/integrations/cs2/demos/highlightPolicy';
import { MM_CLIPS, oneOf } from '../../api/src/services/highlights/settings';

/**
 * The highlight picker (api/src/integrations/cs2/demos/highlights.ts) on
 * hand-made kills: no server needed.
 */
const A = '76561198000000001'; // CT
const A2 = '76561198000000002'; // CT
const B1 = '76561198000000003'; // T
const B2 = '76561198000000004'; // T
const B3 = '76561198000000005'; // T
const B4 = '76561198000000006'; // T

const kill = (
  tick: number,
  attacker: string,
  victim: string,
  extra: Record<string, unknown> = {}
) => ({
  tick,
  round: 1,
  attacker,
  victim,
  attackerSide: attacker === A || attacker === A2 ? 'CT' : 'T',
  victimSide: victim === A || victim === A2 ? 'CT' : 'T',
  weapon: 'AK-47',
  ...extra,
});

const rounds = [{ number: 1, startTick: 0, endTick: 20000, winner: 'CT', reason: 't_killed' }];

test.describe('Highlight moments', () => {
  test(
    'a no-scope, blind or in-air kill scores higher, as CS2 marks them',
    { tag: ['@api'] },
    () => {
      const plain = pickMoments({ kills: [kill(1000, A, B1), kill(1100, A, B2)], rounds } as never);
      const marked = pickMoments({
        kills: [
          kill(1000, A, B1, { noScope: true }),
          kill(1100, A, B2, { attackerBlind: true, inAir: true }),
        ],
        rounds,
      } as never);
      expect(marked[0]!.score - plain[0]!.score).toBe(15 + 20 + 10);
    }
  );

  test('a one-tap scores, a headshot after a missed bullet does not', { tag: ['@api'] }, () => {
    const plain = pickMoments({ kills: [kill(1000, A, B1), kill(1100, A, B2)], rounds } as never);
    const tapped = pickMoments({
      kills: [kill(1000, A, B1, { oneTap: true }), kill(1100, A, B2)],
      rounds,
    } as never);
    expect(tapped[0]!.score - plain[0]!.score).toBe(10);
  });

  test('a flick, a snap shot and a collateral score as flair', { tag: ['@api'] }, () => {
    const plain = pickMoments({ kills: [kill(1000, A, B1), kill(1100, A, B2)], rounds } as never);
    const flair = pickMoments({
      kills: [
        kill(1000, A, B1, { flick: true, snap: true }),
        kill(1100, A, B2, { collateral: true }),
      ],
      rounds,
    } as never);
    expect(flair[0]!.score - plain[0]!.score).toBe(10 + 5 + 15);
  });

  test('a quick-scope and a denied defuse score as flair', { tag: ['@api'] }, () => {
    const plain = pickMoments({ kills: [kill(1000, A, B1), kill(1100, A, B2)], rounds } as never);
    const flair = pickMoments({
      kills: [kill(1000, A, B1, { quickScope: true }), kill(1100, A, B2, { victimDefusing: true })],
      rounds,
    } as never);
    expect(flair[0]!.score - plain[0]!.score).toBe(10 + 10);
  });

  test('kills on bots make no moment', { tag: ['@api'] }, () => {
    const bot = { victimBot: true };
    const kills = [
      kill(1000, A, 'bot:Hugg', bot),
      kill(1100, A, 'bot:Kask', bot),
      kill(1200, A, 'bot:Sarge', bot),
    ];
    expect(pickMoments({ kills, rounds } as never)).toHaveLength(0);
  });

  test('a triple kill is a moment; a lone kill is not', { tag: ['@api'] }, () => {
    const kills = [
      kill(500, A2, B4),
      kill(1000, A, B1, { headshot: true }),
      kill(1100, A, B2),
      kill(1200, A, B3),
    ];
    const moments = pickMoments({ kills, rounds } as never);
    expect(moments).toHaveLength(1);
    expect(moments[0]).toMatchObject({
      playerId: A,
      kind: '3k',
      slowmoTick: 1200,
      killTicks: [1000, 1100, 1200],
    });
    // 3 s before the first kill, 1.5 s after the last.
    expect(moments[0]!.startTick).toBe(1000 - 192);
    expect(moments[0]!.endTick).toBe(1200 + 96);
  });

  test(
    'in a 1v1, headshot opening kills are moments; a plain kill is not',
    { tag: ['@api'] },
    () => {
      const duelRounds = [1, 2, 3].map((n) => ({
        number: n,
        startTick: (n - 1) * 5000,
        endTick: n * 5000 - 1,
        winner: 'CT',
        reason: 't_killed',
      }));
      const kills = [
        { ...kill(1000, A, B1, { headshot: true, opening: true }), round: 1 },
        { ...kill(6000, A, B1, { opening: true }), round: 2 },
        { ...kill(11000, B1, A, { headshot: true, opening: true }), round: 3 },
      ];
      expect(isDuel(kills)).toBe(true);
      const moments = pickMoments({ kills, rounds: duelRounds } as never);
      expect(moments.map((m) => [m.playerId, m.round])).toEqual(
        expect.arrayContaining([
          [A, 1],
          [B1, 3],
        ])
      );
      expect(moments).toHaveLength(2);
      // The same kill in a 5v5 stays below the bar.
      expect(isDuel([...kills, kill(500, A2, B4)])).toBe(false);
    }
  );

  test(
    'a round-ending kill keeps its tail: the clip runs into the time after the round',
    { tag: ['@api'] },
    () => {
      // The third kill ends the round at its tick; the next round starts 7 s later.
      const ending = [
        { number: 1, startTick: 0, endTick: 1200, winner: 'CT', reason: 't_killed' },
        { number: 2, startTick: 1200 + 7 * 64, endTick: 9000, winner: 'T', reason: 'ct_killed' },
      ];
      const run = [1000, 1100, 1200].map((tick, i) => ({
        tick,
        round: 1,
        attacker: 'p1',
        attackerSide: 'CT',
        victim: `v${i}`,
        victimSide: 'T',
        weapon: 'AK-47',
        headshot: true,
      }));
      const moments = pickMoments({ kills: run, rounds: ending } as never);
      expect(moments[0]!.endTick).toBe(1200 + 96);
      expect(roundStops(ending).get(1)).toBe(1200 + 7 * 64);
    }
  );

  test(
    'a kill after the round was decided joins no multi-kill, of its round or the next',
    { tag: ['@api'] },
    () => {
      // As the analyzer sends it: startTick is the previous round's end; the bomb ended round 1.
      const late = [
        {
          number: 1,
          startTick: 30000,
          endTick: 35316,
          officialEndTick: 35764,
          winner: 'CT',
          reason: 'bomb_exploded',
        },
        { number: 2, startTick: 35316, endTick: 40500, winner: 'CT', reason: 't_killed' },
      ];
      const kills = [
        kill(34000, A2, B4),
        kill(35000, A, B2),
        kill(35682, A, B1, { afterRound: true }),
        kill(38151, A, B1, { round: 2 }),
        kill(39975, A, B2, { round: 2 }),
      ];
      const moments = pickMoments({ kills, rounds: late } as never);
      expect(moments.map((m) => [m.round, m.killTicks])).toEqual([[2, [38151, 39975]]]);
    }
  );

  test(
    'a funny kill after the round keeps its tail: the clip may run to the next round',
    { tag: ['@api'] },
    () => {
      const late = [
        {
          number: 1,
          startTick: 0,
          endTick: 2000,
          officialEndTick: 2448,
          winner: 'T',
          reason: 'bomb_exploded',
        },
        { number: 2, startTick: 2000, endTick: 9000, winner: 'CT', reason: 't_killed' },
      ];
      expect(roundStops(late).get(1)).toBe(2448);
      // 5.3 s after the round's end: past the 5 s that a round without a known start gets.
      const kills = [
        kill(500, A2, B2),
        kill(2340, A, B1, { afterRound: true, weapon: 'Knife' }),
        kill(5000, A2, B2, { round: 2 }),
      ];
      const [funny] = pickMoments({ kills, rounds: late } as never);
      expect(funny).toMatchObject({
        kind: 'funny',
        round: 1,
        slowmoTick: 2340,
        endTick: 2340 + 96,
      });
    }
  );

  test('the last of a side alive winning against two scores as a clutch', { tag: ['@api'] }, () => {
    const kills = [kill(500, B1, A2), kill(2000, A, B1), kill(2400, A, B2)];
    const moments = pickMoments({ kills, rounds } as never);
    expect(moments[0]).toMatchObject({ playerId: A, kind: '2k' });
    expect(moments[0]!.title).toContain('clutch');
    expect(moments[0]!.score).toBeGreaterThan(20 + 25 + 80 - 1);
  });

  test('the last one alive does not clutch a round their side lost', { tag: ['@api'] }, () => {
    const kills = [kill(500, B1, A2), kill(2000, A, B1), kill(2400, A, B2)];
    const lost = [{ ...rounds[0], winner: 'T' }];
    expect(pickMoments({ kills, rounds: lost } as never)[0]!.title).not.toContain('clutch');
  });

  test('kills far apart in one round are still one moment', { tag: ['@api'] }, () => {
    // A 4K over 20 s (as d1Ledez's on Dust2): 11 s between two of the kills.
    const kills = [kill(5316, A, B1), kill(6022, A, B2), kill(6612, A, B3), kill(6627, A, B4)];
    const moments = pickMoments({ kills, rounds } as never);
    expect(moments).toHaveLength(1);
    expect(moments[0]).toMatchObject({
      kind: '4k',
      killTicks: [5316, 6022, 6612, 6627],
      slowmoTick: 6627,
    });
    expect(moments[0]!.startTick).toBe(5316 - 192);
  });

  test('a team kill with a grenade and dying to your own are funny', { tag: ['@api'] }, () => {
    const moments = pickMoments({
      kills: [
        kill(1000, A, A2, { weapon: 'HE Grenade' }),
        {
          tick: 3000,
          round: 1,
          attacker: null,
          victim: B1,
          attackerSide: null,
          victimSide: 'T',
          weapon: 'Molotov',
        },
        kill(5000, A, B2, { weapon: 'Decoy Grenade' }),
        // A plain team kill with a gun is not.
        kill(7000, B3, B4),
      ] as never,
      rounds: rounds as never,
    });
    const funny = moments.filter((m) => m.kind === 'funny');
    expect(funny.map((m) => [m.playerId, m.title])).toEqual([
      [A, 'Team kill · HE Grenade · round 1'],
      [B1, 'Own grenade · Molotov · round 1'],
      [A, 'Decoy Grenade to the face · round 1'],
    ]);
    expect(funny.every((m) => m.score >= 30 && m.killTicks.length === 1)).toBe(true);
    // Two per player at most.
    const more = pickMoments({
      kills: [1000, 2000, 3000].map((t) => kill(t, A, A2, { weapon: 'Molotov' })) as never,
      rounds: rounds as never,
    });
    expect(more.filter((m) => m.kind === 'funny')).toHaveLength(2);
  });

  test('the recorder headers are checked', { tag: ['@api'] }, () => {
    expect(parseMarkers('{"duration":12.345,"kills":[1,3.333],"slowmo":[3.3,9]}')).toEqual({
      duration: 12.35,
      kills: [1, 3.33],
      slowmo: [3.3, 9],
    });
    expect(parseMarkers('{"duration":-1,"kills":[]}')).toBeNull();
    expect(parseMarkers('not json')).toBeNull();
    expect(parseClipIds('4,7,12')).toEqual([4, 7, 12]);
    expect(parseClipIds('4,x')).toBeNull();
    expect(parseClipIds(undefined)).toBeNull();
  });

  test('the tournament reel builds up to its best play', { tag: ['@api'] }, () => {
    const c = (id: number, playerId: string, kind: string, score: number, clutch = false) => ({
      id,
      playerId,
      kind,
      score,
      clutch,
    });
    const ids = pickTournamentReel([
      c(1, 'p1', 'ace', 400),
      c(2, 'p2', '4k', 200),
      c(3, 'p2', '3k', 120, true),
      c(5, 'p4', 'funny', 35),
      c(6, 'p5', '2k', 40),
    ]);
    // Smallest first, the best play last; funny moments are no play.
    expect(ids).toEqual([6, 3, 2, 1]);
    // No player more than twice.
    const many = pickTournamentReel(
      Array.from({ length: 10 }, (_, i) => c(100 + i, 'same', '3k', 100 + i))
    );
    expect(many).toHaveLength(2);
    // At least one of each kind there is, even when the rest score higher.
    const kinds = pickTournamentReel([
      ...Array.from({ length: 20 }, (_, i) => c(200 + i, `p${i}`, '3k', 150 + i)),
      c(301, 'q2', 'funny', 35),
      c(302, 'q3', '2k', 60, true),
    ]);
    expect(kinds).toContain(302);
    expect(kinds).not.toContain(301);
  });

  test('the tournament reel follows its size settings', { tag: ['@api'] }, () => {
    const c = (id: number, playerId: string, score: number) => ({
      id,
      playerId,
      kind: '3k',
      score,
      clutch: false,
    });
    const many = Array.from({ length: 30 }, (_, i) => c(i + 1, `p${i % 10}`, 100 + i));
    expect(pickTournamentReel(many, 8, 1)).toHaveLength(8);
    expect(new Set(pickTournamentReel(many, 8, 1).map((id) => many[id - 1].playerId)).size).toBe(8);
    expect(pickTournamentReel(many, 30, 3)).toHaveLength(30);
  });

  test('a series reel: the best plays of every map, in the order played', { tag: ['@api'] }, () => {
    const c = (playerId: string, score: number, mapNumber: number, at: number) => ({
      playerId,
      score,
      mapNumber,
      at,
    });
    const clips = [
      c('donk', 300, 3, 900),
      c('donk', 250, 0, 100),
      c('donk', 240, 1, 500),
      c('sh1ro', 200, 1, 200),
      c('zont1x', 180, 0, 700),
      c('xfl0ud', 150, 2, 300),
    ];
    const picked = pickSeriesClips(clips, 4, 2);
    // donk twice at most, the best four in all, map by map.
    expect(picked.map((p) => [p.playerId, p.mapNumber])).toEqual([
      ['donk', 0],
      ['zont1x', 0],
      ['sh1ro', 1],
      ['donk', 3],
    ]);
    expect(pickSeriesClips(clips, 16, 1)).toHaveLength(4);
  });
});

test(
  'idle recorders split a map: an even share of its players each, rounded up',
  { tag: ['@api'] },
  () => {
    expect(playersPerRecorder(10, 1)).toBe(10);
    expect(playersPerRecorder(10, 3)).toBe(4);
    expect(playersPerRecorder(10, 6)).toBe(2);
    expect(playersPerRecorder(3, 6)).toBe(1);
    expect(playersPerRecorder(0, 2)).toBe(1);
    // A recorder counts as idle while it polls; one that took a job is busy until it asks again.
    const t0 = 1_000_000;
    expect(idleRecorderCount('rec-a', t0)).toBeGreaterThanOrEqual(1);
    const both = idleRecorderCount('rec-b', t0 + 1000);
    recorderBusy('rec-a');
    expect(idleRecorderCount('rec-b', t0 + 2000)).toBe(both - 1);
    // Silent for longer than the window: gone.
    expect(idleRecorderCount('rec-c', t0 + 200_000)).toBe(1);
  }
);

test(
  'a reel says where each of its clips starts, one per clip, in order',
  { tag: ['@api'] },
  () => {
    expect(parseClipStarts('4.45,14.05,22.1', 3)).toEqual([4.45, 14.05, 22.1]);
    expect(parseClipStarts('4.45,14.05', 3)).toBeNull();
    expect(parseClipStarts('14.05,4.45', 2)).toBeNull();
    expect(parseClipStarts('4.45;14', 2)).toBeNull();
    expect(parseClipStarts(undefined, 1)).toBeNull();
  }
);

test('a clip keeps the kills its crowd reacts to', { tag: ['@api'] }, () => {
  const m = parseMarkers(
    JSON.stringify({
      duration: 11.66,
      kills: [4.76, 9.57],
      slowmo: null,
      reactions: [
        { t: 9.57, score: 8.5 },
        { t: 'x' },
        { t: 11.2, score: 0, aww: true },
        { t: 12, score: 1, aww: 'yes' },
      ],
    })
  );
  expect(m?.reactions).toEqual([
    { t: 9.57, score: 8.5 },
    { t: 11.2, score: 0, aww: true },
    { t: 12, score: 1 },
  ]);
  expect(parseMarkers(JSON.stringify({ duration: 3, kills: [1] }))?.reactions).toBeUndefined();
});

test('a claim is the next player of a map, all their moments', { tag: ['@api'] }, () => {
  const rows = [
    ...[1, 2, 3].map((id) => ({ id, playerId: 'a' })),
    ...[4, 5].map((id) => ({ id, playerId: 'b' })),
  ];
  expect(nextPlayer(rows)).toEqual([1, 2, 3]);
  expect(nextPlayer(rows.slice(3))).toEqual([4, 5]);
  expect(nextPlayer([])).toEqual([]);
});

test("a claim's loaded map is read safely", { tag: ['@api'] }, () => {
  expect(loadedMapOf({ matchSlug: 'm1', mapNumber: 2 })).toEqual({ matchSlug: 'm1', mapNumber: 2 });
  expect(loadedMapOf({ matchSlug: 'm1', mapNumber: '0' })).toEqual({
    matchSlug: 'm1',
    mapNumber: 0,
  });
  expect(loadedMapOf(null)).toBeNull();
  expect(loadedMapOf({ matchSlug: '', mapNumber: 1 })).toBeNull();
  expect(loadedMapOf({ matchSlug: 'm1', mapNumber: -1 })).toBeNull();
  expect(loadedMapOf({ matchSlug: 'm1', mapNumber: 'x' })).toBeNull();
});

test('a reel is made once the clips it takes are recorded', { tag: ['@api'] }, () => {
  // Two players a map, four maps; scores fall by id.
  const c = (id: number, mapNumber: number, playerId: string, done: boolean) => ({
    id,
    playerId,
    score: 100 - id,
    mapNumber,
    at: id,
    done,
  });
  const maps = [0, 1, 2, 3].map((mapNumber) => ({ mapNumber, usable: true }));
  const all = [0, 1, 2, 3].flatMap((m) => [
    c(m * 4 + 1, m, 'a', true),
    c(m * 4 + 2, m, 'b', true),
    c(m * 4 + 3, m, 'a', false), // a's second-best: not in a one-per-player reel
    c(m * 4 + 4, m, 'b', false),
  ]);
  // The series' best two (one a player), both recorded: ready, though more wait.
  expect(seriesReelReady(all, maps, 2, 1)).toBe(true);
  // A pick still waiting holds it back.
  const waiting = all.map((x) => (x.id === 1 ? { ...x, done: false } : x));
  expect(seriesReelReady(waiting, maps, 2, 1)).toBe(false);
  // The EWC final, 2026-10-09: a map whose clips all failed holds it back too.
  expect(seriesReelReady(all, [...maps.slice(1), { mapNumber: 0, usable: false }], 2, 1)).toBe(
    false
  );
  // One map, or one player: no series reel.
  expect(seriesReelReady(all, maps.slice(0, 1), 2, 1)).toBe(false);
  expect(reelReady([c(1, 0, 'a', true)])).toBe(false);
  // A map reel takes each player's best: their other clips may still wait.
  const map0 = all.filter((x) => x.mapNumber === 0);
  expect(pickMapClips(map0, 1).map((x) => x.id)).toEqual([1, 2]);
  expect(reelReady(pickMapClips(map0, 1))).toBe(true);
  expect(reelReady(pickMapClips(map0, 2))).toBe(false);
});

test('a matchmaking match keeps only its best plays, within its budget', { tag: ['@api'] }, () => {
  const m = (score: number, kills: number, kind = `${kills}k`, clutch = false): Moment => ({
    playerId: A,
    kind,
    score,
    round: 1,
    startTick: score,
    endTick: score + 1,
    slowmoTick: score,
    killTicks: Array.from({ length: kills }, (_, i) => i),
    title: '',
    clutch,
  });
  const picks = [
    m(90, 4),
    m(40, 2),
    m(70, 3),
    m(60, 1, 'clutch', true),
    m(30, 0, 'funny'),
    m(50, 2, '2k', true),
  ];
  const budget = { clips: 3, minKills: 3, clutch: true };
  // 3 kills or more, or a clutch; best first; funny moments are no play.
  expect(withinBudget(picks, budget, 0).map((p) => p.score)).toEqual([90, 70, 60]);
  // The match's other maps already have two: room for one.
  expect(withinBudget(picks, budget, 2).map((p) => p.score)).toEqual([90]);
  expect(withinBudget(picks, budget, 5)).toEqual([]);
  // Clutches don't count: only the 3k and 4k.
  expect(withinBudget(picks, { ...budget, clutch: false }, 0).map((p) => p.score)).toEqual([
    90, 70,
  ]);
  // 0 clips: every play that qualifies.
  expect(withinBudget(picks, { clips: 0, minKills: 2, clutch: false }, 9)).toHaveLength(4);
});

test('any other match keeps every big play, and its funny moments', { tag: ['@api'] }, () => {
  const m = (score: number, kills: number, kind = `${kills}k`, clutch = false): Moment => ({
    playerId: A,
    kind,
    score,
    round: 1,
    startTick: score,
    endTick: score + 1,
    slowmoTick: score,
    killTicks: Array.from({ length: kills }, (_, i) => i),
    title: '',
    clutch,
  });
  const picks = [
    m(90, 4),
    m(40, 2),
    m(35, 1, 'flair'),
    m(60, 1, 'clutch', true),
    m(30, 1, 'funny'),
  ];
  // A 2k and a single wallbang are no highlight at 3 kills; the clutch and the funny one stay.
  expect(bigPlaysOnly(picks, { minKills: 3, clutch: true }).map((p) => p.score)).toEqual([
    90, 60, 30,
  ]);
  expect(bigPlaysOnly(picks, { minKills: 2, clutch: false }).map((p) => p.score)).toEqual([
    90, 40, 30,
  ]);
});

test('an unset matchmaking clip count is the default, not "all"', { tag: ['@api'] }, () => {
  expect(oneOf(null, MM_CLIPS, 3)).toBe(3);
  expect(oneOf('', MM_CLIPS, 3)).toBe(3);
  expect(oneOf('0', MM_CLIPS, 3)).toBe(0);
  expect(oneOf('5', MM_CLIPS, 3)).toBe(5);
  expect(oneOf('7', MM_CLIPS, 3)).toBe(3);
});

test('an imported or manual match (round 0) has no stage on its clips', { tag: ['@api'] }, () => {
  expect(stageLabel('single_elimination', null, 0, 3)).toBeNull();
  expect(stageLabel(null, null, 0, null)).toBeNull();
  expect(stageLabel('single_elimination', null, 3, 3)).toBe('Final');
  expect(stageLabel('swiss', null, 2, 5)).toBe('Round 2');
});
