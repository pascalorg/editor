'use client'

import {
  type AnyNode,
  type AnyNodeId,
  bakePolicyOf,
  containsPoint,
  distanceToBoundary,
  EXPLODED_GAP,
  emitter,
  type GeometryContext,
  itemPrompt,
  operateItem,
  polygonInteriorPoint,
  type SurfaceRole,
  sceneRegistry,
  useInteractive,
  usePascalI18n,
} from '@pascal-app/core'
import {
  type EvaluatedMotion,
  operableParts,
  ProceduralMotionController,
} from '@pascal-app/core/procedural-items'
import { Html } from '@react-three/drei'
import { type ThreeEvent, useFrame, useThree } from '@react-three/fiber'
import {
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import * as THREE from 'three'
import { acceleratedRaycast, computeBoundsTree, disposeBoundsTree } from 'three-mesh-bvh'
import { useGLTFKTX2 } from '../../hooks/use-gltf-ktx2'
import { createDaylightGroundMaterial, DAYLIGHT_PARCEL } from '../../lib/daylight/ground'
import { isDaylightAtmosphere } from '../../lib/daylight/look'
import { notifyRoomMaterialsChanged } from '../../lib/daylight/material-events'
import { type GlbMerge, mergeBakedStatic } from '../../lib/glb-merge'
import { setSurfaceRaycastLayers } from '../../lib/layers'
import { createSurfaceRoleMaterial } from '../../lib/materials'
import {
  attachOcclusionCuller,
  type CullingPipeline,
  createOcclusionCuller,
} from '../../lib/occlusion-culler'
import { tapAllowsClick } from '../../lib/pointer-gesture'
import { registerIsolationBatch } from '../../lib/scene-visibility'
import { filterSectionHits, sectionActive } from '../../lib/section'
import { applyShadowOnly, clearShadowOnly } from '../../lib/shadow-only'
import { consumeWalkthroughInteract, consumeWalkthroughShutters } from '../../lib/walkthrough-input'
import { bakedWalkthroughSettings } from '../../lib/walkthrough-settings'
import { createFamilyVisibility, filterXrayHits, xrayActive } from '../../lib/xray'
import { useFirstPersonHud } from '../../store/use-first-person-hud'
import useViewer from '../../store/use-viewer'
import { OPEN_SOUNDS, openingSound } from '../../systems/interactive/callout-actions'
import { proceduralSettled } from '../../systems/interactive/opening-settled'
import { useClipActions } from '../../systems/interactive/scripted-clips'
import { bakedLevelBaseY, resolveLevelVisibility } from '../../systems/level/level-utils'
import { easedLift, reducedMotion, stepExplosion } from '../../ui/lib/assembly-motion'
import {
  applyBakedSurfaceRoles,
  attachBakedLevelParts,
  createBakedLevelShadowSync,
} from './glb-inspection'
import { GlbInteractive, type GlbInteractiveItem } from './glb-interactive'
import { bakedLoopMechanisms } from './glb-mechanisms'
import { GlbReferenceNodes } from './glb-reference-nodes'
import { GlbReplaceInstances } from './glb-replace-instances'
import {
  bindGlbShutters,
  createGlbOpeningRaycast,
  isGlbShutterHit,
  toggleGlbShutters,
} from './glb-scene-motion'
import { GlbSelectionCallout } from './glb-selection-callout'
import { useSceneAtmosphere } from './scene-atmosphere'
import { isSectionObject, SectionGroup } from './section-group'
import type { CalloutSound, SelectionCalloutProps } from './selection-callout'
import { BakedSiteSurfaces, bakedSiteSurfaceScopes } from './site-surface-scope'

/** Baked `kind` → surface role, so monochrome can recolor by role like the
 *  parametric viewer (textures-off collapses each face to its themed clay). */
const ROLE_BY_KIND: Record<string, SurfaceRole> = {
  wall: 'wall',
  slab: 'floor',
  floor: 'floor',
  ceiling: 'ceiling',
  roof: 'roof',
  'roof-segment': 'roof',
  window: 'glazing',
  door: 'joinery',
  item: 'furnishing',
}

/**
 * A pointer on the baked building, handed to the host's selection rules: the
 * baked node under it (its `pascalId`) and the hit in its level's local XZ,
 * or null for empty space.
 */
export type GlbPickEvent = {
  type: 'click' | 'hover'
  pick: { nodeId: string; point: [number, number] | null } | null
  modifiers: { alt: boolean; ctrl: boolean; meta: boolean; shift: boolean }
  worldPosition?: [number, number, number]
  /** World-space surface normal; null for intersections without a face. */
  normal?: [number, number, number] | null
  hitObject?: THREE.Object3D
  pointerType?: string
  clientX?: number
  clientY?: number
}

/** Kinds a pointer passes through to what lies behind (they frame, they don't get picked). */
const PASS_THROUGH_KINDS = new Set(['site', 'building', 'level', 'zone', 'ceiling', 'spawn'])

/** Walkthrough HUD state, reported each frame: the floor/room the camera is in
 *  and the interactive part directly in view (for the reticle prompt). */
export type GlbWalkthrough = {
  zoneLabel: string | null
  floorLabel: string | null
  door: { label: string; isOpen: boolean; verb?: string } | null
} | null

type GlbLevelEntry = { id: string; node: THREE.Object3D; baseY: number }
type GlbZoneEntry = {
  id: string
  node: THREE.Object3D
  levelId: string | null
  polygon: [number, number][]
  holes: [number, number][][]
  label: string
  color: string
  /** Interior pole (zone-local x, z), outside any room holes. */
  centroid: [number, number]
}

type PascalExtras = {
  pascalId?: string
  kind?: string
  label?: string
  shutters?: boolean
  openable?: boolean
  clips?: string[]
  proceduralMotion?: {
    nodeId: string
    partId: string
    groupId: string
    kind: 'hinge' | 'slide' | 'spin'
    clip?: string
    activeWindow?: [number, number]
  }
  polygon?: [number, number][]
  holes?: [number, number][][]
  color?: string
  camera?: { position: [number, number, number]; target: [number, number, number] }
}

/** The subset of the camera-controls instance the scene drives (drei makeDefault). */
type LookAtControls = {
  setLookAt: (
    px: number,
    py: number,
    pz: number,
    tx: number,
    ty: number,
    tz: number,
    enableTransition?: boolean,
  ) => unknown
  /** Wraps the wound-up azimuth so a transition rotates the short way, not 360°. */
  normalizeRotations?: () => unknown
  /** Pans camera + target together (keeps angle + distance) to re-center a point. */
  moveTo?: (x: number, y: number, z: number, enableTransition?: boolean) => unknown
}

type HitCandidate = {
  object: THREE.Object3D
  point: THREE.Vector3
  face?: { normal: THREE.Vector3 } | null
}

function findIdentityAncestor(object: THREE.Object3D): THREE.Object3D | null {
  let current: THREE.Object3D | null = object
  while (current) {
    if ((current.userData as PascalExtras).pascalId) return current
    current = current.parent
  }
  return null
}

function findProceduralMotionAncestor(object: THREE.Object3D): PascalExtras['proceduralMotion'] {
  let current: THREE.Object3D | null = object
  while (current) {
    const motion = (current.userData as PascalExtras).proceduralMotion
    if (motion) return motion
    current = current.parent
  }
  return undefined
}

function findAncestorLevelId(object: THREE.Object3D): string | null {
  let current = object.parent
  while (current) {
    const extras = current.userData as PascalExtras
    if (extras.kind === 'level' && extras.pascalId) return extras.pascalId
    current = current.parent
  }
  return null
}

const _local = new THREE.Vector3()
const _camBox = new THREE.Box3()
const _camCenter = new THREE.Vector3()
const _camSize = new THREE.Vector3()
const _walkPos = new THREE.Vector3()
const _reticleNdc = new THREE.Vector2(0, 0)
const _reticleRaycaster = new THREE.Raycaster()
// Merged originals sit on the batched layer; the reticle still aims at them (batches never hit).
setSurfaceRaycastLayers(_reticleRaycaster.layers)
/** How far ahead (metres) an interactive part counts as "in view" for activation. */
const WALK_REACH = 3
const ZONE_FOOTPRINT_EPSILON = 0.05

/**
 * The baked node under a pointer that a click can land on: the nearest hit
 * whose identity is not a kind that only frames (site, building, level, zone,
 * ceiling) and is not on a hidden floor, with the hit in its level's local XZ.
 */
export function resolveGlbPick(
  hits: readonly HitCandidate[],
  identity: ReadonlyMap<string, THREE.Object3D>,
):
  | (NonNullable<GlbPickEvent['pick']> & {
      hitObject: THREE.Object3D
      worldPosition: [number, number, number]
      normal: [number, number, number] | null
    })
  | null {
  for (const hit of hits) {
    const node = findIdentityAncestor(hit.object)
    const extras = node?.userData as PascalExtras | undefined
    if (!(node && extras?.pascalId) || PASS_THROUGH_KINDS.has(extras.kind ?? '')) continue
    const levelId = findAncestorLevelId(node)
    const level = levelId ? identity.get(levelId) : undefined
    if (level && !level.visible) continue
    let point: [number, number] | null = null
    if (level) {
      level.updateWorldMatrix(true, false)
      _local.copy(hit.point)
      level.worldToLocal(_local)
      point = [_local.x, _local.z]
    }
    const normal = hit.face?.normal
      .clone()
      .applyNormalMatrix(new THREE.Matrix3().getNormalMatrix(hit.object.matrixWorld))
    return {
      nodeId: extras.pascalId,
      point,
      hitObject: hit.object,
      worldPosition: hit.point.toArray(),
      normal: normal?.toArray() ?? null,
    }
  }
  return null
}

function pointInZone(x: number, z: number, zone: GlbZoneEntry): boolean {
  const polygon = [{ outer: zone.polygon, holes: zone.holes }]
  return (
    containsPoint(polygon, [x, z]) || distanceToBoundary(polygon, [x, z]) <= ZONE_FOOTPRINT_EPSILON
  )
}

/**
 * GLB-consuming viewer scene. Loads a baked artifact and drives the viewer's
 * presentation and interaction with no parametric scene graph. A pointer
 * becomes a `GlbPickEvent` the host runs through its selection rules (the
 * same rules as the parametric viewer); the shared `useViewer.selection` and
 * `hoveredId` then drive the outline, and openables play their baked clips
 * when clicked. The host disables the parametric `SelectionManager`
 * (`selectionManager="custom"`).
 */
export function GlbScene({
  url,
  inspectionIds,
  inspectionLifts,
  inspectionGhosts,
  onOpenablesChange,
  interactiveItems,
  referenceNodes,
  replaceNodes,
  onObjectsChange,
  onPick,
  outlineSync = true,
  renderCallout,
  onWalkthroughChange,
  sceneNodes,
}: {
  url: string
  /** Undefined outside inspection, null when showing all layers. */
  inspectionIds?: readonly string[] | null
  inspectionLifts?: ReadonlyMap<AnyNodeId, number>
  inspectionGhosts?: boolean
  onOpenablesChange?: (
    controller: {
      has: (id: string) => boolean
      isOpen: (id: string) => boolean
      toggle: (id: string) => void
    } | null,
  ) => void
  /** False leaves both outliner arrays entirely under host ownership. */
  outlineSync?: boolean
  renderCallout?: (props: SelectionCalloutProps) => ReactNode
  /** Light / animation effects + controls recovered from the DB scene graph,
   *  joined to the baked nodes by `pascalId` to re-light + re-animate the GLB. */
  interactiveItems?: GlbInteractiveItem[]
  /** Scan / guide nodes from the scene graph, re-added at runtime (they're
   *  stripped from the bake). Already filtered by the privacy flags upstream. */
  referenceNodes?: AnyNode[]
  /** `bake: 'replace'` nodes (e.g. plugin trees): baked static but re-rendered
   *  live here via their `bakeReplaceRenderer`; the baked meshes are hidden. */
  replaceNodes?: AnyNode[]
  /** pascalId → baked object, so the host can place room pills and frame nodes. */
  onObjectsChange?: (objects: ReadonlyMap<string, THREE.Object3D>) => void
  /** Clicks and hovers on the building; without it the scene is look-only. */
  onPick?: (event: GlbPickEvent) => void
  onWalkthroughChange?: (state: GlbWalkthrough) => void
  /** Every node of the scene graph the artifact was baked from: the selection
   *  callout says what each element is, and `replace` renderers resolve their
   *  parent and siblings. A stable reference. */
  sceneNodes?: Readonly<Record<string, AnyNode>>
}) {
  const inspecting = inspectionIds !== undefined
  const gltf = useGLTFKTX2(url) as unknown as {
    scene: THREE.Group
    animations: THREE.AnimationClip[]
  }
  const rootRef = useRef<THREE.Group>(null!)
  const outlineSyncRef = useRef(outlineSync)
  outlineSyncRef.current = outlineSync
  const actions = useClipActions(gltf.animations, rootRef)
  const resolveNode = useMemo<GeometryContext['resolve'] | undefined>(
    () =>
      sceneNodes ? <N = AnyNode>(id: AnyNodeId) => sceneNodes[id] as N | undefined : undefined,
    [sceneNodes],
  )
  const proceduralPlayback = useMemo(() => {
    const byNode = new Map<
      string,
      {
        motions: EvaluatedMotion[]
        clips: Map<string, { partId: string; kind: 'finite' | 'spin'; groupId: string }>
      }
    >()
    gltf.scene.traverse((object) => {
      const extras = object.userData as PascalExtras
      if (extras.kind === 'procedural-item' && extras.pascalId && !byNode.has(extras.pascalId))
        byNode.set(extras.pascalId, { motions: [], clips: new Map() })
      const motion = extras.proceduralMotion
      if (!motion?.clip) return
      const clip = gltf.animations.find((entry) => entry.name === motion.clip)
      if (!clip) return
      const entry: {
        motions: EvaluatedMotion[]
        clips: Map<string, { partId: string; kind: 'finite' | 'spin'; groupId: string }>
      } = byNode.get(motion.nodeId) ?? { motions: [], clips: new Map() }
      if (motion.kind === 'spin') {
        entry.motions.push({
          id: motion.groupId,
          partId: motion.partId,
          kind: 'spin',
          axis: 'y',
          pivot: [0, 0, 0],
          amount: (2 * Math.PI) / clip.duration,
          delay: 0,
          duration: 0,
          easing: 'linear',
        })
        entry.clips.set(motion.clip, {
          partId: motion.partId,
          kind: 'spin',
          groupId: entry.clips.get(motion.clip)?.groupId ?? motion.groupId,
        })
      } else if (
        motion.activeWindow &&
        !entry.motions.some((item) => item.partId === motion.partId)
      ) {
        entry.motions.push({
          id: motion.groupId,
          partId: motion.partId,
          kind: 'hinge',
          axis: 'y',
          pivot: [0, 0, 0],
          amount: 1,
          delay: motion.activeWindow[0],
          duration: motion.activeWindow[1] - motion.activeWindow[0],
          easing: 'linear',
        })
        entry.clips.set(motion.clip, {
          partId: motion.partId,
          kind: 'finite',
          groupId: motion.groupId,
        })
      }
      byNode.set(motion.nodeId, entry)
    })
    // Procedural actions need a separate mixer so drei cannot advance their assigned times.
    const mixer = new THREE.AnimationMixer(gltf.scene)
    const entries = new Map<
      string,
      {
        controller: ProceduralMotionController
        clips: Map<string, { partId: string; kind: 'finite' | 'spin'; groupId: string }>
        spinParts: string[]
        sequence: number
        /** The commanded run whose end is still to be announced. */
        settling: number | null
      }
    >(
      [...byNode].map(([nodeId, entry]) => {
        const spinParts = [
          ...new Set(
            entry.motions.filter((motion) => motion.kind === 'spin').map((motion) => motion.partId),
          ),
        ]
        const initial = Object.fromEntries(spinParts.map((partId) => [partId, true]))
        return [
          nodeId,
          {
            controller: new ProceduralMotionController(entry.motions, initial),
            clips: entry.clips,
            spinParts,
            sequence: 0,
            settling: null,
          },
        ]
      }),
    )
    const proceduralActions = new Map(
      gltf.animations
        .filter((clip) => [...entries.values()].some((entry) => entry.clips.has(clip.name)))
        .map((clip) => {
          const action = mixer.clipAction(clip)
          action.enabled = true
          action.paused = true
          action.loop = clip.name.endsWith(': loop') ? THREE.LoopRepeat : THREE.LoopOnce
          action.clampWhenFinished = true
          action.setEffectiveWeight(1)
          action.play()
          return [clip.name, action] as const
        }),
    )
    return { entries, mixer, actions: proceduralActions }
  }, [gltf.scene, gltf.animations])
  const siteSurfaceScopes = useMemo(() => bakedSiteSurfaceScopes(gltf.scene), [gltf.scene])
  const camera = useThree((state) => state.camera)
  const controls = useThree((state) => state.controls) as LookAtControls | null
  const walkthroughMode = useViewer((s) => s.walkthroughMode)
  // Doors, the reticle prompt and the room HUD belong to the walk; the drone just flies.
  const walkingOnFoot = useViewer((s) => s.walkthroughMode && s.walkthroughMovement === 'walk')
  const textures = useViewer((s) => s.textures)
  const sceneTheme = useViewer((s) => s.sceneTheme)
  // Static merge of the artifact (see lib/glb-merge.ts); `?merge=0` keeps every mesh separate.
  const mergeRef = useRef<GlbMerge | null>(null)
  const [mergeVersion, setMergeVersion] = useState(0)
  const [mergeRebuild, setMergeRebuild] = useState(0)

  // Monochrome: strip the baked textures and recolor every building mesh with a
  // flat themed-clay material by surface role — mirrors the parametric viewer's
  // textures-off path. The original baked material is stashed on the mesh
  // (`userData.__bakedMaterial`) so it survives the cached GLTF across remounts.
  useEffect(() => {
    gltf.scene.traverse((object) => {
      const role = ROLE_BY_KIND[(object.userData as PascalExtras).kind ?? '']
      if (!role) return
      object.traverse((child) => {
        const mesh = child as THREE.Mesh
        if (!mesh.isMesh) return
        const ud = mesh.userData as { __bakedMaterial?: THREE.Material | THREE.Material[] }
        if (!ud.__bakedMaterial) ud.__bakedMaterial = mesh.material
        mesh.material = textures
          ? ud.__bakedMaterial
          : createSurfaceRoleMaterial(role, 'clay', THREE.DoubleSide, sceneTheme)
      })
    })
    for (const batch of mergeRef.current?.batches ?? []) applyBatchLook(batch, textures, sceneTheme)
    notifyRoomMaterialsChanged(gltf.scene)
  }, [gltf.scene, textures, sceneTheme, mergeVersion])

  // Baked meshes take part in the sun's shadows (the bake carries no shadow flags). Transparent
  // surfaces (glazing) don't cast, so sunlight still reaches the rooms behind them. Foliage ships
  // opaque with cut-out textures (square dark leaves): alpha-test it.
  // Set flags before static merging, even on the first presentation.
  useLayoutEffect(() => {
    gltf.scene.traverse((object) => {
      if (!(object.userData as PascalExtras).kind?.startsWith('trees:')) return
      object.traverse((child) => {
        const mesh = child as THREE.Mesh
        if (!mesh.isMesh) return
        for (const material of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
          const standard = material as THREE.MeshStandardMaterial
          if (!standard.map || standard.alphaTest >= 0.5) continue
          standard.alphaTest = 0.5
          standard.side = THREE.DoubleSide
          standard.transparent = false
          standard.needsUpdate = true
        }
      })
    })
    gltf.scene.traverse((child) => {
      const mesh = child as THREE.Mesh
      if (!mesh.isMesh) return
      const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material]
      if (inspecting) {
        for (const material of materials) {
          const map = (material as THREE.MeshStandardMaterial)?.map
          if (map && map.anisotropy < 4 && map.mipmaps?.length > 1) {
            map.anisotropy = 4
            map.needsUpdate = true
          }
        }
      }
      mesh.receiveShadow = true
      mesh.castShadow = !materials.some((material) => material?.transparent)
    })
  }, [gltf.scene, inspecting])

  // The baked scene isn't wrapped in <SceneBvh> (the community viewer runs with
  // useBvh={false}), so hover/pick raycasts against the baked building were
  // brute-force triangle tests — dozens of ms per pointer move on a dense scene,
  // and far worse once a `replace` forest is portaled in. Give each baked mesh a
  // BVH so those raycasts are accelerated. `replace` instances are NO_RAYCAST, so
  // the `raycast === Mesh.prototype.raycast` guard skips them (mirrors SceneBvh).
  useEffect(() => {
    const accelerated = new Set<THREE.Mesh>()
    const computed = new Set<THREE.BufferGeometry>()
    gltf.scene.traverse((child) => {
      const mesh = child as THREE.Mesh
      if (!mesh.isMesh || mesh.raycast !== THREE.Mesh.prototype.raycast) return
      // For small primitives a direct hit test is cheaper than allocating
      // thousands of tiny trees. Large surfaces still get accelerated picking.
      if (
        inspecting &&
        (mesh.geometry.index?.count ?? mesh.geometry.getAttribute('position')?.count ?? 0) <= 96
      )
        return
      mesh.raycast = acceleratedRaycast
      accelerated.add(mesh)
      const geometry = mesh.geometry
      if (geometry.boundsTree || !geometry.getAttribute('position')) return
      try {
        // three-mesh-bvh + @types/three disagree on the helper signatures; cast
        // through unknown like SceneBvh does — the runtime call is correct.
        ;(geometry as { computeBoundsTree?: unknown }).computeBoundsTree =
          computeBoundsTree as unknown as typeof geometry.computeBoundsTree
        ;(geometry as { disposeBoundsTree?: unknown }).disposeBoundsTree =
          disposeBoundsTree as unknown as typeof geometry.disposeBoundsTree
        geometry.computeBoundsTree()
        computed.add(geometry)
      } catch (error) {
        console.warn('[viewer] skipping BVH for baked mesh geometry', error)
      }
    })
    return () => {
      for (const geometry of computed) {
        if (geometry.boundsTree) geometry.disposeBoundsTree()
      }
      for (const mesh of accelerated) {
        if (mesh.raycast === acceleratedRaycast) mesh.raycast = THREE.Mesh.prototype.raycast
      }
    }
  }, [gltf.scene, inspecting])

  // One pass over the artifact: identity objects (id → Object3D), ordered floors,
  // and zone polygons. Levels stay out of `sceneRegistry` so the parametric
  // LevelSystem never re-stacks them.
  const { levels, identity, zoneEntries, occluders, rootNode, levelsWithZones } = useMemo(() => {
    const objects = new Map<string, THREE.Object3D>()
    const floors: GlbLevelEntry[] = []
    const zoneList: GlbZoneEntry[] = []
    // Ceilings + roof are hidden when a floor is focused (dollhouse view) so the
    // camera sees the rooms and the pointer ray reaches their contents.
    const occluderNodes: THREE.Object3D[] = []
    // The building (or site) node anchors the building-view camera bookmark/fit.
    let buildingNode: THREE.Object3D | null = null
    let siteNode: THREE.Object3D | null = null
    gltf.scene.traverse((object) => {
      const extras = object.userData as PascalExtras
      // The spawn marker is an authoring-only node (walkthrough start pose); it
      // should never render in the viewer. Its transform still feeds the
      // walkthrough controller — visibility doesn't affect that.
      if (extras.kind === 'spawn') {
        object.visible = false
        return
      }
      if (!extras.pascalId) return
      objects.set(extras.pascalId, object)
      // `bake: 'replace'` kinds are baked as static geometry (portable), but a
      // loaded plugin re-renders them live from the scene graph — hide the frozen
      // baked mesh so only the live one shows. Gated on the registry, so with no
      // plugin loaded the policy is `'static'` and the baked mesh stays.
      if (bakePolicyOf(extras.kind ?? '') === 'replace') object.visible = false
      if (extras.kind === 'building') buildingNode = object
      else if (extras.kind === 'site') siteNode = object
      if (extras.kind === 'ceiling' || extras.kind === 'roof') occluderNodes.push(object)
      if (extras.kind === 'level') {
        floors.push({
          id: extras.pascalId,
          node: object,
          baseY: bakedLevelBaseY(object),
        })
      }
      if (extras.kind === 'zone' && extras.polygon && extras.polygon.length >= 3) {
        const polygon = extras.polygon
        const holes = extras.holes ?? []
        const centroid = polygonInteriorPoint({ polygon, holes })
        zoneList.push({
          id: extras.pascalId,
          node: object,
          levelId: findAncestorLevelId(object),
          polygon,
          holes,
          label: extras.label ?? extras.pascalId,
          color: extras.color ?? '#3b82f6',
          centroid,
        })
      }
    })
    floors.sort((a, b) => a.baseY - b.baseY)
    return {
      levels: floors,
      identity: objects,
      zoneEntries: zoneList,
      occluders: occluderNodes,
      rootNode: (buildingNode ?? siteNode) as THREE.Object3D | null,
      // Levels that have rooms — only these trigger the dollhouse occluder strip.
      levelsWithZones: new Set(zoneList.map((zone) => zone.levelId)),
    }
  }, [gltf.scene])
  // Loop clips no other controller plays (a plugin kind's mechanism) run on
  // click and E. As in the editor they start stopped and never persist.
  const loopMechanisms = useMemo(
    () =>
      bakedLoopMechanisms(
        identity,
        new Set([
          ...proceduralPlayback.entries.keys(),
          ...(interactiveItems ?? []).map((item) => item.pascalId),
        ]),
      ),
    [identity, proceduralPlayback, interactiveItems],
  )

  // The dollhouse hides ceilings/roof — but only their OWN geometry. Items hosted
  // on a ceiling (lamps, fans, recessed lights) are child identity nodes; hiding
  // the whole occluder node would hide them too, so collect just the occluder's
  // own meshes (stop descending at any nested identity node) and toggle those.
  const occluderOwnMeshes = useMemo(() => {
    const meshes: THREE.Mesh[] = []
    const walk = (node: THREE.Object3D) => {
      for (const child of node.children) {
        if ((child.userData as PascalExtras).pascalId) continue // hosted item — keep visible
        if ((child as THREE.Mesh).isMesh) meshes.push(child as THREE.Mesh)
        walk(child)
      }
    }
    for (const occluder of occluders) {
      if ((occluder as THREE.Mesh).isMesh) meshes.push(occluder as THREE.Mesh)
      walk(occluder)
    }
    return meshes
  }, [occluders])

  // Open on the building: its saved view, else a fit of its bounds. Later moves
  // belong to the host's navigation (`camera-controls:frame`), never to a click.
  useEffect(() => {
    if (!controls) return
    const bookmark = (rootNode?.userData as PascalExtras | undefined)?.camera
    if (bookmark) {
      const { position: p, target: t } = bookmark
      controls.setLookAt(p[0], p[1], p[2], t[0], t[1], t[2], true)
      controls.normalizeRotations?.()
      return
    }
    _camBox.makeEmpty()
    _camBox.setFromObject(rootNode ?? gltf.scene)
    if (_camBox.isEmpty()) return
    _camBox.getCenter(_camCenter)
    _camBox.getSize(_camSize)
    const distance = Math.max(Math.max(_camSize.x, _camSize.y, _camSize.z) * 2, 15)
    controls.setLookAt(
      _camCenter.x + distance * 0.7,
      _camCenter.y + distance * 0.5,
      _camCenter.z + distance * 0.7,
      _camCenter.x,
      _camCenter.y,
      _camCenter.z,
      true,
    )
    controls.normalizeRotations?.()
  }, [controls, rootNode, gltf.scene])

  useEffect(() => {
    onObjectsChange?.(identity)
    return () => onObjectsChange?.(new Map())
  }, [identity, onObjectsChange])

  // Share the identity lookup with exact isolation, cuts, focus and assembly
  // motion, without adding GLB levels to the parametric byType systems.
  useLayoutEffect(() => {
    if (!inspecting) return
    const added = new Map<string, THREE.Object3D>()
    for (const [id, object] of identity) {
      if (sceneRegistry.nodes.has(id)) continue
      sceneRegistry.nodes.set(id, object)
      added.set(id, object)
    }
    return () => {
      for (const [id, object] of added)
        if (sceneRegistry.nodes.get(id) === object) sceneRegistry.nodes.delete(id)
    }
  }, [identity, inspecting])

  useLayoutEffect(() => {
    if (inspecting && sceneNodes) return applyBakedSurfaceRoles(identity, sceneNodes)
  }, [identity, inspecting, sceneNodes])

  useLayoutEffect(() => {
    if (inspecting && sceneNodes) return attachBakedLevelParts(gltf.scene, levels, sceneNodes)
  }, [gltf.scene, levels, inspecting, sceneNodes])

  // Static merge: thousands of baked meshes become a few hundred draws per pass (the enhanced
  // viewer's batching). Rebuilt when the interactive items change, or when a merged mesh is
  // shown or hidden on its own (a plugin taking over a baked kind, an isolation), so a batch
  // never draws something that should be gone.
  const mergeEnabled = useMemo(
    () =>
      typeof window === 'undefined' ||
      new URLSearchParams(window.location.search).get('merge') !== '0',
    [],
  )
  useLayoutEffect(() => {
    // Ghosts receive a per-object material override at draw time.
    if (!mergeEnabled || inspectionGhosts) return
    const animated = new Set<THREE.Object3D>()
    for (const clip of gltf.animations) {
      for (const track of clip.tracks) {
        const { nodeName } = THREE.PropertyBinding.parseTrackName(track.name)
        const node = THREE.PropertyBinding.findNode(gltf.scene, nodeName) as THREE.Object3D | null
        if (node) animated.add(node)
      }
    }
    const merge = mergeBakedStatic(gltf.scene, (kind) => ROLE_BY_KIND[kind ?? ''], {
      includeIds: inspectionIds ? new Set(inspectionIds) : undefined,
      keepIds: new Set([
        ...(interactiveItems ?? []).map((item) => item.pascalId),
        ...(inspectionLifts?.keys() ?? []),
      ]),
      animated,
    })
    const { textures: texturesNow, sceneTheme: themeNow } = useViewer.getState()
    for (const batch of merge.batches) applyBatchLook(batch, texturesNow, themeNow)
    // Only prefiltered batches may bypass exact isolation. The immutable
    // mask is a dependency, so switching layers replaces these synchronously.
    const release = inspectionIds
      ? merge.batches.map((b) => registerIsolationBatch(b, () => {}))
      : []
    mergeRef.current = merge
    merge.setUnmerged(xrayActive(useViewer.getState()))
    mergeSignature.current = merge.visibilitySignature()
    setMergeVersion((version) => version + 1)
    return () => {
      for (const unregister of release) unregister()
      merge.dispose()
      if (mergeRef.current === merge) mergeRef.current = null
    }
  }, [
    gltf.scene,
    gltf.animations,
    interactiveItems,
    mergeEnabled,
    mergeRebuild,
    inspectionIds,
    inspectionGhosts,
    inspectionLifts,
    sceneNodes,
  ])

  const rootScene = useThree((state) => state.scene)
  const familyVisibility = useMemo(createFamilyVisibility, [])
  const familyWasActive = useRef(false)
  const invalidate = useThree((state) => state.invalidate)
  const updateFamily = useCallback(() => {
    const state = useViewer.getState()
    if (!xrayActive(state) && !familyWasActive.current) return
    familyWasActive.current = xrayActive(state)
    mergeRef.current?.setUnmerged(xrayActive(state))
    let owners: Map<THREE.Object3D, string> | undefined
    familyVisibility.update(
      rootScene,
      (object) => {
        owners ??= new Map([...sceneRegistry.nodes].map(([id, root]) => [root, id]))
        const id = owners.get(object) ?? (object.userData as PascalExtras).pascalId
        return id ? sceneNodes?.[id] : undefined
      },
      state,
      sceneNodes,
    )
  }, [rootScene, sceneNodes, familyVisibility])
  useFrame(updateFamily, 0.9)
  useLayoutEffect(() => {
    updateFamily()
    const unsubscribe = useViewer.subscribe((state, previous) => {
      if (
        state.xrayFamily !== previous.xrayFamily ||
        state.walkthroughMode !== previous.walkthroughMode
      ) {
        updateFamily()
        invalidate()
      }
    })
    return () => {
      unsubscribe()
      familyVisibility.clear()
      mergeRef.current?.setUnmerged(false)
    }
  }, [familyVisibility, invalidate, updateFamily])

  // Occlusion culling (see lib/occlusion-culler.ts): what the walls, slabs and roofs hide from
  // the eye isn't drawn. Rebuilt with the merge, whose batches are what it mostly culls.
  // `?occlusion=0` draws everything.
  const renderer = useThree((state) => state.gl)
  const getThree = useThree((state) => state.get)
  const occlusionEnabled = useMemo(
    () =>
      typeof window === 'undefined' ||
      new URLSearchParams(window.location.search).get('occlusion') !== '0',
    [],
  )
  useLayoutEffect(() => {
    // three's drawing pipeline (WebGPU renderer) answers which objects a render skips.
    const pipeline = (renderer as { drawingPipeline?: CullingPipeline }).drawingPipeline
    // Per-draw ghost overrides can make nominally opaque walls transparent.
    if (!occlusionEnabled || !pipeline || inspectionGhosts) return
    const culler = createOcclusionCuller(gltf.scene)
    const detach = attachOcclusionCuller({
      scene: rootScene,
      pipeline,
      culler,
      getCamera: () => getThree().camera,
      isEnabled: () => !sectionActive(useViewer.getState()) && !xrayActive(useViewer.getState()),
    })
    return () => {
      detach()
      culler.dispose()
    }
  }, [gltf.scene, rootScene, renderer, getThree, occlusionEnabled, inspectionGhosts, mergeVersion])
  const mergeSignature = useRef(0)
  const mergeCheck = useRef(0)
  useFrame((_, delta) => {
    const merge = mergeRef.current
    if (!merge) return
    mergeCheck.current += delta
    if (mergeCheck.current < 0.25) return
    mergeCheck.current = 0
    if (merge.visibilitySignature() !== mergeSignature.current) setMergeRebuild((n) => n + 1)
  })

  // Apply the viewer's level display to the baked floors each frame, by the
  // parametric LevelSystem's rule (solo, and the levels above the current one
  // hidden when the host asks). Walkthrough always shows the full stacked
  // building (you're standing inside it) — and the first-person collider is
  // built from the visible meshes, so a hidden floor would otherwise drop the
  // player through the world.
  const levelProgress = useRef<number | undefined>(undefined)
  const levelReduce = useRef(false)
  const syncLevelShadows = useMemo(createBakedLevelShadowSync, [])
  useFrame(({ invalidate }, delta) => {
    if (levels.length === 0) return
    const { levelMode, hideLevelsAboveSelection, selection, walkthroughMode } = useViewer.getState()
    const selectedLevel = selection.levelId
    const selectedIdx = selectedLevel ? levels.findIndex((l) => l.id === selectedLevel) : -1
    const exploded = !walkthroughMode && levelMode === 'exploded'
    const goal = exploded ? 1 : 0
    const from = levelProgress.current ?? goal
    const moving = !walkthroughMode && levelMode !== 'solo' && from !== goal
    if (moving && (from === 0 || from === 1)) levelReduce.current = reducedMotion()
    const t = moving ? stepExplosion(from, exploded, delta, levelReduce.current) : goal
    levelProgress.current = t
    if (t !== goal) invalidate()
    levels.forEach(({ id, node, baseY }, index) => {
      node.position.y = baseY + easedLift(t) * index * EXPLODED_GAP
      const { visible, shadowOnly } = walkthroughMode
        ? { visible: true, shadowOnly: false }
        : resolveLevelVisibility({
            levelMode,
            hideAbove: hideLevelsAboveSelection,
            hasSelectedLevel: selectedIdx >= 0,
            isSelected: id === selectedLevel,
            index,
            selectedIndex: selectedIdx >= 0 ? selectedIdx : undefined,
            nodeVisible: true,
            revealing: false,
          })
      syncLevelShadows(
        node,
        shadowOnly,
        inspecting && !selectedLevel && !walkthroughMode,
        mergeVersion,
      )
      node.visible = visible
    })
  }, 5)

  useEffect(() => {
    for (const [nodeId, entry] of proceduralPlayback.entries)
      useInteractive
        .getState()
        .initProcedural(
          nodeId as AnyNodeId,
          [...new Set(entry.controller.motions.map((motion) => motion.partId))],
          entry.spinParts,
        )
    return () => {
      for (const nodeId of proceduralPlayback.entries.keys())
        useInteractive.getState().removeProcedural(nodeId as AnyNodeId)
      proceduralPlayback.mixer.stopAllAction()
    }
  }, [proceduralPlayback])

  useFrame((_, delta) => {
    for (const [nodeId, entry] of proceduralPlayback.entries) {
      const command = useInteractive.getState().procedural[nodeId as AnyNodeId]?.motionCommand
      if (command && command.sequence > entry.sequence) {
        entry.controller.command(command)
        entry.sequence = command.sequence
        entry.settling = command.sequence
      }
      const frame = entry.controller.tick(delta)
      if (entry.settling !== null && frame.settled) {
        emitter.emit('procedural:motion-settled', {
          nodeId: nodeId as AnyNodeId,
          sequence: entry.settling,
        })
        entry.settling = null
      }
      for (const [clipName, binding] of entry.clips) {
        const action = proceduralPlayback.actions.get(clipName)
        if (!action) continue
        if (binding.kind === 'finite') action.time = frame.times[binding.partId] ?? 0
        else {
          const motion = entry.controller.motions.find((item) => item.id === binding.groupId)
          if (motion)
            action.time =
              ((frame.spins[motion.id]?.phase ?? 0) / (2 * Math.PI)) * action.getClip().duration
        }
      }
    }
    proceduralPlayback.mixer.update(0)
  }, -1)

  useEffect(() => {
    const scriptedPrefixes = (interactiveItems ?? [])
      .filter((item) => item.scripted)
      .map((item) => `${item.pascalId}: `)
    for (const [name, action] of Object.entries(actions)) {
      if (!action) continue
      if (proceduralPlayback.actions.has(name)) continue
      // ScriptedClips owns each authored clip's playback mode.
      if (scriptedPrefixes.some((prefix) => name.startsWith(prefix))) continue
      if (name.endsWith(': loop')) {
        action.loop = THREE.LoopRepeat
        action.clampWhenFinished = false
      } else {
        action.loop = THREE.LoopOnce
        action.clampWhenFinished = true
      }
    }
  }, [actions, proceduralPlayback, interactiveItems])

  useEffect(() => {
    if (loopMechanisms.size === 0) return
    const apply = (running: Record<string, boolean>) => {
      for (const [id, clips] of loopMechanisms) {
        for (const name of clips) {
          const action = actions[name]
          if (!action) continue
          if (running[id]) {
            action.enabled = true
            action.paused = false
            if (!action.isRunning()) action.play()
          } else {
            action.stop()
          }
        }
      }
    }
    apply(useInteractive.getState().mechanisms)
    const unsubscribe = useInteractive.subscribe((state, previous) => {
      if (state.mechanisms !== previous.mechanisms) apply(state.mechanisms)
    })
    return () => {
      unsubscribe()
      for (const id of loopMechanisms.keys())
        useInteractive.getState().removeMechanism(id as AnyNodeId)
    }
  }, [actions, loopMechanisms])
  // Items the walkthrough operates through their toggles; others fall through to loop clips.
  const toggleableItem = useCallback(
    (pascalId: string | undefined) =>
      interactiveItems?.find(
        (item) =>
          item.pascalId === pascalId &&
          item.interactive.controls.some((control) => control.kind === 'toggle'),
      ),
    [interactiveItems],
  )
  const toggleLoopMechanism = useCallback(
    (identityNode: THREE.Object3D) => {
      const id = (identityNode.userData as PascalExtras).pascalId as AnyNodeId | undefined
      if (!(id && loopMechanisms.has(id))) return false
      const state = useInteractive.getState()
      state.setMechanism(id, !state.mechanisms[id])
      return true
    },
    [loopMechanisms],
  )

  useEffect(() => bindGlbShutters(identity, actions), [identity, actions])

  const openIds = useRef(new Set<string>())
  // Bumped on every baked door or window toggle so the selection callout re-reads `openIds`.
  const [openVersion, setOpenVersion] = useState(0)
  const isOpen = useCallback((id: string) => openIds.current.has(id), [])
  const toggleProcedural = useCallback(
    (hit: THREE.Object3D, identityNode: THREE.Object3D) => {
      const extras = identityNode.userData as PascalExtras
      if (extras.kind !== 'procedural-item') return false
      const part = findProceduralMotionAncestor(hit)
      if (part?.clip) {
        useInteractive.getState().toggleProceduralPart(part.nodeId as AnyNodeId, part.partId)
        return true
      }
      const nodeId = extras.pascalId as string
      const entry = proceduralPlayback.entries.get(nodeId)
      if (!entry) return false
      const parts = [...new Set(entry.controller.motions.map((motion) => motion.partId))]
      if (parts.length === 0) {
        useInteractive.getState().toggleProceduralLights(nodeId as AnyNodeId)
        return true
      }
      const active = useInteractive.getState().procedural[nodeId as AnyNodeId]?.parts
      useInteractive
        .getState()
        .setProceduralParts(nodeId as AnyNodeId, parts, !parts.some((partId) => active?.[partId]))
      return true
    },
    [proceduralPlayback],
  )
  const toggleOpenable = useCallback(
    (node: THREE.Object3D) => {
      const extras = node.userData as PascalExtras
      const clipName = extras.clips?.find((name) => name.endsWith(': open'))
      if (!extras.openable || !clipName) return
      const action = actions[clipName]
      if (!action) return
      const id = extras.pascalId as string
      const willOpen = !openIds.current.has(id)
      action.enabled = true
      action.paused = false
      action.loop = THREE.LoopOnce
      action.clampWhenFinished = true
      action.timeScale = willOpen ? 1 : -1
      action.play()
      if (willOpen) openIds.current.add(id)
      else openIds.current.delete(id)
      setOpenVersion((version) => version + 1)
      // Played backwards from where it stands, the clip lands after its current time.
      if (!willOpen) return new Promise<void>((resolve) => setTimeout(resolve, action.time * 1000))
    },
    [actions],
  )

  // biome-ignore lint/correctness/useExhaustiveDependencies: publish a fresh snapshot after a direct click or callout toggle
  useEffect(() => {
    if (!onOpenablesChange) return
    onOpenablesChange({
      has: (id) => {
        const extras = identity.get(id)?.userData as PascalExtras | undefined
        return (
          !!extras?.openable &&
          !!extras.clips?.some((name) => name.endsWith(': open') && actions[name])
        )
      },
      isOpen,
      toggle: (id) => {
        const node = identity.get(id)
        if (node) void toggleOpenable(node)
      },
    })
    return () => onOpenablesChange(null)
  }, [onOpenablesChange, identity, actions, isOpen, toggleOpenable, openVersion])

  // The room whose polygon contains a world point. Resolving by the raycast hit
  // point (rather than a node origin) means any surface inside a room footprint —
  // floor, slab, or furniture — maps to that room.
  const zoneAtPoint = useCallback(
    (worldPoint: THREE.Vector3, levelId: string): GlbZoneEntry | null => {
      for (const entry of zoneEntries) {
        if (entry.levelId !== levelId) continue
        _local.copy(worldPoint)
        entry.node.worldToLocal(_local)
        if (pointInZone(_local.x, _local.z, entry)) return entry
      }
      return null
    },
    [zoneEntries],
  )

  // Per-frame: hide the focused floor's ceilings and roof when it has rooms
  // (dollhouse), and sync the outline post-FX from the shared selection and
  // hover. Rooms highlight through the host's room layer, not the outline.
  useFrame(() => {
    const state = useViewer.getState()
    const { selection, outliner } = state

    // Walkthrough is a first-person tour: no dollhouse cutaway, no selection
    // outline — you're standing inside the real building.
    const walk = state.walkthroughMode

    // Dollhouse: hide ceilings + roof so the rooms are visible from above and
    // the ray reaches their contents — but only when the focused level actually
    // has rooms. Focusing a zone-less floor keeps the building intact
    // (otherwise its roof would just vanish with nothing to show).
    const revealing = !walk && selection.levelId != null && levelsWithZones.has(selection.levelId)
    // Shadow-caster-only: hidden roof/ceiling meshes keep casting sun shadows
    // so interiors show window light patches instead of uniform sun flood.
    for (const mesh of occluderOwnMeshes) {
      if (revealing) applyShadowOnly(mesh)
      else clearShadowOnly(mesh)
    }

    if (!outlineSync) return
    outliner.selectedObjects.length = 0
    outliner.hoveredObjects.length = 0
    if (walk) return

    for (const id of selection.selectedIds) {
      const object = identity.get(id)
      if (object) outliner.selectedObjects.push(object)
    }
    const hovered = state.hoveredId ? identity.get(state.hoveredId) : undefined
    if (
      hovered &&
      (hovered.userData as PascalExtras).kind !== 'zone' &&
      !outliner.selectedObjects.includes(hovered)
    ) {
      outliner.hoveredObjects.push(hovered)
    }
  })

  // ── Walkthrough: first-person HUD + interaction ────────────────────────────
  const raycastOpenings = useMemo(() => createGlbOpeningRaycast(identity), [identity])
  const shuttersInView = useFirstPersonHud((state) => state.shuttersInView)
  const touch = useViewer((state) => state.walkthroughInputMode === 'touch')
  const walkDoorRef = useRef<{ hit: THREE.Object3D; node: THREE.Object3D } | null>(null)
  const walkPromptRef = useRef<{ isOpen: boolean; verb?: string } | null>(null)
  const lastWalkKey = useRef<string | null>(null)

  // Each frame in walkthrough, report the floor + room the camera stands in and
  // the openable directly ahead (a forward ray from screen centre) so the host
  // can draw the reticle prompt. Fires the callback only when the state changes.
  useFrame(() => {
    if (!walkingOnFoot) return
    camera.getWorldPosition(_walkPos)

    let floor: GlbLevelEntry | null = levels[0] ?? null
    for (const level of levels) {
      if (_walkPos.y >= level.baseY - 0.5) floor = level
      else break
    }
    const floorLabel = floor ? ((floor.node.userData as PascalExtras).label ?? floor.id) : null
    const zone = floor ? zoneAtPoint(_walkPos, floor.id) : null

    _reticleRaycaster.far = Math.max(WALK_REACH, bakedWalkthroughSettings.seeDistance)
    _reticleRaycaster.setFromCamera(_reticleNdc, camera)
    const hit = raycastOpenings(
      _reticleRaycaster,
      _reticleRaycaster.intersectObject(gltf.scene, true)[0],
    )
    let doorNode: { hit: THREE.Object3D; node: THREE.Object3D } | null = null
    let doorId = ''
    let door: { label: string; isOpen: boolean; verb?: string } | null = null
    if (hit) {
      const node = findIdentityAncestor(hit.object)
      const extras = node?.userData as PascalExtras | undefined
      const lightOnly =
        extras?.pascalId &&
        interactiveItems?.some(
          (item) =>
            item.pascalId === extras.pascalId &&
            item.procedural?.lights.length &&
            operableParts(item.procedural.recipe ?? { parts: item.procedural.parts }).length === 0,
        )
      const item = toggleableItem(extras?.pascalId)
      if (node && extras?.kind === 'procedural-item' && (extras.clips?.length || lightOnly)) {
        doorNode = { hit: hit.object, node }
        const part = findProceduralMotionAncestor(hit.object)
        const state = useInteractive.getState().procedural[extras.pascalId as AnyNodeId]
        const isOpen = lightOnly
          ? (state?.lightsOn ?? useInteractive.getState().lampDefault)
          : part
            ? Boolean(state?.parts[part.partId])
            : Object.values(state?.parts ?? {}).some(Boolean)
        const clips = part?.clip ? [part.clip] : extras.clips
        const isSpin = part
          ? part.kind === 'spin'
          : (clips?.every((clip) => clip.endsWith(': loop')) ?? false)
        const label = lightOnly
          ? (extras.label ?? 'Lights')
          : (part?.partId.replaceAll('_', ' ') ?? extras.label ?? 'Item')
        door = {
          label,
          isOpen,
          verb: lightOnly || isSpin ? (isOpen ? 'turn off' : 'turn on') : isOpen ? 'close' : 'open',
        }
        doorId = `${extras.pascalId}:${part?.partId ?? 'all'}`
      } else if (node && item) {
        doorNode = { hit: hit.object, node }
        doorId = item.pascalId
        const prompt = itemPrompt(item.pascalId, item.label, item.interactive)
        door = { label: prompt.label, isOpen: prompt.isOn, verb: prompt.verb }
      } else if (node && extras?.openable && extras.clips?.length) {
        doorNode = { hit: hit.object, node }
        doorId = extras.pascalId as string
        door = { label: extras.label ?? 'Door', isOpen: openIds.current.has(doorId) }
      } else if (node && extras?.pascalId && loopMechanisms.has(extras.pascalId)) {
        doorNode = { hit: hit.object, node }
        doorId = extras.pascalId
        const isOpen = Boolean(useInteractive.getState().mechanisms[doorId as AnyNodeId])
        door = { label: extras.label ?? 'Item', isOpen, verb: isOpen ? 'turn off' : 'turn on' }
      }
    }
    if (hit && !doorNode) {
      const node = findIdentityAncestor(hit.object)
      if ((node?.userData as PascalExtras | undefined)?.shutters && node)
        doorNode = { hit: hit.object, node }
    }
    const inReach = !!hit && hit.distance <= WALK_REACH
    const seenInteract =
      !inReach && hit && door && hit.distance <= bakedWalkthroughSettings.seeDistance
        ? {
            label: door.label,
            verb: door.verb ?? (door.isOpen ? 'close' : 'open'),
            kind: (doorNode?.node.userData as PascalExtras | undefined)?.kind ?? 'item',
            distance: hit.distance,
          }
        : null
    walkDoorRef.current = inReach ? doorNode : null
    walkPromptRef.current = inReach ? door : null
    if (!inReach) door = null

    useFirstPersonHud.getState().setHud({
      seenInteract,
      shuttersInView:
        inReach && Boolean((doorNode?.node.userData as PascalExtras | undefined)?.shutters),
      canClose: false,
      zoneLabel: zone?.label ?? null,
      floorLabel,
      interact: door
        ? { label: door.label, verb: door.verb ?? (door.isOpen ? 'close' : 'open') }
        : null,
    })
    const key = `${floor?.id ?? ''}|${zone?.id ?? ''}|${door ? `${doorId}:${door.isOpen}` : ''}`
    if (key !== lastWalkKey.current) {
      lastWalkKey.current = key
      onWalkthroughChange?.({ zoneLabel: zone?.label ?? null, floorLabel, door })
    }
  })

  // E or click activates the openable in view. The click also re-locks the
  // pointer through the walkthrough controller; no selection happens.
  const activateWalkDoor = useCallback(
    (shutterHit = false) => {
      const target = walkDoorRef.current
      if (!target) return
      if (shutterHit && target.node.userData.shutters && isGlbShutterHit(target.hit, target.node)) {
        playShutterSound(target.node)
        toggleGlbShutters(target.node)
        return
      }
      const prompt = walkPromptRef.current
      const extras = target.node.userData as PascalExtras
      const switches = prompt?.verb !== undefined && !['open', 'close'].includes(prompt.verb)
      const sound = switches
        ? OPEN_SOUNDS.switch
        : openingSound(
            (extras.pascalId && sceneNodes?.[extras.pascalId]) || { type: extras.kind ?? 'door' },
          )
      const play = (settled?: Promise<void>, as: CalloutSound = sound) => {
        if (!prompt) return
        // A garage door's motor runs the whole way, so it starts with the press.
        if (!(prompt.isOpen && settled) || as === OPEN_SOUNDS.garage) {
          emitter.emit('interaction:sound', prompt.isOpen ? as.off : as.on)
          return
        }
        if (as.swing) emitter.emit('interaction:sound', as.swing)
        void settled.then(() => emitter.emit('interaction:sound', as.off))
      }
      const item = toggleableItem(extras.pascalId)
      if (item) {
        play()
        operateItem(item.pascalId, item.interactive)
        return
      }
      if (toggleProcedural(target.hit, target.node)) {
        // A recipe's door or lid swings, its drawer slides; both land on the motion's end.
        const sliding = findProceduralMotionAncestor(target.hit)?.kind === 'slide'
        if (switches) play()
        else
          play(
            proceduralSettled(extras.pascalId as AnyNodeId),
            sliding ? OPEN_SOUNDS.drawer : OPEN_SOUNDS.panel,
          )
      } else if (toggleLoopMechanism(target.node)) play()
      else play(toggleOpenable(target.node))
    },
    [sceneNodes, toggleableItem, toggleLoopMechanism, toggleOpenable, toggleProcedural],
  )
  const activateWalkShutters = useCallback(() => {
    const shutters = walkDoorRef.current?.node
    if (!shutters?.userData.shutters) return
    playShutterSound(shutters)
    toggleGlbShutters(shutters)
  }, [])
  useFrame(() => {
    if (!walkingOnFoot || useViewer.getState().walkthroughInputMode !== 'touch') return
    if (consumeWalkthroughInteract()) activateWalkDoor()
    if (consumeWalkthroughShutters()) activateWalkShutters()
  })

  useEffect(() => {
    if (!walkingOnFoot) return
    const onKey = (event: KeyboardEvent) => {
      if (useViewer.getState().walkthroughInputMode === 'touch') return
      if (event.key.toLowerCase() === 'e') activateWalkDoor()
      if (event.key.toLowerCase() === 'f' && !event.repeat) activateWalkShutters()
    }
    const canvas = document.querySelector('canvas')
    window.addEventListener('keydown', onKey)
    const onClick = () => {
      if (useViewer.getState().walkthroughInputMode === 'desktop') activateWalkDoor(true)
    }
    canvas?.addEventListener('click', onClick)
    return () => {
      window.removeEventListener('keydown', onKey)
      canvas?.removeEventListener('click', onClick)
    }
  }, [walkingOnFoot, activateWalkDoor, activateWalkShutters])

  // Clear the HUD (and stale targeting) whenever the walk ends, or turns into a drone flight.
  useEffect(() => {
    if (walkingOnFoot) return
    walkDoorRef.current = null
    lastWalkKey.current = null
    useFirstPersonHud.getState().reset()
    onWalkthroughChange?.(null)
  }, [walkingOnFoot, onWalkthroughChange])

  useEffect(() => () => useFirstPersonHud.getState().reset(), [])

  const lastHover = useRef<string | null>(null)
  const handlePointerMove = useCallback(
    (event: ThreeEvent<PointerEvent>) => {
      event.stopPropagation()
      if (walkthroughMode || !onPick) return
      const pick = resolveGlbPick(
        filterXrayHits(
          filterSectionHits(event.intersections, useViewer.getState(), (hit) =>
            isSectionObject(hit.object),
          ),
          useViewer.getState(),
        ),
        identity,
      )
      document.body.style.cursor = pick ? 'pointer' : 'auto'
      const key = pick ? `${pick.nodeId}:${pick.point?.join(',') ?? ''}` : null
      if (key === lastHover.current) return
      lastHover.current = key
      onPick({
        type: 'hover',
        pick,
        modifiers: modifiersOf(event.nativeEvent),
        ...pickDetails(pick, event),
      })
    },
    [identity, onPick, walkthroughMode],
  )

  const handlePointerOut = useCallback(() => {
    document.body.style.cursor = 'auto'
    if (lastHover.current === null) return
    lastHover.current = null
    onPick?.({ type: 'hover', pick: null, modifiers: NO_MODIFIERS })
  }, [onPick])

  // The host's rules decide the selection; what the element can do is offered
  // on its selection callout, never run by the click itself.
  const handleClick = useCallback(
    (event: ThreeEvent<MouseEvent>) => {
      event.stopPropagation()
      // Walkthrough handles its own door activation (E / canvas click) and never
      // selects.
      if (walkthroughMode || !onPick || tapAllowsClick() === false) return
      const pick = resolveGlbPick(
        filterXrayHits(
          filterSectionHits(event.intersections, useViewer.getState(), (hit) =>
            isSectionObject(hit.object),
          ),
          useViewer.getState(),
        ),
        identity,
      )
      onPick({
        type: 'click',
        pick,
        modifiers: modifiersOf(event.nativeEvent),
        ...pickDetails(pick, event),
      })
    },
    [identity, onPick, walkthroughMode],
  )

  // A click on empty space clears the room and the element (the floor stays).
  const handlePointerMissed = useCallback(
    (event: MouseEvent) => {
      if (useViewer.getState().walkthroughMode || !onPick || tapAllowsClick() === false) return
      onPick({ type: 'click', pick: null, modifiers: modifiersOf(event) })
    },
    [onPick],
  )

  useEffect(
    () => () => {
      const { outliner } = useViewer.getState()
      if (outlineSyncRef.current) {
        outliner.selectedObjects.length = 0
        outliner.hoveredObjects.length = 0
      }
      document.body.style.cursor = 'auto'
      // Restore ceilings/roof — the GLB scene is cached by drei and may be reused.
      for (const mesh of occluderOwnMeshes) clearShadowOnly(mesh)
    },
    [occluderOwnMeshes],
  )

  return (
    <group ref={rootRef}>
      {walkingOnFoot && shuttersInView && !touch ? <GlbShuttersPrompt /> : null}
      <SectionGroup>
        <BakedSiteSurfaces scopes={siteSurfaceScopes} />
        <primitive
          object={gltf.scene}
          onClick={handleClick}
          onPointerMissed={handlePointerMissed}
          onPointerMove={handlePointerMove}
          onPointerOut={handlePointerOut}
        />
        {/* Re-light + re-animate the baked artifact from the DB scene graph,
          joined to the baked nodes by pascalId. */}
        {interactiveItems?.length ? (
          <GlbInteractive actions={actions} identity={identity} items={interactiveItems} />
        ) : null}
        {/* Scans + guides, stripped from the bake and re-added from scene data,
          anchored to their parent level's baked node. */}
        {referenceNodes?.length ? (
          <GlbReferenceNodes identity={identity} nodes={referenceNodes} />
        ) : null}
        {/* `bake: 'replace'` nodes (plugin trees): baked meshes hidden above, the
          live instanced render portaled per level via each kind's bakeReplaceRenderer. */}
        {replaceNodes?.length ? (
          <GlbReplaceInstances identity={identity} nodes={replaceNodes} resolve={resolveNode} />
        ) : null}
      </SectionGroup>
      <GlbSelectionCallout
        renderCallout={renderCallout}
        identity={identity}
        isOpen={isOpen}
        items={interactiveItems}
        loopMechanisms={loopMechanisms}
        sceneNodes={sceneNodes}
        toggleOpen={toggleOpenable}
      />
      <GlbDaylightGround scopes={siteSurfaceScopes} />
    </group>
  )
}

