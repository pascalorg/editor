import type { ManifestLodsV1 } from '@pascal-app/core/schema'
import * as THREE from 'three'
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js'
import {
  AUTO_LOD_TRIANGLE_THRESHOLD,
  fillMissingLods,
  HEAVY_REPEAT_WITHOUT_LOD_THRESHOLD,
  type LodPolicy,
  resolveLodPolicy,
} from './auto-lod'
import {
  assetMeshes,
  runAutoUvPass,
  type UvStretchDiagnostic,
  uvStretchDiagnostics,
} from './auto-uv'
import { dropUndrawnInstances } from './instances'
import { GEOMETRY_SCRIPT_LIMITS } from './limits'
import {
  type EncodedLods,
  encoderRejection,
  type LodRejectedDiagnostic,
  LodRejection,
} from './lod-rejection'
import { encodeVisualLods } from './visual-lod-encode'
import { compactDrawRange, makeVisualCandidates } from './visual-lods'

export { GEOMETRY_SCRIPT_LIMITS }

export type AssetCompilerPipelineOptions = {
  autoUv?: boolean
  autoLod?: boolean
  lodPolicy?: LodPolicy
  repeatCount?: number
  /**
   * Milliseconds the automatic visual tiers may take before the build answers its LOD0 alone, with
   * `lodDeferred`; `compileDeferredLods` (compile.ts), or a compile without a budget, then makes them. Omitted,
   * the tiers are always made. Their steps cannot be interrupted, so a mesh too heavy for the budget
   * is not started, and the clock is read between the steps of a lighter one. Tiers the script
   * authors (`buildLod`) are kept either way.
   */
  lodBudgetMs?: number
  /** Leave the automatic visual tiers to `compileDeferredLods`, whatever they would cost. */
  deferLod?: boolean
}

/**
 * Stored triangles whose automatic tiers take about a millisecond, on the slow side of what a
 * loaded machine measured: a carved facade of many open and pierced meshes.
 */
const LOD_TRIANGLES_PER_MS = 6

type HeavyRepeatDiagnostic = {
  severity: 'warning'
  code: 'heavy_geometry_repeated_without_lod'
  drawnTriangles: number
  repeatCount: number
  lodPolicy: LodPolicy
  message: string
}

type LodFailedDiagnostic = { severity: 'warning'; code: 'visual_lods_failed'; message: string }

export type AssetCompilerDiagnostic =
  | HeavyRepeatDiagnostic
  | LodFailedDiagnostic
  | LodRejectedDiagnostic
  | UvStretchDiagnostic

export function collectHeavyRepeatDiagnostics({
  drawnTriangles,
  repeatCount = 1,
  lodPolicy = 'auto',
  lods,
}: {
  drawnTriangles: number
  repeatCount?: number
  lodPolicy?: LodPolicy
  lods?: ManifestLodsV1
}): HeavyRepeatDiagnostic[] {
  if (
    drawnTriangles <= AUTO_LOD_TRIANGLE_THRESHOLD ||
    repeatCount <= HEAVY_REPEAT_WITHOUT_LOD_THRESHOLD ||
    lods?.lod1.kind === 'mesh'
  )
    return []
  return [
    {
      severity: 'warning',
      code: 'heavy_geometry_repeated_without_lod',
      drawnTriangles,
      repeatCount,
      lodPolicy,
      message: `Asset draws ${drawnTriangles} triangles and has ${repeatCount} copies without a cheaper LOD. Consider authoring buildLod().`,
    },
  ]
}

export function pipelineOptions(
  input: {
    pipeline?: AssetCompilerPipelineOptions
    lodPolicy?: LodPolicy
    repeatCount?: number
    lodBudgetMs?: number
    deferLod?: boolean
  },
  scriptPolicy?: unknown,
): AssetCompilerPipelineOptions {
  const { lodPolicy = scriptPolicy } = input.pipeline ?? {}
  return {
    ...input.pipeline,
    lodPolicy: resolveLodPolicy(input.lodPolicy === undefined ? lodPolicy : input.lodPolicy),
    repeatCount: input.repeatCount ?? input.pipeline?.repeatCount,
    lodBudgetMs: input.lodBudgetMs ?? input.pipeline?.lodBudgetMs,
    deferLod: input.deferLod ?? input.pipeline?.deferLod,
  }
}

