/**
 * Weapon groups for filtering skins (the inventory, the skin list): rifles,
 * pistols, SMGs, heavy, knives, gloves and agents.
 */
export type SkinCategory = 'rifles' | 'pistols' | 'smgs' | 'heavy' | 'knives' | 'gloves' | 'agents';

export const SKIN_CATEGORIES: SkinCategory[] = [
  'rifles',
  'pistols',
  'smgs',
  'heavy',
  'knives',
  'gloves',
  'agents',
];

/** Whether an item is an agent (the game's item name: customplayer_ctm_..., customplayer_tm_...). */
export function isAgent(weapon: string): boolean {
  return weapon.startsWith('customplayer_');
}

/** Whether an item is a knife without a finish. Agents have paint kit 0 too: isAgent. */
export function isPlainKnife(skin: { weapon: string; paintKit: number }): boolean {
  return !skin.paintKit && skinCategory(skin) === 'knives';
}

/** Whether an item has a float, a wear and a pattern: not an agent, nor a knife without a finish. */
export function hasWear(skin: { weapon: string; paintKit: number }): boolean {
  return !isAgent(skin.weapon) && !isPlainKnife(skin);
}

/** "AK-47 | Redline"; a knife without a finish is just "Butterfly Knife". */
export function skinTitle(skin: { weaponName: string; name: string }, separator = ' | '): string {
  return [skin.weaponName, skin.name].filter(Boolean).join(separator);
}

/** The name line of a card: the finish, or the knife itself when it has none. */
export function finishName(skin: { weaponName: string; name: string }): string {
  return skin.name || skin.weaponName;
}

const PISTOLS = [
  'glock',
  'hkp2000',
  'usp_silencer',
  'p250',
  'fiveseven',
  'tec9',
  'cz75a',
  'deagle',
  'revolver',
  'elite',
];
const SMGS = ['mac10', 'mp9', 'mp7', 'mp5sd', 'ump45', 'p90', 'bizon'];
const HEAVY = ['nova', 'xm1014', 'sawedoff', 'mag7', 'm249', 'negev'];

/** A skin's group from its weapon (and slot: knife / gloves). */
export function skinCategory(skin: { weapon: string; slot?: string | null }): SkinCategory {
  if (isAgent(skin.weapon)) return 'agents';
  const knife =
    skin.slot === 'knife' ||
    skin.weapon.startsWith('weapon_knife') ||
    skin.weapon === 'weapon_bayonet';
  if (knife) return 'knives';
  if (skin.slot === 'gloves' || skin.weapon.includes('gloves') || skin.weapon.includes('handwraps'))
    return 'gloves';
  const w = skin.weapon.replace('weapon_', '');
  if (PISTOLS.includes(w)) return 'pistols';
  if (SMGS.includes(w)) return 'smgs';
  if (HEAVY.includes(w)) return 'heavy';
  return 'rifles';
}
