/**
 * The floating top bar (the 3.0 drafts' `.nav`, `drafts/platform/app.css`):
 * a pill that sticks 12px below the window's top edge, in the same 1200px
 * wrap as the page.
 */

/** Gap between the window's top edge (or the notices, `TopNotices`) and the bar. */
export const NAV_GAP_PX = 12;

/** The bar's height: a 32px avatar plus 8px of padding and the border. */
export const NAV_HEIGHT_PX = 50;

/** Set by `TopNotices`: the height of the notices above the bar. */
export const TOP_NOTICES_HEIGHT_VAR = '--mat-top-notices-height';

const NOTICES_HEIGHT = `var(${TOP_NOTICES_HEIGHT_VAR}, 0px)`;

/** `top` of the sticky bar: below the notices when there are any. */
export const NAV_STICKY_TOP = `calc(${NOTICES_HEIGHT} + ${NAV_GAP_PX}px)`;

/** `top` for something sticky under the bar (the admin rail), a gap below it. */
export const BELOW_NAV_STICKY_TOP = `calc(${NOTICES_HEIGHT} + ${2 * NAV_GAP_PX + NAV_HEIGHT_PX}px)`;