// GLTFExporter writes binaries through FileReader, which Bun and Node lack.
function ensureFileReader() {
  const g = globalThis as { FileReader?: unknown }
  if (g.FileReader) return
  g.FileReader = class {
    result: ArrayBuffer | string | null = null
    onloadend: (() => void) | null = null
    readAsArrayBuffer(blob: Blob) {
      void blob.arrayBuffer().then((buffer) => {
        this.result = buffer
        this.onloadend?.()
      })
    }
    readAsDataURL(blob: Blob) {
      void blob.arrayBuffer().then((buffer) => {
        this.result = `data:${blob.type};base64,${Buffer.from(buffer).toString('base64')}`
        this.onloadend?.()
      })
    }
  }
}

async function exportGlb(
  root: THREE.Object3D,
  animations: THREE.AnimationClip[],
): Promise<ArrayBuffer> {
  ensureFileReader()
  const result = await new GLTFExporter().parseAsync(root, {
    binary: true,
    onlyVisible: false,
    animations,
  })
  if (!(result instanceof ArrayBuffer))
    throw new Error('GLB export returned JSON instead of binary')
  return result
}

export async function digest(bytes: BufferSource): Promise<string> {
  // An opaque-origin sandbox has no WebCrypto; its host hashes what it receives.
  if (!globalThis.crypto?.subtle) return ''
  const hash = await crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0')).join('')
}

export { type AutoUvReport, runAutoUvPass } from './auto-uv'

type Candidates = Awaited<ReturnType<typeof makeVisualCandidates>>
/** Null ends the encoder's search, so nothing automatic is attempted. */
const NO_TIERS: Candidates = [null, null]

export function effectiveRepeatCount(meshes: THREE.Mesh[], hint = 1) {
  return meshes.reduce((count, mesh) => {
    const instanced = mesh as THREE.InstancedMesh
    return instanced.isInstancedMesh ? Math.max(count, instanced.count) : count
  }, hint)
}

/** The tiers are made of meshes alone, so one made automatically would drop these. */
function drawsLinesOrPoints(root: THREE.Object3D) {
  let found = false
  root.traverseVisible((object) => {
    if ((object as THREE.Line).isLine || (object as THREE.Points).isPoints) found = true
  })
  return found
}

