import { spawn } from 'node:child_process'
import { mkdir, readFile, rename, rm } from 'node:fs/promises'
import path from 'node:path'

export interface BundledService {
  /** The module the service starts from. */
  source: string
  /** The name the service keeps on disk: the CLI and the MCP server start it by that name. */
  fileName: string
}

export interface BundledFile {
  fileName: string
  bytes: number
}

interface BuildMetafile {
  outputs: Record<string, { bytes: number; imports: Array<{ path: string }> }>
}

/**
 * Bundles the services in one build, so the modules they share are written once, as chunks
 * beside the entries, instead of once per service.
 *
 * The directory stays flat: bundled code finds its neighbours through `import.meta.url`, and
 * with shared chunks that expression can be evaluated from a chunk as well as from an entry.
 */
export async function bundleServices(options: {
  services: BundledService[]
  outputDirectory: string
  version: string
}): Promise<BundledFile[]> {
  const { services, outputDirectory, version } = options
  // Chunk names carry a content hash, so the chunks of an earlier build would pile up.
  await rm(outputDirectory, { recursive: true, force: true })
  await mkdir(outputDirectory, { recursive: true })
  const metafilePath = path.join(outputDirectory, 'metafile.json')
  const child = spawn(
    process.execPath,
    [
      'build',
      ...services.map((service) => service.source),
      '--outdir',
      outputDirectory,
      '--target',
      'node',
      '--format',
      'esm',
      '--splitting',
      '--entry-naming',
      '[name].[ext]',
      // Whitespace only: the program stays the same token for token, so function and class
      // names stay as written for stack traces and for code that reads them.
      '--minify-whitespace',
      '--define',
      `process.env.PASCAL_MCP_VERSION=${JSON.stringify(version)}`,
      `--metafile=${metafilePath}`,
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  )
  const stderr: Buffer[] = []
  child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk))
  const exitCode = await new Promise<number>((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', (code) => resolve(code ?? 1))
  })
  if (exitCode !== 0) {
    throw new Error(`Unable to bundle the Pascal services: ${Buffer.concat(stderr).toString()}`)
  }

  const { outputs } = JSON.parse(await readFile(metafilePath, 'utf8')) as BuildMetafile
  await rm(metafilePath)
  const files = new Map<string, { bytes: number; imports: string[] }>()
  for (const [output, { bytes, imports }] of Object.entries(outputs)) {
    const fileName = path.normalize(output)
    if (path.dirname(fileName) !== '.') {
      throw new Error(`Bundled services must stay in one flat directory, but got ${output}`)
    }
    files.set(fileName, {
      bytes,
      imports: imports.map((imported) => path.normalize(imported.path)),
    })
  }

  for (const service of services) {
    const emitted = `${path.parse(service.source).name}.js`
    if (emitted === service.fileName) continue
    const file = files.get(emitted)
    if (!file) throw new Error(`The bundler did not emit ${emitted} for ${service.source}`)
    const importer = [...files].find(([, other]) => other.imports.includes(emitted))
    if (importer) {
      throw new Error(
        `${emitted} cannot be renamed to ${service.fileName}: ${importer[0]} imports it by name`,
      )
    }
    await rename(path.join(outputDirectory, emitted), path.join(outputDirectory, service.fileName))
    files.delete(emitted)
    files.set(service.fileName, file)
  }

  return [...files]
    .map(([fileName, { bytes }]) => ({ fileName, bytes }))
    .sort((a, b) => a.fileName.localeCompare(b.fileName))
}
