/** A node the spike cannot build headless: its manifest entry is `unsupported` with this reason. */
export class HeadlessUnsupported extends Error {
  override name = 'HeadlessUnsupported'
}
