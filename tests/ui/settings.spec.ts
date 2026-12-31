import { test, expect } from '@playwright/test';
import { ensureSignedIn } from '../helpers/auth';

/**
 * Settings UI tests
 * Tests settings page functionality
 *
 * NOTE: the Steam API key is no longer editable here — it is supplied via the
 * STEAM_API_KEY environment variable (see example.env). These tests previously
 * asserted a `settings-steam-api-key-input` field that no longer exists.
 *
 * @tag ui
 * @tag settings
 * @tag configuration
 */

test.describe.serial('Settings UI', () => {
  test.beforeEach(async ({ page }) => {
    await ensureSignedIn(page);
  });

  test(
    'should navigate to and display settings page',
    {
      tag: ['@ui', '@settings'],
    },
    async ({ page }) => {
      await page.goto('/manage/settings');
      await expect(page).toHaveURL(/\/settings/);
      await expect(page).toHaveTitle(/Settings/i);
      await page.waitForLoadState('networkidle');

      // A list of sections beside the open one (Site first); each opens its
      // card, and nothing of CS2's is here.
      await expect(page.getByTestId('settings-card-site')).toBeVisible({ timeout: 15000 });
      for (const card of ['signin', 'players', 'webhooks', 'advanced']) {
        await page.getByTestId(`settings-section-${card}`).click();
        await expect(page).toHaveURL(new RegExp(`section=${card}`));
        await expect(page.getByTestId(`settings-card-${card}`)).toBeVisible({ timeout: 15000 });
        await expect(page.getByTestId(`settings-section-${card}`)).toHaveAttribute(
          'aria-current',
          'page'
        );
      }

      // CS2's settings are its Match rules page, linked from here.
      await page
        .getByTestId('settings-game-links')
        .getByRole('link', { name: 'Match rules' })
        .click();
      await expect(page).toHaveURL(/\/match-rules$/);
      await expect(page.getByTestId('cs2-server-defaults')).toBeVisible({ timeout: 15000 });
      await expect(page.getByTestId('cs2-settings-reset-button')).toBeVisible();

      // The Steam API key is env-only; a field here would mean a secret is being
      // round-tripped through the browser.
      await expect(page.getByTestId('settings-steam-api-key-input')).toHaveCount(0);
    }
  );

  test(
    'a CS2 server default saves on its own, and the CS2 reset clears it',
    {
      tag: ['@ui', '@settings', '@configuration'],
    },
    async ({ page }) => {
      const readSettings = async () =>
        (await (await page.request.get('/api/settings')).json()).settings as Record<
          string,
          unknown
        >;

      // A field the tab does not touch, to prove its saves are partial.
      const before = await readSettings();

      await page.goto('/manage/match-rules');
      await page.getByTestId('cs2-settings-demos-summary').click({ timeout: 30000 });
      const delay = page.getByTestId('at-kick-delay-input');
      await expect(delay).toBeVisible({ timeout: 15000 });

      const value = 40 + (Date.now() % 50);
      await delay.fill(String(value));
      await delay.blur();

      await expect
        .poll(async () => (await readSettings()).atSeriesEndKickDelayNoDemo, {
          message: 'kick delay to be saved',
          timeout: 15000,
        })
        .toBe(value);
      expect((await readSettings()).ratingsEnabled).toBe(before.ratingsEnabled);

      await page.getByTestId('cs2-settings-reset-button').click();
      await page.getByTestId('cs2-settings-reset-confirm').click();
      await expect
        .poll(async () => (await readSettings()).atSeriesEndKickDelayNoDemo, {
          message: 'kick delay to be reset',
          timeout: 15000,
        })
        .not.toBe(value);
      await expect(delay).toHaveValue('30');
    }
  );

  test(
    'matchmaking: accept time, cooldown steps, rating and match rules save',
    { tag: ['@ui', '@settings', '@matchmaking'] },
    async ({ page }) => {
      const status = async () =>
        (await (await page.request.get('/api/matchmaking/status')).json()) as Record<
          string,
          unknown
        >;
      const before = await status();
      try {
        await page.goto('/manage/settings?section=matchmaking');
        const seconds = page.getByTestId('settings-mm-accept-seconds');
        await expect(seconds).toHaveValue('20', { timeout: 15000 });
        await seconds.fill('45');
        await seconds.blur();
        await expect.poll(async () => (await status()).acceptSeconds).toBe(45);

        await expect(page.getByTestId('settings-mm-step-4')).toContainText('4th time and later');
        await page.getByTestId('settings-mm-step-4-remove').click();
        await expect(page.getByTestId('settings-mm-step-4')).toHaveCount(0);
        await expect(page.getByTestId('settings-mm-step-3')).toContainText('3rd time and later');
        await expect
          .poll(async () => (await status()).declineCooldown)
          .toEqual({ enabled: true, steps: [120, 600, 3600] });

        await page.getByTestId('settings-mm-min-games').fill('5');
        await page.getByTestId('settings-mm-min-games').blur();
        await expect.poll(async () => (await status()).leaderboardMinGames).toBe(5);

        // A line that cannot be used says so while typing, and Save waits.
        const more = page.getByTestId('settings-mm-rules-more');
        await more.fill('mp_freezetime 12\nmp_teammates_are_enemies 1');
        await expect(page.getByTestId('settings-mm-rules-more-error')).toContainText(
          "mp_teammates_are_enemies can't be changed here."
        );
        await expect(page.getByTestId('settings-mm-rules-save')).toBeDisabled();
        await more.fill('mp_freezetime 12');
        await page.getByTestId('settings-mm-rules-halftime').fill('30');
        await page.getByTestId('settings-mm-rules-save').click();
        await expect
          .poll(async () => (await status()).matchRules)
          .toEqual({ halftimeSeconds: 30, serverSettings: 'mp_freezetime 12' });
      } finally {
        const { acceptSeconds, declineCooldown, leaderboardMinGames, matchRules } = before;
        await page.request.put('/api/matchmaking/admin/settings', {
          data: { acceptSeconds, declineCooldown, leaderboardMinGames, matchRules },
        });
      }
    }
  );
});
