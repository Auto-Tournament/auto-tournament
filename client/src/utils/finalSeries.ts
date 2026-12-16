/**
 * The final's own series length (issue #103): `settings.finalFormat`, a Bo5
 * final after Bo3 playoffs. Unset, the final plays the tournament's format.
 */
import type { Untrusted } from './untrusted';

export type SeriesFormat = 'bo1' | 'bo3' | 'bo5';

/** Tournament types that end in a final. */
export const HAS_FINAL = new Set(['single_elimination', 'double_elimination', 'groups']);

/** The final's own series length from a tournament's settings, or null. */
export function finalFormatOf(settings: Untrusted): SeriesFormat | null {
  const value = (settings as { finalFormat?: Untrusted } | null | undefined)?.finalFormat;
  return value === 'bo1' || value === 'bo3' || value === 'bo5' ? value : null;
}

/**
 * The final among a bracket's matches, by slug: the grand final (`gf`) when
 * there is one, else the winners bracket's last round. The API decides it the
 * same way (api/src/utils/seriesFormat.ts).
 */
export function finalSlugOf(slugs: ReadonlyArray<string | null | undefined>): string | null {
  let last: { slug: string; round: number; number: number } | null = null;
  for (const slug of slugs) {
    if (!slug) continue;
    const local = slug.replace(/^t\d+-/, '').replace(/^po-/, '');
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