function playShutterSound(node: THREE.Object3D) {
  const id = (node.userData as PascalExtras).pascalId as AnyNodeId | undefined
  const open = id && useInteractive.getState().mechanismParts[`${id}:shutters`]
  emitter.emit('interaction:sound', open ? OPEN_SOUNDS.shutters.off : OPEN_SOUNDS.shutters.on)
}

const NO_MODIFIERS: GlbPickEvent['modifiers'] = {
  alt: false,
  ctrl: false,
  meta: false,
  shift: false,
}

function modifiersOf(event: MouseEvent): GlbPickEvent['modifiers'] {
  return { alt: event.altKey, ctrl: event.ctrlKey, meta: event.metaKey, shift: event.shiftKey }
}

const NO_RAYCAST = () => {}

/** A merged batch shows its baked material, or in monochrome the themed clay of its role. */
function applyBatchLook(
  batch: THREE.Mesh,
  textures: boolean,
  sceneTheme: Parameters<typeof createSurfaceRoleMaterial>[3],
) {
  const { role, bakedMaterial } = batch.userData as {
    role?: SurfaceRole
    bakedMaterial: THREE.Material
  }
  // Both the original paint and the cached role material are borrowed by this batch.
  batch.material =
    textures || !role
      ? bakedMaterial
      : createSurfaceRoleMaterial(role, 'clay', THREE.DoubleSide, sceneTheme)
}