export async function prepareAssetPipeline(
  root: THREE.Object3D,
  options: AssetCompilerPipelineOptions = {},
  scene: { eligible: boolean; bounds: THREE.Box3 },
) {
  const policy = resolveLodPolicy(options.lodPolicy)
  // GLTFExporter uses onlyVisible: false for assets with animated visibility.
  const heal = (tree: THREE.Object3D, derived?: boolean) =>
    options.autoUv === false ? undefined : runAutoUvPass(tree, true, derived)
  // Counted as authored: synthesizing UVs can split a repeat into one InstancedMesh per scale.
  const repeatCount = effectiveRepeatCount(assetMeshes(root), options.repeatCount)
  const uvReport = heal(root)
  const stretched = uvStretchDiagnostics(root)
  const rejected: LodRejectedDiagnostic[] = []
  const rejectLod = (tier: 1 | 2, error: unknown) => {
    const why = error instanceof Error ? error.message : String(error)
    rejected.push({
      severity: 'warning',
      code: 'lod_proxy_rejected',
      tier,
      ...(error instanceof LodRejection && error.caps),
      message: `buildLod(${tier}) was not kept: ${why}. LOD${tier} falls back to Pascal's automatic tier, or to a finer one when there is none.`,
    })
  }
  const readRejections = (result: EncodedLods) => {
    for (const tier of [1, 2] as const) {
      const authored = candidates[tier - 1] !== automatic[tier - 1]
      const rejection = authored && encoderRejection(tier, result)
      if (rejection) rejectLod(tier, rejection)
    }
    return result
  }
  // The tiers never cost a build its base: whatever they cannot take leaves it without them.
  const failures: LodFailedDiagnostic[] = []
  const failed = (error: unknown) => {
    const reason = error instanceof Error ? error.message : String(error)
    failures.push({
      severity: 'warning',
      code: 'visual_lods_failed',
      message: `The base model is complete, but its automatic visual tiers failed: ${reason}`,
    })
  }
  let auto = options.autoLod !== false && policy === 'auto' && !drawsLinesOrPoints(root)
  const budgetMs = options.deferLod ? 0 : (options.lodBudgetMs ?? Number.POSITIVE_INFINITY)
  const deadline = performance.now() + budgetMs
  const defer = auto && storedTriangles(scene.meshes) > budgetMs * LOD_TRIANGLES_PER_MS
  // Null ends the encoder's search before its built-in GLB decimator. Keep the two
  // slots available to validated buildLod hooks even when automation is disabled.
  let candidates: Candidates = scene.eligible ? [null, null] : []
  if (scene.eligible && auto && !defer) {
    try {
      candidates = await makeVisualCandidates(assetMeshes(root), scene.bounds)
    } catch (error) {
      auto = false
      failed(error)
    }
  }
  const automatic = candidates.slice()
  const encode = (tree: THREE.Object3D) => {
    checkVisualBudget(assetMeshes(tree, { includeHidden: true }))
    // Only a buildLod tier has a layout of its own; every other one was made from a healed model.
    heal(tree, !candidates.some((c, i) => c?.root === tree && c !== automatic[i]))
    return exportGlb(tree, [])
  }
  return {
    uvReport,
    heal,
    candidates,
    /** Record that a tier `buildLod` made was not kept, and why. */
    rejectLod,
    diagnostics: (
      drawnTriangles: number,
      visual?: { lods: ManifestLodsV1; lodDeferred?: true } | null,
    ): AssetCompilerDiagnostic[] => [
      ...stretched,
      ...failures,
      ...rejected,
      // A deferred tier is on its way, so its author is not told to write one.
      ...(visual?.lodDeferred
        ? []
        : collectHeavyRepeatDiagnostics({
            drawnTriangles,
            repeatCount,
            lodPolicy: options.lodPolicy,
            lods: visual?.lods,
          })),
    ],
    exportBase(clips: THREE.AnimationClip[] = []) {
      heal(root)
      return exportGlb(root, clips)
    },
    async encodeLods(glb: ArrayBuffer) {
      if (!candidates.length) return null
      try {
        const late = defer || (auto && performance.now() > deadline)
        if (!auto || late) {
          const authored = candidates.map((tier, i) => (tier === automatic[i] ? null : tier))
          const result = readRejections(
            await encodeVisualLods(glb, authored, encode, digest, NO_TIERS),
          )
          const { lods } = result
          if (lods.lod1.kind !== 'mesh') lods.lod1 = { kind: 'reuse', level: 0 }
          if (lods.lod2.kind !== 'mesh')
            lods.lod2 = { kind: 'reuse', level: late && lods.lod1.kind !== 'mesh' ? 0 : 1 }
          const missing = lods.lod1.kind !== 'mesh' || lods.lod2.kind !== 'mesh'
          return { ...result, ...(late && missing && { lodDeferred: true as const }) }
        }
        const result = readRejections(
          await encodeVisualLods(glb, candidates, encode, digest, automatic),
        )
        const { lods } = result
        const unfinished =
          performance.now() > deadline ||
          (await fillMissingLods(
            result,
            glb,
            assetMeshes(root),
            scene.bounds,
            automatic[1],
            encode,
            digest,
            deadline,
          ))
        const missing = lods.lod1.kind === 'reuse' || lods.lod2.kind === 'reuse'
        return { ...result, ...(unfinished && missing && { lodDeferred: true as const }) }
      } catch (error) {
        failed(error)
        return null
      }
    },
  }
}

