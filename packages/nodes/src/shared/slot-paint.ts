import {
  type AnyNode,
  type AnyNodeId,
  generateSceneMaterialId,
  type MaterialSchema,
  type MaterialTarget,
  nodeRegistry,
  type PaintCapability,
  type PaintPreviewArgs,
  type PaintResolveArgs,
  parseMaterialRef,
  type SceneMaterial,
  type SceneMaterialId,
  sceneRegistry,
  slotDefaultPaintMaterial,
  slotPaintMaterial,
  toSceneMaterialRef,
  useScene,
} from '@pascal-app/core'
import {
  createMaterial,
  createMaterialFromPresetRef,
  registerMaterialCacheCleanup,
  setSurfaceRaycastLayers,
  useViewer,
} from '@pascal-app/viewer'
import type { CompilerStandIn } from '@pascal-app/viewer/engine'
import { type Material, type Mesh, type Object3D, Raycaster } from 'three'
import { swapPreviewMaterial } from './swap-preview-material'

/**
 * Shared paint capability for procedural kinds on the unified slot model
 * (`node.slots: Record<slotId, MaterialRef>` + the shared scene-material
 * palette) — the same data shape items derive from their GLB and the shelf
 * declares via `capabilities.slots`. `surface-paint.ts` configures this helper
 * for kinds whose entire rendered subtree is one paintable surface.
 *
 * The commit / resolve / effective-material logic is identical across kinds;
 * only the slot-resolution from a pointer hit and the mesh preview differ, so
 * those are injected per kind.
 */

let materialCacheGeneration = 0
registerMaterialCacheCleanup(() => {
  materialCacheGeneration++
})

const previewCounts = new Map<string, number>()
const previewListeners = new Set<(nodeId: string) => void>()

export function isSlotPaintPreviewActive(nodeId: string): boolean {
  return previewCounts.has(nodeId)
}

export function subscribeSlotPaintPreviews(listener: (nodeId: string) => void): () => void {
  previewListeners.add(listener)
  return () => {
    previewListeners.delete(listener)
  }
}

export function beginSlotPaintPreview(nodeId: string): () => void {
  const count = previewCounts.get(nodeId) ?? 0
  previewCounts.set(nodeId, count + 1)
  try {
    if (count === 0) for (const listener of previewListeners) listener(nodeId)
  } catch (error) {
    if (count === 0) previewCounts.delete(nodeId)
    else previewCounts.set(nodeId, count)
    throw error
  }
  return () => {
    const remaining = (previewCounts.get(nodeId) ?? 1) - 1
    if (remaining > 0) previewCounts.set(nodeId, remaining)
    else {
      previewCounts.delete(nodeId)
      for (const listener of previewListeners) listener(nodeId)
    }
  }
}

/**
 * Releases `nodeId` from the node batch for the duration of a paint hover
 * preview (including `matching` / `room` sibling targets), runs `apply`, and
 * returns a restore callback whose `.commit()` marks the node dirty instead of
 * putting back the old material.
 */
export function withSlotPaintPreview(
  nodeId: string,
  apply: () => (() => void) | null,
): ((() => void) & { commit: () => void }) | null {
  const end = beginSlotPaintPreview(nodeId)
  let restore: (() => void) | null
  try {
    restore = apply()
  } catch (error) {
    end()
    throw error
  }
  if (!restore) {
    end()
    return null
  }
  let ended = false
  const finish = (committed: boolean) => {
    if (ended) return
    ended = true
    try {
      if (committed) useScene.getState().markDirty(nodeId as AnyNodeId)
      else restore()
    } finally {
      end()
    }
  }
  return Object.assign(() => finish(false), { commit: () => finish(true) })
}

type SlotsNode = AnyNode & { slots?: Record<string, string> }

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (typeof a !== typeof b) return false
  if (a === null || b === null) return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    for (let index = 0; index < a.length; index += 1) {
      if (!deepEqual(a[index], b[index])) return false
    }
    return true
  }
  if (typeof a === 'object') {
    const aRecord = a as Record<string, unknown>
    const bRecord = b as Record<string, unknown>
    const aKeys = Object.keys(aRecord)
    const bKeys = Object.keys(bRecord)
    if (aKeys.length !== bKeys.length) return false
    for (const key of aKeys) {
      if (!Object.hasOwn(bRecord, key)) return false
      if (!deepEqual(aRecord[key], bRecord[key])) return false
    }
    return true
  }
  return false
}

function findMatchingSceneMaterial(
  materials: Record<SceneMaterialId, SceneMaterial>,
  material: MaterialSchema,
): SceneMaterial | null {
  for (const sceneMaterial of Object.values(materials)) {
    if (deepEqual(sceneMaterial.material, material)) return sceneMaterial
  }
  return null
}

export type SlotPaintMaterialResolution = {
  ref: string | undefined
  newSceneMaterial: SceneMaterial | null
}

