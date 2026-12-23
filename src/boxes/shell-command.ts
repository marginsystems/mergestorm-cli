const PLAIN_WORD = /^[A-Za-z0-9_@%+=:,./-]+$/;

export function quoteShellWord(word: string): string {
  return PLAIN_WORD.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`;
}

export function shellCommand(words: string[]): string {
  return words.length === 1 ? words[0]! : words.map(quoteShellWord).join(" ");
}
