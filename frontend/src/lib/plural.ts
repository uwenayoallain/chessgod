const RULES = new Intl.PluralRules('en-US')

/** The noun alone, for sentences that print the count elsewhere. */
export function pluralWord(count: number, word: string, many = `${word}s`): string {
  return RULES.select(count) === 'one' ? word : many
}

/**
 * A formatted count with its noun in the right number: "1 game", "1,284
 * games", "0 games". Pass the plural when adding an "s" is wrong ("1 match",
 * "2 matches").
 */
export function plural(count: number, word: string, many = `${word}s`): string {
  return `${count.toLocaleString()} ${pluralWord(count, word, many)}`
}
