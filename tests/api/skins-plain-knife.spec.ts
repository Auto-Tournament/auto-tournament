import { test, expect } from '@playwright/test';
import { getAuthHeader, signInAsPlayerViaRequest, signInViaRequest } from '../helpers/auth';
import {
  agentEntries,
  dropEntries,
  isAgent,
  isPlainKnife,
  knifeEntries,
  loadoutPayload,
  searchCatalog,
  slotOf,
  tradeUpRule,
  withPrices,
  type CatalogSkin,
} from '../../api/src/integrations/cs2/skins/skinService';
import {
  parsePlainKnifeName,
  priceKey,
  pricesFromItems,
} from '../../api/src/integrations/cs2/skins/skinPrices';
import { validatePayload } from '../../api/src/integrations/cs2/fleet/protocol/v1';
import {
  finishName,
  hasWear,
  isPlainKnife as isPlainKnifeInUi,
  skinTitle,
} from '../../client/src/integrations/cs2/skins/categories';

/**
 * Knives without a finish ("Butterfly Knife"): csm's catalogue entries, their
 * one market price, Ready Up's loadout, and that only an admin gives them.
 *
 * @tag api
 * @tag skins
 */

const TAGS = { tag: ['@api', '@skins'] };

const csmKnives = [
  {
    weapon: 'weapon_knife_butterfly',
    weaponName: 'Butterfly Knife',
    defindex: 515,
    rarity: 'ancient',
    image: 'weapon_knife_butterfly.webp',
  },
  {
    weapon: 'weapon_bayonet',
    weaponName: 'Bayonet',
    defindex: 500,
    rarity: null,
    image: 'weapon_bayonet.webp',
  },
];

const fade: CatalogSkin = {
  weapon: 'weapon_knife_butterfly',
  weaponName: 'Butterfly Knife',
  paintKit: 38,
  paintKitName: 'aa_fade',
  name: 'Fade',
  rarity: 'ancient',
  image: 'weapon_knife_butterfly_aa_fade.webp',
};

const [ava] = agentEntries([
  {
    item: 'customplayer_ctm_fbi_variantb',
    name: 'Special Agent Ava | FBI',
    rarity: 'ancient',
    model: 'ctm_fbi/ctm_fbi_variantb',
    image: 'customplayer_ctm_fbi_variantb.webp',
  },
]);

const market = (market_hash_name: string, median_price: number) => ({
  market_hash_name,
  version: null,
  median_price,
  suggested_price: null,
  min_price: null,
});

const equipped = (weapon: string, paint_kit: number, team = 0) => ({
  weapon,
  paint_kit,
  float_value: 0.2,
  pattern: 7,
  slot: slotOf(weapon),
  team,
});

