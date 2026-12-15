import { test, expect } from '@playwright/test';
import {
  agentEntries,
  isAgent,
  loadoutPayload,
  sideOf,
  slotOf,
  statTrakCapable,
  tradeUpWeapon,
  withPrices,
} from '../../api/src/integrations/cs2/skins/skinService';
import {
  parseAgentName,
  priceKey,
  pricesFromItems,
} from '../../api/src/integrations/cs2/skins/skinPrices';

/**
 * Agents as skins: csm's catalogue entries, one slot per side, their market
 * price, and the model in Ready Up's loadout. No server: pure functions.
 *
 * @tag api
 */

const csmAgents = [
  {
    defindex: 5308,
    item: 'customplayer_ctm_fbi_variantb',
    name: 'Special Agent Ava | FBI',
    rarity: 'ancient',
    team: 3,
    model: 'ctm_fbi/ctm_fbi_variantb',
    image: 'customplayer_ctm_fbi_variantb.webp',
  },
  {
    defindex: 4613,
    item: 'customplayer_tm_professional_varf5',
    name: 'Bloody Darryl The Strapped | The Professionals',
    rarity: 'legendary',
    team: 2,
    model: 'tm_professional/tm_professional_varf5',
    image: 'customplayer_tm_professional_varf5.webp',
  },
];

test.describe('agents', { tag: ['@api'] }, () => {
  test("csm's agents become catalogue entries: agent and faction read as the game names them, picture from the agents set", () => {
    const [ava, darryl] = agentEntries(csmAgents);
    expect(ava).toMatchObject({
      weapon: 'customplayer_ctm_fbi_variantb',
      weaponName: 'Special Agent Ava',
      name: 'FBI',
      paintKit: 0,
      rarity: 'ancient',
      image: '/api/game/cs2/img/agents/customplayer_ctm_fbi_variantb.webp',
      model: 'ctm_fbi/ctm_fbi_variantb',
    });
    expect(darryl.name).toBe('The Professionals');
  });

  test('entries with an odd model, picture, item or rarity are dropped; no list is no agents', () => {
    expect(agentEntries(undefined)).toEqual([]);
    expect(agentEntries({})).toEqual([]);
    expect(
      agentEntries([
        { ...csmAgents[0], model: '../../etc/passwd' },
        { ...csmAgents[0], image: 'x.png' },
        { ...csmAgents[0], item: 'weapon_ak47' },
        { ...csmAgents[0], rarity: 'golden' },
      ])
    ).toEqual([]);
  });

  test('each side has its own agent slot; no StatTrak, no trade-ups', () => {
    expect(isAgent('customplayer_ctm_fbi_variantb')).toBe(true);
    expect(isAgent('weapon_ak47')).toBe(false);
    expect(sideOf('customplayer_ctm_fbi_variantb')).toBe(3);
    expect(sideOf('customplayer_tm_professional_varf5')).toBe(2);
    expect(slotOf('customplayer_ctm_fbi_variantb')).toBe('agent_ct');
    expect(slotOf('customplayer_tm_professional_varf5')).toBe('agent_t');
    expect(statTrakCapable('customplayer_ctm_fbi_variantb')).toBe(false);
    expect(tradeUpWeapon('customplayer_tm_professional_varf5')).toBe(false);
    expect(tradeUpWeapon('weapon_ak47')).toBe(true);
  });

  test('an agent takes its rarity from its one market price', () => {
    const prices = pricesFromItems([
      {
        market_hash_name: 'Special Agent Ava | FBI',
        version: null,
        median_price: 12.5,
        suggested_price: null,
        min_price: null,
      },
      {
        market_hash_name: 'Sticker | Natus Vincere | Katowice 2014',
        version: null,
        median_price: 900,
        suggested_price: null,
        min_price: null,
      },
    ]);
    expect(prices[priceKey('Special Agent Ava', 'FBI', null)]).toEqual({ fn: 12.5 });
    expect(Object.keys(prices)).toHaveLength(1);
    const [ava, darryl] = withPrices(agentEntries(csmAgents), prices);
    expect(ava).toMatchObject({ price: 12.5, rarity: 'rare' });
    expect(ava.wears).toBeUndefined();
    // No price: the game's grade.
    expect(darryl.rarity).toBe('legendary');
  });

  test('market names: agents yes, stickers, patches, music kits and worn skins no', () => {
    expect(parseAgentName("'Blueberries' Buckshot | NSWC SEAL")).toEqual({
      name: "'Blueberries' Buckshot",
      faction: 'NSWC SEAL',
    });
    for (const name of [
      'Sticker | Titan | Katowice 2014',
      'Patch | Phoenix',
      'Music Kit | Daniel Sadowski, Crimson Assault',
      'StatTrak™ Music Kit | Noisia, Sharpened',
      'Sealed Graffiti | GGWP (Battle Green)',
      'AK-47 | Redline (Field-Tested)',
      '★ Karambit',
      'Operation Breakout Weapon Case',
    ])
      expect(parseAgentName(name), name).toBeNull();
  });

  test("the loadout sends each side's agent by model; an agent with no known model is left out", () => {
    const models = new Map([
      ['customplayer_ctm_fbi_variantb', 'ctm_fbi/ctm_fbi_variantb'],
      ['customplayer_tm_professional_varf5', 'tm_professional/tm_professional_varf5'],
    ]);
    const agent = (weapon: string) => ({
      weapon,
      paint_kit: 0,
      float_value: 0.03,
      pattern: 1,
      slot: slotOf(weapon),
      team: 0,
    });
    const payload = loadoutPayload(
      [agent('customplayer_ctm_fbi_variantb'), agent('customplayer_tm_professional_varf5')],
      models
    );
    expect(payload).toEqual({
      paints: [],
      agents: [
        { team: 3, model: 'ctm_fbi/ctm_fbi_variantb' },
        { team: 2, model: 'tm_professional/tm_professional_varf5' },
      ],
    });
    expect(loadoutPayload([agent('customplayer_ctm_fbi_variantb')])).toBeNull();
    const withPaint = loadoutPayload(
      [
        agent('customplayer_ctm_fbi_variantb'),
        {
          weapon: 'weapon_ak47',
          paint_kit: 180,
          float_value: 0.1,
          pattern: 7,
          slot: 'weapon_ak47',
          team: 0,
        },
      ],
      models
    );
    expect(withPaint?.paints).toHaveLength(1);
    expect(withPaint?.agents).toEqual([{ team: 3, model: 'ctm_fbi/ctm_fbi_variantb' }]);
  });
});
