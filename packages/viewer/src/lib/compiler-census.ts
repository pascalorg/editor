/** Document-compiler and worker-pool queue sizes for the `?perf` probe (`__pascalPerf.compiler`). */
export type CompilerCensus = Record<string, unknown>

let reader: (() => CompilerCensus) | undefined
export function provideCompilerCensus(read: () => CompilerCensus): () => void {
  reader = read
  return () => {
    if (reader === read) reader = undefined
  }
}
export function readCompilerCensus(): CompilerCensus | null {
  return reader?.() ?? null
}