/**
 * The colored appearance's ground under a baked artifact (the bake strips the live horizon
 * disc): the squared daylight ground just under the baked site fill, so the parcel keeps its own
 * surface; the atmosphere's fog takes it to the horizon.
 */
function GlbDaylightGround({ scopes }: { scopes: ReturnType<typeof bakedSiteSurfaceScopes> }) {
  const atmosphere = useSceneAtmosphere()
  const daylight = isDaylightAtmosphere(atmosphere)
  // The baked site fill (the site's own opaque surface) becomes the daylight parcel: a neutral,
  // slightly lighter surface so the lot reads as its own place on the squared ground.
  useEffect(() => {
    if (!daylight) return
    const parcel = createDaylightGroundMaterial(false, { color: DAYLIGHT_PARCEL })
    const swapped: [THREE.Mesh, THREE.Material | THREE.Material[]][] = []
    for (const { parent, objects } of scopes) {
      if ((parent.userData as PascalExtras).kind !== 'site') continue
      for (const child of objects) {
        const mesh = child as THREE.Mesh
        const material = mesh.material as THREE.Material | undefined
        if (!mesh.isMesh || (mesh.userData as PascalExtras).pascalId || !material) continue
        if (Array.isArray(material) || material.transparent) continue
        swapped.push([mesh, mesh.material])
        mesh.material = parcel
      }
    }
    return () => {
      for (const [mesh, material] of swapped) mesh.material = material
      parcel.dispose()
    }
  }, [daylight, scopes])
  const solid = useViewer((state) => state.shading === 'solid')
  const material = useMemo(() => {
    if (!daylight) return null
    const ground = createDaylightGroundMaterial(solid, { horizon: atmosphere?.fogRadiance })
    ground.polygonOffset = true
    ground.polygonOffsetFactor = 2
    ground.polygonOffsetUnits = 4
    return ground
  }, [atmosphere, daylight, solid])
  useEffect(() => () => material?.dispose(), [material])
  if (!material) return null
  return (
    <mesh
      material={material}
      position={[0, -0.07, 0]}
      raycast={NO_RAYCAST}
      receiveShadow
      rotation={[-Math.PI / 2, 0, 0]}
    >
      <planeGeometry args={[12_000, 12_000]} />
    </mesh>
  )
}

