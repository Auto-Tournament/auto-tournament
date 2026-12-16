/**
 * A veto waits for a free server (Vikunja #444). With more matches ready than
 * servers, every veto used to open at once: all their turn clocks ran, the
 * matches then queued for servers anyway, and players missed their turns.
 *
 * Now a tournament match whose veto has not started opens only when there is
 * a server for it: a Ready Up server free now, or one stopped that the
 * autoscaler starts on demand. Matches that already hold
 * a place count against that: a veto in progress, a finished veto waiting for
 * its server, a match without a veto waiting for one, and vetoes let through
 * here. The rest wait in bracket order (the allocation queue's), with no
 * clock; each opens, and is announced, when its turn comes.
 *
 * Autoscale is not held up by this: its demand counts every match with both
 * teams and no server, whatever its veto (fleet/autoscale/scaler.ts). An
 * instance with no Ready Up server on and nothing to start has no pool to wait
 * for, so its vetoes open as before. An admin acting for a team skips the wait.
 *
 * The state is in memory. After a restart the first pass works it out again;
 * a match let through then is not announced a second time.
 */

import { db } from '../../../config/database';
import { log } from '../../../utils/logger';
import { notHeldSql } from '../../../services/matchHolds';
import { QUEUE_ORDER_SQL } from '../../../core/allocationQueue';
import { WAITS_FOR_EARLIER_MATCH_SQL } from '../../../utils/earlierMatch';
import { setWaitingForServer, waitingForServer } from './serverGateState';

export { vetoWaitsForServer } from './serverGateState';

const REFRESH_MS = 5_000;

/** Vetoes let through here that have not started yet: each holds a server's place. */
const opened = new Set<string>();
let timer: ReturnType<typeof setInterval> | null = null;
let running: Promise<void> | null = null;

/**
 * Of the vetoes waiting in queue order, the ones that may open: as many as
 * there are servers no match has claimed yet.
 */
export function splitByCapacity(
  queue: readonly string[],
  servers: number,
  claimed: number
): { open: string[]; wait: string[] } {
  const free = Math.max(0, servers - claimed);
  return { open: queue.slice(0, free), wait: queue.slice(free) };
}

/**
 * Servers a match could get (free now, or stopped and started on demand), or
 * null when there is no Ready Up pool at all.
 */
async function serverCount(): Promise<number | null> {
  const { cs2Integration } = await import('../index');
  const { cs2ServerPool } = await import('../allocation');
  const [pool, free] = await Promise.all([
    cs2Integration.poolStatus?.({ tournamentId: null }),
    cs2ServerPool.getAvailableServers(),
  ]);
  if (!pool) return null;
  const startable = pool.startableCount ?? 0;
  // Only servers that are on, or that the autoscaler starts, make a pool to wait for:
  // with none (no Ready Up servers, or all of them off or never linked) vetoes open as before.
  if (!pool.resources.some((server) => server.online) && startable === 0) return null;
  return free.length + startable;
}

/**
 * Tournament matches whose veto has not started, both teams in, no server,
 * not held, in queue order (every tournament in progress, oldest first).
 */
async function unstartedVetoes(): Promise<string[]> {
  const rows = await db.queryAsync<{ slug: string }>(
    `SELECT slug FROM (
       SELECT m.* FROM matches m JOIN tournament t ON t.id = m.tournament_id
        WHERE t.status = 'in_progress'
          AND t.type <> 'shuffle'
          AND LOWER(t.format) IN ('bo1', 'bo3', 'bo5')
          AND COALESCE(t.settings::jsonb #>> '{cs2,veto}', 'true') <> 'false'
          AND COALESCE(m.game, 'cs2') = 'cs2'
          AND m.team1_id IS NOT NULL AND m.team2_id IS NOT NULL AND m.team1_id <> m.team2_id
          AND m.status IN ('pending', 'ready')
          AND m.veto_state IS NULL
          AND (m.server_id IS NULL OR m.server_id = '')
          AND ${notHeldSql('m')}
          AND NOT ${WAITS_FOR_EARLIER_MATCH_SQL}
     ) q
     ORDER BY tournament_id, ${QUEUE_ORDER_SQL}`
  );
  return rows.map((r) => r.slug);
}

/**
 * Matches holding a server's place without one yet: a veto under way or done,
 * a match without a veto (status ready), or a veto let through here.
 */
async function claimedCount(letThrough: readonly string[]): Promise<number> {
  const rows = await db.queryAsync<{ slug: string; veto_state: string | null; status: string }>(
    `SELECT m.slug, m.veto_state, m.status FROM matches m
      WHERE COALESCE(m.game, 'cs2') = 'cs2'
        AND m.status IN ('pending', 'ready')
        AND (m.server_id IS NULL OR m.server_id = '')
        AND m.team1_id IS NOT NULL AND m.team2_id IS NOT NULL AND m.team1_id <> m.team2_id
        AND ${notHeldSql('m')}
        AND (m.veto_state IS NOT NULL OR m.status = 'ready' OR m.source = 'matchmaking'
             OR m.slug = ANY(?))`,
    [letThrough]
  );
  return rows.length;
}

async function refreshOnce(): Promise<void> {
  const { settingsService } = await import('../../../services/settingsService');
  if (await settingsService.isSimulationModeEnabled()) {
    opened.clear();
    setWaitingForServer([]);
    return;
  }
  const unstarted = await unstartedVetoes();
  const still = new Set(unstarted);
  // Started, held, on a server or gone: no longer ours to count.
  for (const slug of opened) if (!still.has(slug)) opened.delete(slug);
  const queue = unstarted.filter((slug) => !opened.has(slug));
  if (queue.length === 0) {
    setWaitingForServer([]);
    return;
  }
  const [servers, claimed] = await Promise.all([serverCount(), claimedCount([...opened])]);
  // No pool to wait for: every veto opens.
  const { open, wait } =
    servers === null ? { open: queue, wait: [] } : splitByCapacity(queue, servers, claimed);
  const before = waitingForServer();
  setWaitingForServer(wait);
  for (const slug of open) {
    opened.add(slug);
    if (!before.has(slug)) continue;
    // It waited: its veto opens now; say so (bell, Discord/email/push, chat, in game).
    log.info(`[VETO] ${slug}: a server is free; the veto is open`);
    const { emitBracketUpdate } = await import('../../../services/socketService');
    emitBracketUpdate({ action: 'veto_opened', matchSlug: slug });
    const { announceVetoOpen } = await import('./announce');
    void announceVetoOpen(slug);
  }
  for (const slug of wait) {
    if (!before.has(slug)) log.info(`[VETO] ${slug}: the veto waits for a free server`);
  }
}

/** Work out again which vetoes wait for a server; one pass at a time. */
export async function refreshServerGate(): Promise<void> {
  while (running) await running;
  running = refreshOnce()
    .catch((error: unknown) =>
      log.warn('[VETO] server gate pass failed', { error: (error as Error).message })
    )
    .finally(() => {
      running = null;
    });
  await running;
}

export function startServerGate(): void {
  if (timer) return;
  void refreshServerGate();
  timer = setInterval(() => void refreshServerGate(), REFRESH_MS);
  timer.unref();
}

export function stopServerGate(): void {
  if (timer) clearInterval(timer);
  timer = null;
  opened.clear();
  setWaitingForServer([]);
}