export function resolveSlotPaintMaterialRef(
  materials: Record<SceneMaterialId, SceneMaterial>,
  material: MaterialSchema | undefined,
  materialPreset: string | undefined,
): SlotPaintMaterialResolution | null {
  if (material === undefined && materialPreset === undefined) {
    return { ref: undefined, newSceneMaterial: null }
  }
  if (materialPreset) return { ref: materialPreset, newSceneMaterial: null }
  if (!material) return null

  const existing = findMatchingSceneMaterial(materials, material)
  if (existing) return { ref: toSceneMaterialRef(existing.id), newSceneMaterial: null }

  const id = generateSceneMaterialId()
  return {
    ref: toSceneMaterialRef(id),
    newSceneMaterial: {
      id,
      name: `Material ${Object.keys(materials).length + 1}`,
      material,
    },
  }
}

function commitSlotPaint(
  node: SlotsNode,
  role: string,
  material: MaterialSchema | undefined,
  materialPreset: string | undefined,
): void {
  const nodeId = node.id as AnyNodeId
  const state = useScene.getState()
  const currentNode = (useScene.document.get(nodeId) as SlotsNode | undefined) ?? node
  const resolution = resolveSlotPaintMaterialRef(state.materials, material, materialPreset)
  if (!resolution) return
  const { ref, newSceneMaterial } = resolution

  const nextSlots = { ...(currentNode.slots ?? {}) }
  if (ref) nextSlots[role] = ref
  else delete nextSlots[role]

  if (newSceneMaterial) {
    // Creating the scene material and setting the slot ref are one logical
    // edit, so apply both in a single `set` — zundo records one history entry,
    // and one undo removes both the ref and its (now orphaned) material.
    const sceneMaterial = newSceneMaterial
    useScene.setState((s) => {
      if (s.readOnly) return s
      const node2 = s.nodes[nodeId] as SlotsNode | undefined
      if (!node2) return s
      return {
        materials: { ...s.materials, [sceneMaterial.id as SceneMaterialId]: sceneMaterial },
        nodes: {
          ...s.nodes,
          [nodeId]: { ...node2, slots: nextSlots } as AnyNode,
        },
      }
    })
    useScene.getState().markDirty(nodeId)
    return
  }

  state.updateNode(nodeId, { slots: nextSlots } as Partial<AnyNode>)
}

/** Preview material for a slot paint — mirrors the commit's resolution. */
export function buildSlotPreviewMaterial(
  material: MaterialSchema | undefined,
  materialPreset: string | undefined,
  materials: Record<SceneMaterialId, SceneMaterial> = useScene.getState().materials,
): Material | null {
  const shading = useViewer.getState().shading
  if (materialPreset) {
    const parsed = parseMaterialRef(materialPreset)
    if (parsed?.kind === 'scene') {
      const sceneMaterial = materials[parsed.id as SceneMaterialId]
      return sceneMaterial ? createMaterial(sceneMaterial.material, shading) : null
    }
    return createMaterialFromPresetRef(materialPreset, shading)
  }
  if (material) return createMaterial(material, shading)
  return null
}

/**
 * Preview for kinds whose meshes are produced by `def.geometry` and tagged
 * with `userData.slotId` (+ `__fromGeometry`). Swaps every builder mesh whose
 * slot matches `role`, leaving hosted-child meshes (which can carry a colliding
 * `userData.slotId` from their own GLB) untouched.
 */
export function previewGeometrySlot(
  args: PaintPreviewArgs,
  matches: (meshRole: string, mesh: Mesh) => boolean = (meshRole) => meshRole === args.role,
): (() => void) | null {
  const { root, material, materialPreset } = args
  const preview = buildSlotPreviewMaterial(material, materialPreset)
  if (!preview) return () => {}

  const generation = materialCacheGeneration
  const restores: Array<() => void> = []
  ;(root as Object3D).traverse((object) => {
    const mesh = object as Mesh
    if (!mesh.isMesh) return
    const userData = mesh.userData as {
      slotId?: string | null
      paintRole?: string
      __fromGeometry?: boolean
    }
    if (userData.__fromGeometry !== true) return
    const meshRole = userData.paintRole ?? userData.slotId
    if (!(meshRole && matches(meshRole, mesh))) return
    restores.push(swapPreviewMaterial(mesh, preview))
  })

  if (restores.length === 0) return null
  return () => {
    if (generation !== materialCacheGeneration) {
      useScene.getState().markDirty(args.node.id as AnyNodeId)
      return
    }
    for (let index = restores.length - 1; index >= 0; index -= 1) restores[index]?.()
  }
}

/**
 * Preview for kinds whose meshes are built by a viewer system (window, door)
 * and tagged with `userData.slotId` — no `__fromGeometry` marker and no hosted
 * children to guard against, so it swaps every mesh whose slot matches `role`.
 */
