import { timeLocale } from './time';

/** Things in a row, as the UI's language lists them: "A, B and C" / "A, B og C". */
export function fmtList(items: string[]): string {
  return new Intl.ListFormat(timeLocale(), { type: 'conjunction' }).format(items);
}
