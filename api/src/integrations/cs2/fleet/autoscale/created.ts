/**
 * Servers the platform had csm make on its own (./scaler.ts, ./tryoutKeeper.ts)
 * that never came to anything: their Ready Up did not enroll.
 */

import { db } from '../../../../config/database';
import type { HostCommandMeta } from '../hosts/registry';
import type { HostServerView } from '../hosts/join';
import { countNeverJoined } from './plan';

/** A create whose server has not joined after this is not waited for any more. */
export const CREATE_WAIT_S = 15 * 60;

function newServersOfMeta(raw: string | null): string[] | null {
  if (!raw) return null;
  try {
    return (JSON.parse(raw) as HostCommandMeta).newServers ?? null;
  } catch {
    return null;
  }
}

/** The names of a machine's servers that are no Ready Up server of ours. */
export function unenrolledServers(views: readonly HostServerView[]): Set<string> {
  return new Set(views.filter((v) => !v.fleetServer).map((v) => v.name));
}

/**
 * Per machine: servers `actor`'s creates made that are still there and have
 * not enrolled CREATE_WAIT_S on. `unenrolled`: per machine, `unenrolledServers`.
 */
export async function neverJoined(
  actor: string,
  unenrolled: ReadonlyMap<string, ReadonlySet<string>>,
  now: number
): Promise<Map<string, number>> {
  const rows = await db.queryAsync<{ host_id: string; created_at: number; meta: string | null }>(
    `SELECT c.host_id, c.created_at, c.meta FROM cs2_fleet_host_commands c
      WHERE c.type = 'server.create' AND c.issued_by = ? AND c.status = 'ok' AND c.created_at <= ?
        AND NOT EXISTS (
          SELECT 1 FROM cs2_fleet_enrollment_keys k JOIN cs2_fleet_servers s ON s.enrollment_key_id = k.id
           WHERE k.command_id = c.message_id)`,
    [actor, now - CREATE_WAIT_S]
  );
  return countNeverJoined(
    rows.map((r) => ({
      hostId: r.host_id,
      createdAt: Number(r.created_at),
      servers: newServersOfMeta(r.meta),
    })),
    unenrolled,
    now
  );
}
