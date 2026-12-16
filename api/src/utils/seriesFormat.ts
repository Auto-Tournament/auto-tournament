/**
 * A bracket match's own series length (issue #103). The final can have its
 * own (`settings.finalFormat`: Bo3 playoffs, Bo5 final), a groups tournament's
 * playoffs theirs (`settings.playoffFormat`); every other match plays the
 * tournament's `format`.
 */
import type { MatchFormat } from '../types/tournament.types';
import type { Untrusted } from './untrusted';

const SERIES = new Set(['bo1', 'bo3', 'bo5']);
const asFormat = (value: Untrusted): MatchFormat | null =>
  typeof value === 'string' && SERIES.has(value) ? (value as MatchFormat) : null;

/** The tournament types that end in a final. */
export const HAS_FINAL = new Set(['single_elimination', 'double_elimination', 'groups']);

/**
 * The final among a tournament's match slugs: the grand final (`gf`) when
 * there is one, else the winners bracket's last round (`r3m1`). A groups
 * tournament's final is its playoffs' (`po-…`). Round numbers can't tell (the
 * generators number the grand final 1), so it goes by the slugs, which every
 * generator names the same way. Null for a type without a final.
 */
export function finalSlugOf(type: string, slugs: readonly string[]): string | null {
  if (!HAS_FINAL.has(type)) return null;
  let last: { slug: string; round: number; number: number } | null = null;
  for (const slug of slugs) {
    let local = slug.replace(/^t\d+-/, '');
    if (type === 'groups') {
      if (!local.startsWith('po-')) continue;
      local = local.slice(3);
    }
    if (local === 'gf') return slug;
    const hit = /^r(\d+)m(\d+)$/.exec(local);
    if (!hit) continue;
    const round = Number(hit[1]);
    const number = Number(hit[2]);
    if (!last || round > last.round || (round === last.round && number < last.number)) {
      last = { slug, round, number };
    }
  }
  return last?.slug ?? null;
}

export interface FormatSource {
  type: string;
  format: string;
  settings?: Untrusted;
}

/** The final's own series length, or null when it plays like the rest. */
export function finalFormatOf(settings: Untrusted): MatchFormat | null {
  return asFormat((settings as { finalFormat?: Untrusted } | null | undefined)?.finalFormat);
}

/** The series length of the match `slug`, given which slug is the final. */
export function seriesFormatFor(
  tournament: FormatSource,
  slug: string,
  finalSlug: string | null
): string {
  if (slug === finalSlug) {
    const own = finalFormatOf(tournament.settings);
    if (own) return own;
  }
  if (tournament.type === 'groups' && /(^|-)po-/.test(slug)) {
    const playoffs = asFormat(
      (tournament.settings as { playoffFormat?: Untrusted } | null | undefined)?.playoffFormat
    );
    if (playoffs) return playoffs;
  }
  return tournament.format;
}