/** Match the walkthrough HUD's secondary key prompt, without requiring host wiring. */
function GlbShuttersPrompt() {
  const i18n = usePascalI18n()
  return (
    <Html fullscreen style={{ pointerEvents: 'none' }}>
      <div className="dark pointer-events-none absolute top-1/2 left-1/2 mt-16 -translate-x-1/2 whitespace-nowrap text-foreground">
        <div className="corner-smooth flex items-center gap-1.5 rounded-full border border-border/40 bg-background/80 px-3 py-1 text-xs shadow-elevation-3 backdrop-blur-xl">
          <kbd className="rounded border border-border/60 bg-white/10 px-1.5 py-0.5 font-mono text-[10px]">
            F
          </kbd>
          <span className="font-medium">
            {i18n._({ id: 'viewer.walkthrough.shutters', message: 'Shutters' })}
          </span>
        </div>
      </div>
    </Html>
  )
}

function pickDetails(pick: ReturnType<typeof resolveGlbPick>, event: ThreeEvent<MouseEvent>) {
  if (!pick) return {}
  const native = event.nativeEvent as PointerEvent
  return {
    worldPosition: pick.worldPosition,
    normal: pick.normal,
    hitObject: pick.hitObject,
    pointerType: native.pointerType ?? 'mouse',
    clientX: native.clientX,
    clientY: native.clientY,
  }
}
