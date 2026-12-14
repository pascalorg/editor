// The output directory: `manifest.json` and one `meshes/<id>.bin` per built node.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { TriangleSink, Vec3 } from './mesh'
import { sortKeysDeep } from './scene'

export const OUTPUT_FORMAT = 'pascal-headless-geometry@0'

export type Family = 'wall' | 'slab' | 'door' | 'stair' | 'stair-segment'
export type Part = { name: 'frame' | 'leaf'; firstTriangle: number; triangleCount: number }
export type Opening = {
  wallId: string
  center: Vec3
  axis: Vec3
  normal: Vec3
  width: number
  height: number
  clearWidth: number
  operationState: number
}
export type Entry = {
  kind: Family
  levelId: string
  status: 'ok' | 'unsupported' | 'none'
  reason?: string
  producedBy?: string
  mesh?: {
    file: string
    sha256: string
    vertexCount: number
    triangleCount: number
    bounds: { min: Vec3; max: Vec3 }
  }
  parts?: Part[]
  opening?: Opening
}

/** Positions as little-endian Float32, then indices as little-endian Uint32, no header. */
export function meshBytes(sink: TriangleSink): Uint8Array {
  const vertexCount = sink.positions.length / 3
  const bytes = new Uint8Array(12 * vertexCount + 4 * sink.indices.length)
  const view = new DataView(bytes.buffer)
  sink.positions.forEach((value, i) => {
    view.setFloat32(4 * i, value, true)
  })
  sink.indices.forEach((value, i) => {
    view.setUint32(12 * vertexCount + 4 * i, value, true)
  })
  return bytes
}

/** The mesh record of `bytes`, bounds read back from the Float32 values as written. */
export function meshRecord(id: string, bytes: Uint8Array, vertexCount: number) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const min: Vec3 = [Infinity, Infinity, Infinity]
  const max: Vec3 = [-Infinity, -Infinity, -Infinity]
  for (let i = 0; i < 3 * vertexCount; i++) {
    const value = view.getFloat32(4 * i, true)
    min[i % 3] = Math.min(min[i % 3]!, value)
    max[i % 3] = Math.max(max[i % 3]!, value)
  }
  return {
    file: `meshes/${id}.bin`,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    vertexCount,
    triangleCount: (bytes.byteLength - 12 * vertexCount) / 12,
    bounds: { min, max },
  }
}

/**
 * Writes the manifest (keys sorted at every depth) and the mesh files. Earlier output in `dir`
 * (a previous `manifest.json` and `meshes/*.bin`) is removed first, so the directory holds this
 * run's files only.
 */
export function writeOutput(
  dir: string,
  manifest: Record<string, unknown>,
  files: ReadonlyMap<string, Uint8Array>,
): void {
  const meshes = join(dir, 'meshes')
  mkdirSync(meshes, { recursive: true })
  for (const name of readdirSync(meshes))
    if (name.endsWith('.bin')) rmSync(join(meshes, name), { force: true })
  const manifestPath = join(dir, 'manifest.json')
  if (existsSync(manifestPath)) rmSync(manifestPath)
  for (const [file, bytes] of files) writeFileSync(join(dir, file), bytes)
  writeFileSync(manifestPath, `${JSON.stringify(sortKeysDeep(manifest), null, 2)}\n`)
}
