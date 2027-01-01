/** Teams for the Data API. */
import { db } from '../../config/database';
import { getGameRatings, ratingGame } from '../gameRatings';
import { absoluteUrl, notFound, rosterIds, skillLevel } from './format';
import { readPlayers } from './matchFacts';
import { avatarOf, playerUrl } from './matchViews';

interface TeamRow {
  id: string;
  name: string;
  tag: string | null;
  players: string;
  game: string | null;
  logo_updated_at: number | null;
  banner_updated_at: number | null;
  captain: string | null;
}

export const teamUrl = (origin: string, id: string) => `${origin}/team/${encodeURIComponent(id)}`;

const fileUrl = (origin: string, id: string, file: 'logo' | 'banner', at: number | null) =>
  at ? `${origin}/api/team-directory/${encodeURIComponent(id)}/${file}?v=${at}` : '';

const SELECT = `SELECT t.id, t.name, t.tag, t.players, t.game, t.logo_updated_at, t.banner_updated_at,
    (SELECT p.id FROM team_members tm JOIN players p ON p.uid = tm.account_uid
      WHERE tm.team_id = t.id AND tm.role = 'captain' ORDER BY tm.created_at LIMIT 1) AS captain
  FROM teams t`;

async function viewsOf(rows: TeamRow[], origin: string) {
  const ids = [...new Set(rows.flatMap((t) => rosterIds(t.players)))];
  const players = await readPlayers(ids);
  const ratings = new Map<string, Awaited<ReturnType<typeof getGameRatings>>>();
  for (const game of new Set(rows.map((t) => ratingGame(t.game)))) {
    ratings.set(game, await getGameRatings(ids, game));
  }
  return rows.map((team) => {
    const game = ratingGame(team.game);
    const roster = rosterIds(team.players);
    const captain = team.captain && roster.includes(team.captain) ? team.captain : null;
    return {
      team_id: team.id,
      nickname: team.tag ?? team.name,
      name: team.name,
      avatar: fileUrl(origin, team.id, 'logo', team.logo_updated_at),
      cover_image: fileUrl(origin, team.id, 'banner', team.banner_updated_at),
      game,
      team_type: '',
      members: roster.map((id) => {
        const player = players.get(id);
        const banned = player?.banned_at != null;
        const rating = ratings.get(game)?.get(id);
        return {
          user_id: id,
          nickname: player?.name ?? id,
          avatar: avatarOf(origin, { id, avatar: player?.avatar_url ?? null, banned }),
          country: '',
          membership_type: '',
          memberships: [],
          skill_level: rating && !banned ? skillLevel(rating.elo) : 0,
          faceit_url: playerUrl(origin, id),
        };
      }),
      leader: captain ?? roster.at(0) ?? '',
      chat_room_id: '',
      description: '',
      website: '',
      facebook: '',
      twitter: '',
      youtube: '',
      faceit_url: teamUrl(origin, team.id),
      auto_tournament: { tag: team.tag },
    };
  });
}

/** Teams by id, in the order asked for; the ones that are gone are left out. */
export async function teamsById(ids: string[], origin: string) {
  if (ids.length === 0) return [];
  const rows = await db.queryAsync<TeamRow>(`${SELECT} WHERE t.id = ANY(?::text[])`, [ids]);
  const views = new Map((await viewsOf(rows, origin)).map((t) => [t.team_id, t]));
  return ids.flatMap((id) => views.get(id) ?? []);
}

export async function requireTeam(id: string, origin: string) {
  const team = (await teamsById([id], origin)).at(0);
  if (!team) throw notFound('The team');
  return team;
}

/** A team in a search result. */
export function teamHit(
  origin: string,
  team: { id: string; name: string; game: string | null; logo_updated_at: number | null }
) {
  return {
    team_id: team.id,
    name: team.name,
    avatar: absoluteUrl(origin, fileUrl('', team.id, 'logo', team.logo_updated_at)),
    game: ratingGame(team.game),
    chat_room_id: '',
    faceit_url: teamUrl(origin, team.id),
    verified: false,
  };
}
