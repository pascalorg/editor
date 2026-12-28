/** Text the CLI did not write, made fit for one line of a terminal: no control sequences. */
export function safeLine(value: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: terminal output must not contain controls
  const clean = value.replace(/[\u0000-\u001f\u007f-\u009f]/g, '')
  return clean.replace(/\s+/g, ' ').trim()
}