export function previewSlotByUserData(args: PaintPreviewArgs): (() => void) | null {
  const { role, root, material, materialPreset } = args
  const preview = buildSlotPreviewMaterial(material, materialPreset)
  if (!preview) return () => {}

  if (root.userData.compilerStandIn) {
    const frame = root as CompilerStandIn
    return frame.compiler.previewMaterials(frame.nodeId, (part) =>
      (part.metadata?.slotId ?? part.materialSlot) === role ? preview : null,
    )
  }
  const generation = materialCacheGeneration
  const restores: Array<() => void> = []
  ;(root as Object3D).traverse((object) => {
    const mesh = object as Mesh
    if (!mesh.isMesh) return
    if ((mesh.userData as { slotId?: string | null }).slotId !== role) return
    restores.push(swapPreviewMaterial(mesh, preview))
  })

  if (restores.length === 0) return null
  return () => {
    if (generation !== materialCacheGeneration) {
      useScene.getState().markDirty(args.node.id as AnyNodeId)
      return
    }
    for (let index = restores.length - 1; index >= 0; index -= 1) restores[index]?.()
  }
}

// Reused across calls — set from the pointer ray each time.
const subtreeRaycaster = new Raycaster()
setSurfaceRaycastLayers(subtreeRaycaster.layers)

/**
 * Resolve the slot for a kind whose paint hit lands on a proud opening proxy
 * (door/window: a 1m-deep invisible cutout that wins the scene raycast over the
 * wall in front of the recessed body) rather than the part itself. Re-raycasts
 * the kind's OWN registered subtree (ignoring everything else) and returns the
 * first tagged sub-mesh under the cursor; falls back to the direct hit's slot
 * (e.g. a proud part the scene raycast hit directly).
 */
export function resolveSlotByReRaycast(args: PaintResolveArgs): string | null {
  const direct = (args.hitObject?.userData as { slotId?: string } | undefined)?.slotId
  if (typeof direct === 'string') return direct
  const root = sceneRegistry.nodes.get(args.node.id as AnyNodeId)
  if (!root || !args.ray) return null
  subtreeRaycaster.ray.copy(args.ray)
  for (const hit of subtreeRaycaster.intersectObject(root, true)) {
    const slot = (hit.object.userData as { slotId?: string }).slotId
    if (typeof slot === 'string') return slot
  }
  return null
}

export type SlotPaintConfig = {
  materialTarget?: MaterialTarget
  /** Resolve the slot id for a pointer hit (`null` = not paintable here). */
  resolveRole: (args: PaintResolveArgs) => string | null
  /** Apply a preview to the registered mesh subtree for `role`. */
  applyPreview: (args: PaintPreviewArgs) => (() => void) | null
  /**
   * Optional legacy fallback for the picker's current-value indicator — read
   * when no `node.slots[role]` ref exists yet (e.g. a scene painted before the
   * kind moved onto the slot model still carries inline `material`/`preset`).
   */
  legacyEffective?: (
    node: AnyNode,
    role: string,
  ) => { material: MaterialSchema | undefined; materialPreset: string | undefined } | null
  /** Opt into the painter's `room` application scope (walls, slabs). */
  roomScope?: boolean
  /**
   * What `role` shows once erased, for the eraser's hover preview (the eraser
   * itself writes no finish). Defaults to the slot's declared `default`; null
   * leaves the preview to `applyPreview`.
   */
  erasedLook?: (args: PaintPreviewArgs) => PaintLook | null
}

export type PaintLook = { material?: MaterialSchema; materialPreset?: string }

/** A slot's declared default, as a look: what an unpainted slot draws. */
export function declaredSlotLook(node: AnyNode, role: string): PaintLook | null {
  const declared = nodeRegistry
    .get(node.type)
    ?.capabilities?.slots?.(node)
    .find((slot) => slot.slotId === role)
  return slotDefaultPaintMaterial(declared?.default)
}

export function createSlotPaintCapability(config: SlotPaintConfig): PaintCapability {
  return {
    materialTarget: config.materialTarget,
    roomScope: config.roomScope,
    resolveRole: config.resolveRole,
    buildPatch: ({ node, role, materialPreset }) => {
      const slots = { ...((node as SlotsNode).slots ?? {}) }
      if (materialPreset) slots[role] = materialPreset
      else delete slots[role]
      return { slots } as Partial<AnyNode>
    },
    commit: ({ node, role, material, materialPreset }) =>
      commitSlotPaint(node as SlotsNode, role, material, materialPreset),
    applyPreview: (args) => {
      // The eraser previews what the surface looks like once erased.
      const erasing = args.material === undefined && args.materialPreset === undefined
      const look = erasing
        ? config.erasedLook
          ? config.erasedLook(args)
          : declaredSlotLook(args.node, args.role)
        : null
      const resolved = look ? { ...args, ...look } : args
      if (args.root.userData.compilerStandIn) return config.applyPreview(resolved)
      // Release before swapping materials, including each room/all-matching target.
      return withSlotPaintPreview(args.node.id, () => config.applyPreview(resolved))
    },
    getEffectiveMaterial: ({ node, role, materials = {} }) =>
      slotPaintMaterial((node as SlotsNode).slots?.[role], materials) ??
      config.legacyEffective?.(node, role) ??
      null,
  }
}
