import { db } from '../config/database';

/**
 * SQL (match alias `m`): a team in it still has an earlier round to play. Round robin and
 * groups seed every pairing up front, so without this a team got every veto at once.
 */
export const WAITS_FOR_EARLIER_MATCH_SQL = `EXISTS (
  SELECT 1 FROM matches e JOIN tournament et ON et.id = e.tournament_id
   WHERE e.tournament_id = m.tournament_id AND et.type IN ('round_robin', 'groups')
     AND e.round < m.round AND e.status <> 'completed'
     AND e.team1_id IS NOT NULL AND e.team2_id IS NOT NULL AND e.team1_id <> e.team2_id
     AND (e.team1_id IN (m.team1_id, m.team2_id) OR e.team2_id IN (m.team1_id, m.team2_id)))`;

export async function waitsForEarlierMatch(slug: string): Promise<boolean> {
  const row = await db.queryOneAsync<{ waits: boolean }>(
    `SELECT ${WAITS_FOR_EARLIER_MATCH_SQL} AS waits FROM matches m WHERE m.slug = ?`,
    [slug]
  );
  return row?.waits === true;
}
