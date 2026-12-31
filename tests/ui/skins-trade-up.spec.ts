import { test, expect } from '@playwright/test';
import { getAuthHeader, signInAsPlayer, signInViaRequest } from '../helpers/auth';

/**
 * The Inventory page's trade-up: pick five skins of one grade, see what the
 * next grade can give, trade up, and the new skin opens.
 *
 * @tag ui
 * @tag skins
 */

const STEAM_ID = '76561198099990099';

test(
  'a player trades five commons up from the inventory',
  { tag: ['@ui'] },
  async ({ page, request }) => {
    test.setTimeout(60_000);
    await signInViaRequest(request);
    const headers = getAuthHeader();
    const config = (await (await request.get('/api/skins/admin/config', { headers })).json())
      .config;
    try {
      await request.put('/api/skins/admin/config', {
        headers,
        data: { enabled: true, tradeUp: { enabled: true, count: 5 } },
      });
      expect(await signInAsPlayer(page, STEAM_ID, 'Trade Up Browser')).toBe(true);

      // Rarity is priced per wear: give them Field-Tested and keep the ones that come out common.
      const candidates: Array<{ weapon: string; paintKit: number }> = [];
      for (const q of ['p250', 'nova', 'mp7', 'sawed', 'mag', 'xm1014', 'ump', 'tec']) {
        const skins = ((
          await (await request.get(`/api/skins/admin/catalog?q=${q}`, { headers })).json()
        ).skins ?? []) as Array<{ weapon: string; paintKit: number; rarity: string }>;
        candidates.push(...skins.filter((s) => s.rarity === 'common'));
        if (candidates.length >= 12) break;
      }
      test.skip(candidates.length < 5, 'The skin catalogue could not be read');
      const unwanted: number[] = [];
      let commons = 0;
      for (const s of candidates) {
        if (commons === 5) break;
        const given = await request.post(`/api/skins/admin/players/${STEAM_ID}/skins`, {
          headers,
          data: { weapon: s.weapon, paintKit: s.paintKit, float: 0.25 },
        });
        expect(given.ok()).toBe(true);
        const id = (await given.json()).id as number;
        const inventory = (await (await page.request.get('/api/skins/me')).json())
          .inventory as Array<{ id: number; rarity: string }>;
        if (inventory.find((m) => m.id === id)?.rarity === 'common') commons++;
        else unwanted.push(id);
      }
      test.skip(commons < 5, 'Too few skins are common Field-Tested right now');
      // Only the five commons stay, so the picker's first five cards are a contract.
      for (const id of unwanted) await request.delete(`/api/skins/admin/skins/${id}`, { headers });

      // Seen already: the "new skin" reveal would cover the page.
      const mine = (await (await page.request.get('/api/skins/me')).json()).inventory as Array<{
        id: number;
      }>;
      await page.request.post('/api/skins/me/seen', { data: { ids: mine.map((s) => s.id) } });
      await page.goto('/inventory');
      await page.getByTestId('trade-up-start').click();
      await expect(page.getByTestId('trade-up-count')).toHaveText('0 of 5 picked');
      const cards = page.getByRole('button', { name: /^Pick / });
      for (let i = 0; i < 5; i++) await cards.first().click();
      await expect(page.getByTestId('trade-up-count')).toHaveText('5 of 5 picked');
      await expect(page.getByTestId('trade-up-outcomes')).toBeVisible();
      await page.getByTestId('trade-up-confirm').click();
      // The new skin opens; the panel is gone.
      await expect(page.getByTestId('trade-up-panel')).toHaveCount(0);
      // The reveal is the only dialog: the skin's detail on top of it hid it.
      const reveal = page.getByRole('dialog').filter({ hasText: 'New skin acquired' });
      await expect(reveal).toBeVisible({ timeout: 15000 });
      await expect(reveal).toContainText('5 × Common');
      await expect(page.getByRole('dialog', { includeHidden: true })).toHaveCount(1);
    } finally {
      await request.put('/api/skins/admin/config', { headers, data: config });
    }
  }
);
