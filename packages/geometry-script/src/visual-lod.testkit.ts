import { expect } from 'bun:test'
import { type Object3D, Raycaster, Vector3 } from 'three'
import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { runAutoLodPass } from './asset-compiler-pipeline'
import { compileGeometryScript } from './compile'

/** Shared by the visual-LOD tests: compile, decode the tier a viewer draws, count blocked rays. */
export type Ray = readonly [origin: Vector3, direction: Vector3, far?: number]
export type Tier = 'lod0' | 'lod1' | 'lod2'
export type TieredBuild = Pick<
  Awaited<ReturnType<typeof compileGeometryScript>>,
  'glb' | 'sidecars'
> & { manifest: Pick<Awaited<ReturnType<typeof compileGeometryScript>>['manifest'], 'lods'> }

/** The far tier of an asset whose box proxy would close a real opening. */
export const REUSE_LOD1 = { kind: 'reuse', level: 1 } as const
export const Y_AXIS = new Vector3(0, 1, 0)

export const compileAuto = (code: string) => compileGeometryScript({ code, lodPolicy: 'auto' })

export async function loadScene(glb: ArrayBuffer): Promise<Object3D> {
  const { scene } = await new GLTFLoader().parseAsync(glb, '')
  scene.updateMatrixWorld(true)
  return scene
}

/** Decodes the bytes a viewer draws at `tier`, following reuse links down to the base. */
export async function tierScene(build: TieredBuild, tier: Tier): Promise<Object3D> {
  const spec = tier === 'lod0' ? undefined : build.manifest.lods?.[tier]
  if (spec?.kind === 'mesh') return loadScene(build.sidecars![spec.artifact]!)
  if (spec?.kind === 'reuse' && spec.level === 1) return tierScene(build, 'lod1')
  return loadScene(build.glb)
}

export function countBlocked(
  scene: Object3D,
  rays: readonly Ray[],
  far = Number.POSITIVE_INFINITY,
) {
  return rays.filter(
    ([origin, direction, reach = far]) =>
      new Raycaster(origin, direction, 0, reach).intersectObject(scene, true).length > 0,
  ).length
}

/** Looks along -z at a panel standing in the xy plane. */
export const frontRay = (x: number, y: number): Ray => [new Vector3(x, y, 1), new Vector3(0, 0, -1)]

/** Looks inwards through segment `index` of a `segments`-sided cylinder standing on the origin. */
export function radialRay(index: number, segments: number, y: number, far?: number): Ray {
  const angle = ((index + 0.5) / segments) * Math.PI * 2
  const x = Math.sin(angle)
  const z = Math.cos(angle)
  return [new Vector3(x * 0.9, y, z * 0.9), new Vector3(-x, 0, -z), far]
}

/**
 * Every tier must let `open` rays through and stop every `solid` ray. The solid rays keep an
 * empty or displaced tier from passing.
 */
export async function expectSightlines(
  build: TieredBuild,
  open: readonly Ray[],
  solid: readonly Ray[],
  far?: number,
  tiers: readonly Tier[] = ['lod0', 'lod1', 'lod2'],
) {
  for (const tier of tiers) {
    const scene = await tierScene(build, tier)
    expect(countBlocked(scene, open, far), `${tier} open rays`).toBe(0)
    expect(countBlocked(scene, solid, far), `${tier} solid rays`).toBe(solid.length)
  }
}

/** Re-derives the tiers from the exported GLB, as an import without its script does. */
export async function replayLods(build: TieredBuild) {
  const result = await runAutoLodPass(await loadScene(build.glb), build.glb, { lodPolicy: 'auto' })
  if (!result) throw new Error('The replay produced no tiers')
  return result.lods
}

export const glbCodec = {
  encode: async (root: Object3D) => {
    const bytes = await new GLTFExporter().parseAsync(root, { binary: true })
    if (!(bytes instanceof ArrayBuffer)) throw new Error('Expected a binary GLB')
    return bytes
  },
  hash: async (bytes: ArrayBuffer) => new Bun.CryptoHasher('sha256').update(bytes).digest('hex'),
}
