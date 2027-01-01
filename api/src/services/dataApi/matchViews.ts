/** Matches as the Data API answers them (./matchFacts has the reading). */
import {
  absoluteUrl,
  average,
  factionId,
  factionOf,
  matchStatus,
  ORGANIZER_ID,
  REGION,
  SIDES,
  skillLevel,
  winnerFaction,
  winProbability,
  type Side,
} from './format';
import type { MatchFacts, RosterPlayer, SideFacts } from './matchFacts';

const matchUrl = (origin: string, slug: string) => `${origin}/match/${encodeURIComponent(slug)}`;
export const playerUrl = (origin: string, id: string) =>
  `${origin}/player/${encodeURIComponent(id)}`;

/** A banned player shows by name only, as on the site. */
export function avatarOf(
  origin: string,
  player: { id: string; avatar: string | null; banned: boolean }
): string {
  if (player.banned) return '';
  return absoluteUrl(
    origin,
    player.avatar ?? `/api/players/${encodeURIComponent(player.id)}/avatar.svg`
  );
}

export interface Competition {
  competition_id: string;
  competition_name: string;
  competition_type: string;
}

/** What a match was played in: a tournament, matchmaking, or nothing (an admin's own match). */
export function competitionOf(facts: MatchFacts): Competition {
  const { row, tournament, mode, game } = facts;
  if (tournament) {
    return {
      competition_id: String(tournament.id),
      competition_name: tournament.name,
      competition_type: 'championship',
    };
  }
  if (row.source === 'matchmaking') {
    return {
      competition_id: matchmakingId(game, mode ?? '5v5'),
      competition_name: `Matchmaking ${mode ?? '5v5'}`,
      competition_type: 'matchmaking',
    };
  }
  return {
    competition_id: '',
    competition_name: row.played_in ?? '',
    competition_type: row.played_in ? 'championship' : 'custom',
  };
}

export const matchmakingId = (game: string, mode: string) => `${game}-${mode}`;

export function seriesScore(facts: MatchFacts): Record<Side, number> {
  const won = (side: Side) => facts.results.filter((r) => r.winner === side).length;
  const score = { team1: won('team1'), team2: won('team2') };
  // Decided without a map (a walkover, an admin's decision): the winner has it.
  if (facts.winner && score.team1 === score.team2) score[facts.winner] += 1;
  return score;
}

/** When it went live, as near as it is recorded: the time the match was put on its server. */
const startedAt = (facts: MatchFacts): number =>
  Number(facts.row.loaded_at ?? facts.tournament?.startedAt ?? facts.row.created_at ?? 0);

const sizeOf = (facts: MatchFacts) =>
  Math.max(1, ...SIDES.map((side) => facts.sides[side].roster.length));

function rosterView(origin: string, p: RosterPlayer) {
  return {
    player_id: p.id,
    nickname: p.name,
    avatar: avatarOf(origin, p),
    membership: '',
    game_player_id: p.id,
    game_player_name: p.name,
    game_skill_level: p.known && !p.banned ? skillLevel(p.elo) : 0,
    anticheat_required: false,
    auto_tournament: {
      rating: p.known && !p.banned ? p.elo : null,
      rating_change: p.banned ? null : p.eloChange,
    },
  };
}

function teamView(origin: string, facts: MatchFacts, side: Side, chance: number | null) {
  const team: SideFacts = facts.sides[side];
  const rated = team.roster.filter((p) => p.known);
  const levels = rated.map((p) => skillLevel(p.elo));
  return {
    faction_id: factionId(facts.row.slug, side, team.teamId),
    leader: team.leader,
    avatar: absoluteUrl(origin, team.logo),
    name: team.name,
    type: '',
    substituted: false,
    substitutes: [],
    roster: team.roster.map((p) => rosterView(origin, p)),
    stats: {
      winProbability: chance,
      rating: Math.round(average(rated.map((p) => p.elo))),
      skillLevel: {
        average: Math.round(average(levels)),
        range: {
          min: levels.length ? Math.min(...levels) : 0,
          max: levels.length ? Math.max(...levels) : 0,
        },
      },
    },
    auto_tournament: { team_id: team.teamId, tag: team.tag },
  };
}

/** The map vote: the maps to choose from, and the ones picked so far in the order they are played. */
function votingView(facts: MatchFacts) {
  const maps = [...new Set([...(facts.vote?.maps ?? []), ...facts.maps])];
  if (maps.length === 0) return {};
  return {
    voted_entity_types: ['map'],
    map: {
      entities: maps.map((id) => ({ guid: id, game_map_id: id, class_name: id, name: id })),
      pick: facts.maps,
    },
  };
}

