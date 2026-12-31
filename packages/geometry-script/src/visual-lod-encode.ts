import type { ManifestLodsV1, TierCost, VisualTier } from '@pascal-app/core/schema'
import { MeshoptSimplifier } from 'meshoptimizer/simplifier'
import * as THREE from 'three'
import { costOf, type GlbStats, readGlb } from './visual-lod-cost'
import { type Candidate, makeVisualCandidates } from './visual-lods'

type Rejection = {
  level: 'base' | 'mid' | 'far'
  reason:
    | 'ineligible'
    | 'empty'
    | 'unsupported'
    | 'export'
    | 'triangle'
    | 'group'
    | 'byte'
    | 'transparent'
    | 'sparse'
    | 'bounds'
  cost?: TierCost
  target?: number
}
type Encode = (root: THREE.Object3D) => Promise<ArrayBuffer>
type Hash = (bytes: ArrayBuffer) => Promise<string>
type StaticScene = { meshes: THREE.Mesh[]; bounds: THREE.Box3 }

/**
 * Names a tier until the host hashes it, where the compiler has no WebCrypto. As long as the hash
 * that replaces it, so a manifest compacted to its byte limit still fits, and never a valid one, so
 * no node stores it.
 */
const pendingArtifact = (level: 1 | 2) => `pending-lod-${level}`.padEnd(64, '-')

async function decodeStatic(
  base: ArrayBuffer,
  doc: GlbStats,
): Promise<StaticScene | Rejection['reason']> {
  if (
    doc.animations?.length ||
    doc.skins?.length ||
    doc.nodes?.some((n) => n.skin !== undefined) ||
    doc.meshes?.some((mesh) => mesh.primitives.some((p) => p.targets?.length))
  )
    return 'ineligible'
  if (
    !MeshoptSimplifier.supported ||
    doc.meshes?.some((mesh) => mesh.primitives.some((p) => (p.mode ?? 4) !== 4)) ||
    [...(doc.images ?? []), ...(doc.buffers ?? [])].some(
      (entry) => entry.uri && !entry.uri.startsWith('data:'),
    )
  )
    return 'unsupported'
  if (!doc.meshes?.length || !doc.nodes?.length) return 'empty'
  const { MeshoptDecoder } = await import('meshoptimizer/decoder')
  const reader = new (await import('three/addons/loaders/GLTFLoader.js')).GLTFLoader()
  if (!reader.meshoptDecoder) reader.setMeshoptDecoder(MeshoptDecoder)
  const { scene, animations } = await reader.parseAsync(base, '')
  const meshes: THREE.Mesh[] = []
  let gated = animations.length > 0
  scene.updateMatrixWorld(true)
  scene.traverseVisible((object) => {
    const mesh = object as THREE.Mesh
    if (
      (object as THREE.Light).isLight ||
      (mesh as THREE.SkinnedMesh).isSkinnedMesh ||
      /^(cutout|cut:wall|cut:slab|cut:ceiling|collider)$/.test(object.userData.name ?? object.name)
    )
      gated = true
    if (mesh.isMesh) meshes.push(mesh)
  })
  if (gated) return 'ineligible'
  const bounds = new THREE.Box3().setFromObject(scene)
  if (!meshes.length || bounds.isEmpty()) return 'empty'
  if (![...bounds.min.toArray(), ...bounds.max.toArray()].every(Number.isFinite))
    return 'unsupported'
  return { meshes, bounds }
}

/** What a generated or authored tier may cost beside its base. */
export const tierCaps = (level: 'mid' | 'far', lod0: TierCost) =>
  level === 'mid'
    ? {
        triangles: 0.35 * lod0.drawnTriangles,
        bytes: Math.min(524288, 0.5 * lod0.storedBytes),
      }
    : {
        triangles: Math.min(48, lod0.drawnTriangles),
        bytes: Math.min(16384, lod0.storedBytes),
      }

type MeshTier = Extract<VisualTier, { kind: 'mesh' }>
type StaticOptions = {
  /** Encode with the same storage codec as the immutable base. */
  encode: Encode
  hash: Hash
}

