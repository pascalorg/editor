import type { AnyNodeId, SceneDocument } from '@pascal-app/core'
import { Color, type Material, Mesh, type Object3D } from 'three'
import { INTENT_FOLLOWER_TINT } from '../engine/compiler/document-compiler'
import type { RenderCompiler } from '../engine/compiler/render-compiler'
import { CompilerStandIn } from '../engine/compiler/stand-in'
import { markHighlight, tintEmissive } from './editor-highlight'

type SceneRegistryLike = {
  nodes: Map<string, Object3D>
}

const legacyTintCache = new WeakMap<Material, Material>()

const activeLegacyPreviewCounts = new Map<string, number>()
const legacyPreviewListeners = new Set<(nodeId: string, active: boolean) => void>()

export function isLegacyIntentFollowerPreviewActive(nodeId: string): boolean {
  return (activeLegacyPreviewCounts.get(nodeId) ?? 0) > 0
}

export function getLegacyIntentFollowerPreviewIds(): ReadonlySet<string> {
  return new Set(activeLegacyPreviewCounts.keys())
}

export function hasActiveLegacyIntentFollowerPreview(): boolean {
  return activeLegacyPreviewCounts.size > 0
}

export function subscribeLegacyIntentFollowerPreview(
  listener: (nodeId: string, active: boolean) => void,
): () => void {
  legacyPreviewListeners.add(listener)
  return () => {
    legacyPreviewListeners.delete(listener)
  }
}

function acquireLegacyPreview(nodeId: string): void {
  const prev = activeLegacyPreviewCounts.get(nodeId) ?? 0
  activeLegacyPreviewCounts.set(nodeId, prev + 1)
  if (prev === 0) {
    for (const listener of legacyPreviewListeners) listener(nodeId, true)
  }
}

function releaseLegacyPreview(nodeId: string): void {
  const prev = activeLegacyPreviewCounts.get(nodeId) ?? 0
  if (prev <= 1) {
    activeLegacyPreviewCounts.delete(nodeId)
    if (prev === 1) {
      for (const listener of legacyPreviewListeners) listener(nodeId, false)
    }
  } else {
    activeLegacyPreviewCounts.set(nodeId, prev - 1)
  }
}

function legacyTintedMaterial(base: Material): Material {
  let cached = legacyTintCache.get(base)
  if (!cached) {
    cached = markHighlight(base.clone(), base)
    tintEmissive(cached, new Color(INTENT_FOLLOWER_TINT.color), INTENT_FOLLOWER_TINT.amount)
    legacyTintCache.set(base, cached)
  }
  return cached
}

/**
 * Mirrors transient datum drags onto legacy-rendered followers (legacy columns and walls)
 * by releasing them from batching, tinting their meshes, and translating rigid followers via
 * their `Object3D.position`, without rebuilding geometry and without touching or materializing
 * any `CompilerStandIn`.
 */