function mapsView(facts: MatchFacts) {
  return Array.from({ length: facts.bestOf }, (_, number) => {
    const result = facts.results.find((r) => r.number === number);
    const playing = facts.live?.mapNumber === number && !result;
    const done = result
      ? { team1: result.team1, team2: result.team2 }
      : { team1: facts.live?.team1Score ?? 0, team2: facts.live?.team2Score ?? 0 };
    let status: 'finished' | 'live' | 'upcoming' = 'upcoming';
    if (result) status = 'finished';
    else if (playing) status = 'live';
    return {
      number: number + 1,
      name: result?.name ?? facts.maps.at(number) ?? null,
      status,
      score: status === 'upcoming' ? null : { faction1: done.team1, faction2: done.team2 },
      winner: winnerFaction(result?.winner ?? null),
    };
    // A series that ended early never played its last maps.
  }).filter((m) => m.status !== 'upcoming' || facts.row.status !== 'completed');
}

export function matchView(facts: MatchFacts, origin: string) {
  const { row } = facts;
  const score = seriesScore(facts);
  const chance = winProbability(
    facts.sides.team1.roster.filter((p) => p.known),
    facts.sides.team2.roster.filter((p) => p.known)
  );
  const live = facts.live;
  const over = row.status === 'completed';
  return {
    match_id: row.slug,
    version: 1,
    game: facts.game,
    region: REGION,
    ...competitionOf(facts),
    organizer_id: ORGANIZER_ID,
    teams: {
      faction1: teamView(origin, facts, 'team1', chance?.team1 ?? null),
      faction2: teamView(origin, facts, 'team2', chance?.team2 ?? null),
    },
    voting: votingView(facts),
    calculate_elo: facts.sides.team1.teamId !== null || row.source === 'matchmaking',
    configured_at: Number(row.loaded_at ?? 0),
    started_at: ['live', 'completed'].includes(row.status) ? startedAt(facts) : 0,
    finished_at: Number(row.completed_at ?? 0),
    scheduled_at: Number(row.starts_at ?? 0),
    broadcast_start_time: 0,
    broadcast_start_time_label: '',
    demo_url: over
      ? facts.results
          .filter((r) => r.hasDemo)
          .map((r) => `${origin}/api/demos/${encodeURIComponent(row.slug)}/download/${r.number}`)
      : [],
    chat_room_id: '',
    best_of: facts.bestOf,
    results: {
      winner: winnerFaction(facts.winner),
      score: { faction1: score.team1, faction2: score.team2 },
    },
    detailed_results: facts.results.map((r) => ({
      asc_score: false,
      winner: winnerFaction(r.winner),
      factions: { faction1: { score: r.team1 }, faction2: { score: r.team2 } },
    })),
    instances: [],
    status: matchStatus(row.status, facts.vote?.status === 'in_progress'),
    round: row.round,
    group: 1,
    faceit_url: matchUrl(origin, row.slug),
    auto_tournament: {
      id: row.id,
      status: row.status,
      tournament_id: row.tournament_id ?? null,
      round: row.round,
      match_number: row.match_number,
      bracket: row.bracket ?? null,
      maps: mapsView(facts),
      banned_maps: facts.vote?.banned ?? [],
      live: live
        ? {
            map_number: live.mapNumber + 1,
            map: live.mapName ?? row.current_map ?? null,
            phase: live.status,
            round: live.roundNumber,
            score: { faction1: live.team1Score, faction2: live.team2Score },
          }
        : null,
    },
  };
}

/** One match in a player's history. */
export function historyView(facts: MatchFacts, origin: string) {
  const { row } = facts;
  const score = seriesScore(facts);
  const size = sizeOf(facts);
  const team = (side: Side) => ({
    team_id: factionId(row.slug, side, facts.sides[side].teamId),
    nickname: facts.sides[side].name,
    avatar: absoluteUrl(origin, facts.sides[side].logo),
    type: '',
    players: facts.sides[side].roster.map((p) => ({
      player_id: p.id,
      nickname: p.name,
      avatar: avatarOf(origin, p),
      skill_level: p.known && !p.banned ? skillLevel(p.elo) : 0,
      game_player_id: p.id,
      game_player_name: p.name,
      faceit_url: playerUrl(origin, p.id),
    })),
  });
  return {
    match_id: row.slug,
    game_id: facts.game,
    region: REGION,
    match_type: facts.mode ?? '',
    game_mode: facts.mode ?? `${size}v${size}`,
    max_players: size * 2,
    teams_size: size,
    teams: { faction1: team('team1'), faction2: team('team2') },
    playing_players: SIDES.flatMap((side) => facts.sides[side].roster.map((p) => p.id)),
    ...competitionOf(facts),
    organizer_id: ORGANIZER_ID,
    status: matchStatus(row.status, false).toLowerCase(),
    started_at: startedAt(facts),
    finished_at: Number(row.completed_at ?? 0),
    results: {
      winner: winnerFaction(facts.winner),
      score: { [factionOf('team1')]: score.team1, [factionOf('team2')]: score.team2 },
    },
    faceit_url: matchUrl(origin, row.slug),
  };
}