export async function encodeVisualLods(
  base: ArrayBuffer,
  candidates: (Candidate | null)[],
  encode: Encode,
  hash: Hash,
  automatic = candidates,
) {
  return encodeTiers(base, costOf(base), candidates, automatic, { encode, hash })
}

async function encodeTiers(
  base: ArrayBuffer,
  lod0: TierCost,
  candidates: (Candidate | null)[],
  automatic: (Candidate | null)[],
  options: StaticOptions,
) {
  const sidecars: Record<string, ArrayBuffer> = {}
  const rejections: Rejection[] = []
  let scene: StaticScene | undefined
  const attempt = async (option: Candidate, level: 'mid' | 'far', target?: number) => {
    let data: ArrayBuffer
    let cost: TierCost
    try {
      data = await options.encode(option.root)
      cost = costOf(data)
    } catch {
      rejections.push({ level, reason: 'export', target })
      return
    }
    const mid = level === 'mid'
    const proxy = level === 'far'
    const { triangles, bytes } = tierCaps(level, lod0)
    const reasons: Rejection['reason'][] = []
    if (!cost.drawnTriangles) reasons.push('empty')
    if (cost.drawGroups > lod0.drawGroups || (proxy && cost.drawGroups !== 1)) reasons.push('group')
    if (cost.drawnTriangles > triangles) reasons.push('triangle')
    if (cost.storedBytes > bytes) reasons.push('byte')
    if (reasons.length) {
      for (const reason of reasons) rejections.push({ level, reason, target, cost })
      return
    }
    const artifact = (await options.hash(data)) || pendingArtifact(mid ? 1 : 2)
    const tier: MeshTier = { kind: 'mesh', artifact, slotIds: option.slots, cost }
    sidecars[artifact] = data
    return tier
  }
  const select = async (index: 0 | 1, fallback?: Candidate | null): Promise<VisualTier> => {
    const level = index ? 'far' : 'mid'
    const reuse: VisualTier = { kind: 'reuse', level: index }
    if (!index && lod0.drawnTriangles <= 48) {
      rejections.push({ level, reason: 'ineligible' })
      return reuse
    }
    for (const option of new Set([candidates[index], automatic[index], fallback])) {
      if (option === undefined) continue
      if (option === null) return { kind: 'cull' }
      if (option.reuse) {
        if (option.reason) rejections.push({ level, reason: option.reason })
        return reuse
      }
      const tier = await attempt(option, level)
      if (tier) return tier
    }
    return reuse
  }
  let proxy: Candidate | null | undefined
  const decimate = async () => {
    const level = 'mid'
    try {
      // Only decode a compiled script after both its authored and construction-aware mids fail.
      if (!scene) {
        const decoded = await decodeStatic(base, readGlb(base))
        if (typeof decoded === 'string') {
          rejections.push({ level, reason: decoded })
          return
        }
        scene = decoded
      }
      for (const target of [0.27, 0.3]) {
        const [candidate, far] = await makeVisualCandidates(scene.meshes, scene.bounds, target)
        proxy = far
        if (!candidate) {
          rejections.push({ level, reason: 'empty', target })
          return
        }
        const box = new THREE.Box3().setFromObject(candidate.root)
        const tolerance = Math.max(0.001, scene.bounds.getSize(new THREE.Vector3()).length() * 0.04)
        if (
          box.min.distanceTo(scene.bounds.min) > tolerance ||
          box.max.distanceTo(scene.bounds.max) > tolerance
        ) {
          rejections.push({ level, reason: 'bounds', target })
          continue
        }
        const tier = await attempt(candidate, level, target)
        if (tier) return tier
      }
    } catch {
      rejections.push({ level, reason: 'unsupported' })
    }
  }
  let lod1 = await select(0)
  if (lod1.kind === 'reuse' && lod0.drawnTriangles > 48) lod1 = (await decimate()) ?? lod1
  const lod2 = await select(1, candidates.length ? undefined : proxy)
  const lods: ManifestLodsV1 = { version: 1, generatorVersion: 1, lod0, lod1, lod2 }
  return { sidecars, lods, rejections }
}
