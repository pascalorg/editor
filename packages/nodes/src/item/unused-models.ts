/** Entries in use are removed with take(); only idle resources count against the budget. */
export class UnusedModels {
  private entries = new Map<string, { bytes: number; dispose: () => void }>()
  private bytes = 0
  constructor(private limit: number) {}
  take(url: string) {
    const entry = this.entries.get(url)
    if (entry) {
      this.entries.delete(url)
      this.bytes -= entry.bytes
    }
  }
  hold(url: string, bytes: number, dispose: () => void) {
    this.take(url)
    this.entries.set(url, { bytes, dispose })
    this.bytes += bytes
    while (this.bytes > this.limit) {
      const oldest = this.entries.entries().next().value
      if (!oldest) break
      this.take(oldest[0])
      oldest[1].dispose()
    }
  }
}