test.describe('knives without a finish (pure)', () => {
  test("csm's knives become catalogue entries with paint kit 0 and no finish name", TAGS, () => {
    const [butterfly, bayonet] = knifeEntries(csmKnives);
    expect(butterfly).toEqual({
      weapon: 'weapon_knife_butterfly',
      weaponName: 'Butterfly Knife',
      paintKit: 0,
      name: '',
      rarity: 'ancient',
      image: 'weapon_knife_butterfly.webp',
    });
    // No rarity from the game: ancient.
    expect(bayonet.rarity).toBe('ancient');
  });

  test('an older csm lists none; odd entries are dropped', TAGS, () => {
    expect(knifeEntries(undefined)).toEqual([]);
    expect(knifeEntries({})).toEqual([]);
    expect(
      knifeEntries([
        null,
        { ...csmKnives[0], weapon: 'weapon_ak47' },
        { ...csmKnives[0], weapon: 'weapon_knife_nobody_knows' },
        { ...csmKnives[0], weapon: 'customplayer_ctm_fbi_variantb' },
        { ...csmKnives[0], weaponName: '' },
        { ...csmKnives[0], image: '../x.webp' },
      ])
    ).toEqual([]);
    expect(knifeEntries([csmKnives[0], csmKnives[0]])).toHaveLength(1);
  });

  test('an agent is not taken for a knife, nor a painted knife for a plain one', TAGS, () => {
    const [butterfly] = knifeEntries(csmKnives);
    expect(isPlainKnife(butterfly)).toBe(true);
    expect(isAgent(butterfly.weapon)).toBe(false);
    expect(ava.paintKit).toBe(0);
    expect(isPlainKnife(ava)).toBe(false);
    expect(isPlainKnife(fade)).toBe(false);
    expect(isPlainKnife({ weapon: 'weapon_ak47', paintKit: 0 })).toBe(false);
  });

  test('one market price, no wears, and its rarity from it', TAGS, () => {
    expect(parsePlainKnifeName('★ Butterfly Knife')).toBe('Butterfly Knife');
    for (const name of [
      '★ StatTrak™ Butterfly Knife',
      '★ Butterfly Knife | Fade (Factory New)',
      'Special Agent Ava | FBI',
      'Operation Breakout Weapon Case',
    ])
      expect(parsePlainKnifeName(name), name).toBeNull();

    const prices = pricesFromItems([
      market('★ Butterfly Knife', 1100),
      market('★ StatTrak™ Butterfly Knife', 9000),
      market('★ Butterfly Knife | Fade (Factory New)', 2500),
    ]);
    expect(prices[priceKey('Butterfly Knife', '', null)]).toEqual({ fn: 1100 });
    const [butterfly, bayonet, painted] = withPrices([...knifeEntries(csmKnives), fade], prices);
    expect(butterfly).toMatchObject({ price: 1100, rarity: 'ancient' });
    expect(butterfly.wears).toBeUndefined();
    expect(bayonet.price).toBeUndefined();
    expect(painted.wears).toEqual({ fn: 2500 });
  });

  test('never drops and is no part of a trade-up; agents still drop', TAGS, () => {
    const pool = dropEntries([...knifeEntries(csmKnives), fade, ava]);
    expect(pool.map((s) => s.name)).toEqual(['Fade', 'FBI']);
    const four = [1, 2, 3, 4].map((id) => ({ id, rarity: 'rare' as const, weapon: 'weapon_p250' }));
    const knife = { id: 5, rarity: 'rare' as const, weapon: 'weapon_knife_butterfly' };
    expect(tradeUpRule([...four, knife], [1, 2, 3, 4, 5], 5).ok).toBe(false);
  });

  test('a search finds the knife, before its finishes', TAGS, () => {
    const catalog = [fade, ava, ...knifeEntries(csmKnives)];
    for (const all of [true, false])
      expect(searchCatalog(catalog, 'Butterfly Knife', all).map((s) => s.paintKit)).toEqual([
        0, 38,
      ]);
    expect(searchCatalog(catalog, 'butterfly fade', true).map((s) => s.name)).toEqual(['Fade']);
    // No words: the catalogue as it is.
    expect(searchCatalog(catalog, ' ', true).map((s) => s.name)).toEqual(['Fade', 'FBI', '', '']);
  });

  test('the loadout sends it as paint 0 with the knife, per side', TAGS, () => {
    const plain = loadoutPayload([equipped('weapon_knife_butterfly', 0)]);
    expect(plain).toEqual({
      paints: [{ team: 0, defindex: 515, paint: 0, wear: 0, seed: 0 }],
      knife: [{ team: 0, defindex: 515 }],
    });
    const mixed = loadoutPayload(
      [
        equipped('weapon_knife_butterfly', 38, 2),
        equipped('weapon_knife_butterfly', 0, 3),
        equipped(ava.weapon, 0),
      ],
      new Map([[ava.weapon, ava.model!]])
    );
    expect(mixed).toEqual({
      paints: [
        { team: 2, defindex: 515, paint: 38, wear: 0.2, seed: 7 },
        { team: 3, defindex: 515, paint: 0, wear: 0, seed: 0 },
      ],
      knife: [
        { team: 2, defindex: 515 },
        { team: 3, defindex: 515 },
      ],
      agents: [{ team: 3, model: 'ctm_fbi/ctm_fbi_variantb' }],
    });
    for (const items of [plain, mixed])
      expect(
        validatePayload('skins.loadout', { steamid64: '76561198000000001', rev: 1, items })
      ).toEqual({ ok: true, errors: [] });
    // A gun without a paint kit is still nothing to send.
    expect(loadoutPayload([equipped('weapon_ak47', 0)])).toBeNull();
  });

  test('the site names it once, with no wear', TAGS, () => {
    const [butterfly] = knifeEntries(csmKnives);
    expect(skinTitle(butterfly)).toBe('Butterfly Knife');
    expect(finishName(butterfly)).toBe('Butterfly Knife');
    expect(isPlainKnifeInUi(butterfly)).toBe(true);
    expect(hasWear(butterfly)).toBe(false);
    expect(skinTitle(fade)).toBe('Butterfly Knife | Fade');
    expect(finishName(fade)).toBe('Fade');
    expect(hasWear(fade)).toBe(true);
    expect(isPlainKnifeInUi(ava)).toBe(false);
    expect(hasWear(ava)).toBe(false);
  });
});

const STEAM_ID = '76561198099990079';

test.describe.serial('a knife without a finish end to end', () => {
  test(
    'an admin finds it, gives it and equips it on one side',
    TAGS,
    async ({ request, playwright, baseURL }) => {
      await signInViaRequest(request);
      const headers = getAuthHeader();
      const player = await playwright.request.newContext({ baseURL });
      expect(await signInAsPlayerViaRequest(player, STEAM_ID, 'Plain Knife Tester')).toBe(true);

      const search = await (
        await request.get('/api/skins/admin/catalog?q=butterfly knife', { headers })
      ).json();
      const knife = search.skins?.[0];
      test.skip(!knife, 'The skin catalogue could not be read');
      expect(knife).toMatchObject({
        weapon: 'weapon_knife_butterfly',
        weaponName: 'Butterfly Knife',
        name: '',
        paintKit: 0,
      });

      const given = await request.post(`/api/skins/admin/players/${STEAM_ID}/skins`, {
        headers,
        // A float and a pattern mean nothing on it.
        data: { weapon: knife.weapon, paintKit: 0, float: 0.5, pattern: 661 },
      });
      expect(given.ok(), await given.text()).toBe(true);
      const { id } = await given.json();
      try {
        const inventory = async () =>
          (
            await (
              await request.get(`/api/skins/admin/players/${STEAM_ID}/inventory`, { headers })
            ).json()
          ).inventory;
        const owned = {
          id,
          weaponName: 'Butterfly Knife',
          name: '',
          paintKit: 0,
          slot: 'knife',
          float: 0,
          pattern: 0,
          stattrak: null,
        };
        expect(await inventory()).toEqual([
          expect.objectContaining({ ...owned, equippedSides: [0] }),
        ]);
        expect(
          (
            await request.delete(`/api/skins/admin/players/${STEAM_ID}/equip/knife`, { headers })
          ).ok()
        ).toBe(true);
        expect(
          (
            await request.post(`/api/skins/admin/players/${STEAM_ID}/equip`, {
              headers,
              data: { skinId: id, team: 3 },
            })
          ).ok()
        ).toBe(true);
        expect(await inventory()).toEqual([
          expect.objectContaining({ ...owned, equippedSides: [3] }),
        ]);
      } finally {
        await request.delete(`/api/skins/admin/skins/${id}`, { headers });
        await player.dispose();
      }
    }
  );
});