export function attachLegacyIntentFollowerPreview(
  document: SceneDocument,
  registry: SceneRegistryLike,
  compiler?: RenderCompiler,
): () => void {
  const activeHeld = new Set<string>()
  const savedMaterials = new Map<string, Map<Mesh, Material | Material[]>>()
  const savedPositions = new Map<
    string,
    {
      object: Object3D
      origin: readonly [number, number, number]
      baseNodePos: readonly [number, number, number] | null
    }
  >()

  const restoreTint = (id: string) => {
    const meshes = savedMaterials.get(id)
    if (!meshes) return
    for (const [mesh, original] of meshes) {
      mesh.material = original
    }
    savedMaterials.delete(id)
  }

  const restorePosition = (id: string) => {
    const entry = savedPositions.get(id)
    if (!entry) return
    savedPositions.delete(id)
    const live = document.get(id as AnyNodeId)
    const livePos =
      live && 'position' in live && Array.isArray(live.position)
        ? (live.position as readonly [number, number, number])
        : null
    if (
      entry.baseNodePos &&
      livePos &&
      (Math.abs(livePos[0] - entry.baseNodePos[0]) > 1e-6 ||
        Math.abs(livePos[1] - entry.baseNodePos[1]) > 1e-6 ||
        Math.abs(livePos[2] - entry.baseNodePos[2]) > 1e-6)
    ) {
      // Committed: let the node's own renderer reflect the settled position without flickering back.
      entry.object.position.set(
        entry.origin[0] + (livePos[0] - entry.baseNodePos[0]),
        entry.origin[1] + (livePos[1] - entry.baseNodePos[1]),
        entry.origin[2] + (livePos[2] - entry.baseNodePos[2]),
      )
      return
    }
    entry.object.position.set(entry.origin[0], entry.origin[1], entry.origin[2])
  }

  const sync = () => {
    const seedIds = new Set<string>()
    const mergedOverrides = new Map<string, Record<string, unknown>>()
    for (const [, preview] of document.transient.entries()) {
      for (const id of Object.keys(preview.transforms ?? {})) seedIds.add(id)
      for (const [id, patch] of Object.entries(preview.overrides ?? {})) {
        seedIds.add(id)
        const existing = mergedOverrides.get(id)
        mergedOverrides.set(id, existing ? { ...existing, ...patch } : { ...patch })
      }
    }

    const intentPreview =
      seedIds.size > 0
        ? document.previewIntentFollowers(seedIds, mergedOverrides)
        : { followers: new Set<string>(), rigid: new Map<string, [number, number, number]>() }

    const activeLegacyTints = new Set<string>()
    const activeLegacyRigid = new Set<string>()

    for (const id of intentPreview.followers) {
      if (compiler?.identity.nodes.has(id)) continue
      const obj = registry.nodes.get(id)
      // Never traverse or touch CompilerStandIn proxies — compiled nodes tint by address in RenderCompiler.
      if (!obj || obj instanceof CompilerStandIn) continue

      activeLegacyTints.add(id)
      if (!activeHeld.has(id)) {
        activeHeld.add(id)
        acquireLegacyPreview(id)
      }
      if (!savedMaterials.has(id)) {
        const meshes = new Map<Mesh, Material | Material[]>()
        obj.traverse((child) => {
          if (child instanceof CompilerStandIn || child.userData.compilerProxy) return
          if (!(child instanceof Mesh) || !child.material) return
          meshes.set(child, child.material)
          child.material = Array.isArray(child.material)
            ? child.material.map((entry) => legacyTintedMaterial(entry))
            : legacyTintedMaterial(child.material)
        })
        savedMaterials.set(id, meshes)
      }

      const shift = intentPreview.rigid.get(id)
      if (shift) {
        activeLegacyRigid.add(id)
        let saved = savedPositions.get(id)
        if (!saved || saved.object !== obj) {
          const node = document.get(id as AnyNodeId)
          saved = {
            object: obj,
            origin: [obj.position.x, obj.position.y, obj.position.z],
            baseNodePos:
              node && 'position' in node && Array.isArray(node.position)
                ? [node.position[0], node.position[1], node.position[2]]
                : null,
          }
          savedPositions.set(id, saved)
        }
        obj.position.set(
          saved.origin[0] + shift[0],
          saved.origin[1] + shift[1],
          saved.origin[2] + shift[2],
        )
      }
    }

    for (const id of [...savedMaterials.keys()]) {
      if (!activeLegacyTints.has(id)) restoreTint(id)
    }
    for (const id of [...savedPositions.keys()]) {
      if (!activeLegacyRigid.has(id)) restorePosition(id)
    }
    // Release batching holds after materials and transforms are restored so re-batching reads settled state.
    for (const id of [...activeHeld]) {
      if (!activeLegacyTints.has(id)) {
        activeHeld.delete(id)
        releaseLegacyPreview(id)
      }
    }
  }

  const stopTransient = document.transient.subscribe(sync)
  const stopDocument = document.subscribe(() => {
    if (savedMaterials.size > 0 || savedPositions.size > 0 || activeHeld.size > 0) sync()
  })

  return () => {
    stopTransient()
    stopDocument()
    for (const id of [...savedMaterials.keys()]) restoreTint(id)
    for (const id of [...savedPositions.keys()]) restorePosition(id)
    for (const id of [...activeHeld]) {
      activeHeld.delete(id)
      releaseLegacyPreview(id)
    }
  }
}