function storedTriangles(meshes: THREE.Mesh[]) {
  const geometries = new Set(meshes.map((mesh) => mesh.geometry))
  let indices = 0
  for (const g of geometries) indices += g.index?.count ?? g.getAttribute('position').count
  return indices / 3
}

// Standalone replays and generated tiers do not go through finishBuild's convention checks.
function checkVisualBudget(meshes: THREE.Mesh[]) {
  const materials = new Set<THREE.Material>()
  let triangles = 0,
    instances = 0,
    drawnTriangles = 0
  for (const mesh of meshes) {
    const { geometry } = mesh
    const count = (geometry.index?.count ?? geometry.getAttribute('position').count) / 3
    const instanced = mesh as THREE.InstancedMesh
    const copies = instanced.isInstancedMesh ? instanced.count : 1
    triangles += count
    drawnTriangles += count * copies
    if (instanced.isInstancedMesh) instances += copies
    for (const material of [mesh.material].flat()) materials.add(material)
  }
  const stats = {
    triangles,
    instances,
    drawnTriangles,
    materials: materials.size,
  }
  for (const key of Object.keys(stats) as (keyof typeof stats)[]) {
    const limit = GEOMETRY_SCRIPT_LIMITS[key]
    if (stats[key] > limit) throw new Error(`${stats[key]} ${key} exceeds the ${limit} limit`)
  }
  return drawnTriangles
}

async function prepareReplay(source: THREE.Object3D, options: AssetCompilerPipelineOptions) {
  const root = dropUndrawnInstances(source.clone())
  root.updateMatrixWorld(true)
  const meshes = assetMeshes(root)
  const exported = assetMeshes(root, { includeHidden: true })
  const copies = new Map<THREE.BufferGeometry, THREE.BufferGeometry>()
  const bounds = new THREE.Box3()
  for (const mesh of exported) {
    const g = mesh.geometry
    const owned = copies.get(g) ?? compactDrawRange(g) ?? g.clone()
    copies.set(g, owned)
    mesh.geometry = owned
  }
  const drawnTriangles = checkVisualBudget(exported)
  for (const mesh of meshes) {
    const instanced = mesh as THREE.InstancedMesh
    const shape = instanced.isInstancedMesh ? instanced : mesh.geometry
    shape.computeBoundingBox()
    bounds.union(shape.boundingBox!.clone().applyMatrix4(mesh.matrixWorld))
  }
  if (bounds.isEmpty()) throw new Error('No visible meshes to compile')
  const eligible =
    !root.animations.length &&
    !meshes.some(
      (m) =>
        (m as THREE.SkinnedMesh).isSkinnedMesh || Object.keys(m.geometry.morphAttributes).length,
    )
  const passes = await prepareAssetPipeline(root, options, { bounds, eligible })
  return { passes, drawnTriangles }
}

/** Rebuild visual tiers against a previously encoded base, leaving its bytes untouched. */
export async function runAutoLodPass(
  source: THREE.Object3D,
  glb: ArrayBuffer,
  options: AssetCompilerPipelineOptions = {},
) {
  const { passes } = await prepareReplay(source, options)
  return passes.encodeLods(glb)
}

/** Replay an already assembled asset in its original frame, without mutating the caller's scene. */
export async function compileAssetPipeline(
  source: THREE.Object3D,
  options: AssetCompilerPipelineOptions = {},
) {
  const { passes, drawnTriangles } = await prepareReplay(source, options)
  const glb = await passes.exportBase(source.animations)
  const visual = await passes.encodeLods(glb)
  return {
    glb,
    uvReport: passes.uvReport,
    lods: visual?.lods,
    sidecars: visual?.sidecars ?? {},
    ...(visual?.lodDeferred && { lodDeferred: true as const }),
    diagnostics: passes.diagnostics(drawnTriangles, visual),
  }
}
