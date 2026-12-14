'use client'

import {
  hiddenWallPointerEventsHeld,
  useLiveNodeOverrides,
  useNodes,
  useRegistry,
  useScene,
  useSceneNodeSelector,
  type WallFace,
  type WallFaceScript,
  type WallNode,
  wallFaceScriptPlacement,
} from '@pascal-app/core'
import {
  getWallFinishData,
  getWallFinishRefs,
  NodeRenderer,
  SHADOW_ONLY_LAYER,
  useLibraryMaterialsVersion,
  useNodeEvents,
  useViewer,
} from '@pascal-app/viewer'
import { type ComponentProps, useEffect, useLayoutEffect, useMemo, useRef } from 'react'
import type { Mesh } from 'three'
import { useShallow } from 'zustand/react/shallow'
import { FinishScriptModel } from '../shared/finish-script-model'
import { createPlaceholderGeometry } from '../shared/placeholder-geometry'
import { getCurtainAwareWallMaterials } from './curtain-wall-materials'
import {
  extractWallSelectionRay,
  WALL_COLLISION_MESH_NAME,
  wallPointerEventsSuppressed,
} from './pointer-transparency'
import { createWallRayHitClassifier } from './selection-hit-owner'
import { createWallTreatmentSelector, useWallTreatmentLevelData } from './treatment-level-data'
import {
  createWallExtraSlotMaterials,
  hasWallTreatments,
  WallTreatments,
  wallTreatmentProudOffsets,
} from './treatments'

/**
 * A face's finish its script built, under the wall like the wall's other face geometry: the
 * build's frame at the face's base, 1 mm proud of the face, mirrored through the wall for face b.
 */
function WallFaceScriptModel({
  node,
  face,
  script,
}: {
  node: WallNode
  face: WallFace
  script: WallFaceScript
}) {
  const placement = useSceneNodeSelector(
    useShallow((nodes) => {
      const at = wallFaceScriptPlacement(nodes, node.id, face)
      return at ? [...at.position, at.scale[2]] : []
    }),
  )
  if (placement.length === 0) return null
  const [x, y, z, out] = placement as [number, number, number, number]
  return (
    <group position={[x, y, z]} scale={[1, 1, out]}>
      <FinishScriptModel ownerId={node.id} parentId={node.parentId} script={script} />
    </group>
  )
}

function WallTreatmentSubscription(
  props: Omit<ComponentProps<typeof WallTreatments>, 'levelData'>,
) {
  const { node } = props
  const selector = useMemo(
    () => createWallTreatmentSelector(node, wallTreatmentProudOffsets(node)),
    [node],
  )
  const levelData = useWallTreatmentLevelData(selector)
  return levelData ? <WallTreatments {...props} levelData={levelData} /> : null
}

/**
 * Thin wall renderer.
 *
 * Mounts a placeholder mesh, registers it with `sceneRegistry`, marks the
 * node dirty so `WallSystem` fills the geometry on the next frame, and
 * recursively renders hosted children (doors / windows / wall-mounted
 * items) inside the wall's local frame.
 *
 * Behaviorally identical to the legacy `WallRenderer` in
 * `@pascal-app/viewer/components/renderers/wall/wall-renderer.tsx`.
 * Phase 6 deletes the legacy file; until then both coexist and the Phase 0
 * shims pick which one renders based on `nodeRegistry.has('wall')`.
 *
 * No `geometry` field on the wall definition yet — wall's geometry depends
 * on level-batch miter data (see `WallSystem.calculateLevelMiters`), which
 * doesn't fit the generic `(node, ctx) => Group` shape without `ctx.levelData`.
 * That decision lands in a later milestone; for now the system retains
 * ownership of the rebuild loop.
 */
function CurtainWallShadowMesh() {
  const shadowRef = useRef<Mesh>(null!)
  const shadowPlaceholderGeometry = useMemo(() => createPlaceholderGeometry(), [])

  useEffect(() => {
    return () => {
      const current = shadowRef.current?.geometry
      if (current && current !== shadowPlaceholderGeometry) current.dispose()
      shadowPlaceholderGeometry.dispose()
    }
  }, [shadowPlaceholderGeometry])

  return (
    <mesh
      castShadow
      geometry={shadowPlaceholderGeometry}
      layers={SHADOW_ONLY_LAYER}
      name="curtain-wall-shadow"
      raycast={() => {}}
      ref={shadowRef}
      userData={{ pascalExport: 'strip' }}
    >
      <meshBasicMaterial />
    </mesh>
  )
}

const WallRenderer = ({ node }: { node: WallNode }) => {
  const ref = useRef<Mesh>(null!)
  const placeholderGeometry = useMemo(() => createPlaceholderGeometry(3), [])
  const collisionPlaceholderGeometry = useMemo(() => createPlaceholderGeometry(), [])

  useRegistry(node.id, 'wall', ref)

  // biome-ignore lint/correctness/useExhaustiveDependencies: re-dirty when wallType changes so CurtainWallShadowMesh mounts before syncAuxiliaryGeometry runs
  useLayoutEffect(() => {
    useScene.getState().markDirty(node.id)
  }, [node.id, node.wallType])

  useEffect(() => {
    return () => {
      placeholderGeometry.dispose()
      collisionPlaceholderGeometry.dispose()
    }
  }, [collisionPlaceholderGeometry, placeholderGeometry])

  const rawHandlers = useNodeEvents(node, 'wall')
  // Hidden walls participate in hover/selection NEAREST-FIRST: when the
  // wall-mode pass hides this wall (`WallCutout` stamps `userData.wallHidden`
  // — X-ray 'down' mode, cutaway-hidden faces, auto-mode interior
  // partitions), its invisible full-height collision mesh handles the event
  // only when no hit that OWNS selection semantics outranks it — its own
  // hosted doors / windows / wall-mounted children, any selectable at
  // ~equal-or-nearer depth (device boxes at the face), or wall-mounted gear
  // on a wall behind it (the #683 D4 receptacle class) all win instead.
  // Passive geometry (Bones framing members, the wall's own render mesh,
  // gizmos — see `selection-hit-owner.ts`) never outranks it. Returning
  // early without stopPropagation lets R3F continue to that next
  // intersection. Free-standing objects clearly BEHIND the wall no longer
  // steal the hover: the wall in front highlights (the Bones framing
  // renders exactly there).
  // Two exceptions keep ALL events (see `wallPointerEventsSuppressed`):
  // delete mode (hidden walls stay hover-targetable for the deleteInvisible
  // highlight flow) and a live hidden-wall pointer hold (a door / window
  // move / place tool is tracking the cursor via wall events — without the
  // wall the opening detaches into the floor free-follow).
  const classifyRayHit = useMemo(() => createWallRayHitClassifier(node.id), [node.id])
  const handlers = useMemo(() => {
    const gated = {} as typeof rawHandlers
    for (const key of Object.keys(rawHandlers) as (keyof typeof rawHandlers)[]) {
      const fn = rawHandlers[key] as (e: unknown) => void
      ;(gated as Record<string, (e: unknown) => void>)[key] = (e: unknown) => {
        const wallHidden = ref.current?.userData?.wallHidden === true
        if (
          wallPointerEventsSuppressed({
            wallHidden,
            hoverHighlightMode: useViewer.getState().hoverHighlightMode,
            hiddenWallHoldActive: hiddenWallPointerEventsHeld(),
            // Reduced lazily: visible walls never suppress, so don't walk
            // the intersection list for every hover move over them.
            selectionRay: wallHidden
              ? extractWallSelectionRay(e, ref.current, classifyRayHit)
              : undefined,
          })
        ) {
          return
        }
        fn(e)
      }
    }
    return gated
  }, [classifyRayHit, rawHandlers])
  const shading = useViewer((s) => s.shading)
  const textures = useViewer((s) => s.textures)
  const colorPreset = useViewer((s) => s.colorPreset)
  const sceneTheme = useViewer((s) => s.sceneTheme)
  const childNodes = useNodes(node.children ?? []).filter((child) => child !== undefined)
  const treatmentOverride = useLiveNodeOverrides((state) => state.overrides.get(node.id))
  const treatmentNode = useMemo(
    () => (treatmentOverride ? ({ ...node, ...treatmentOverride } as WallNode) : node),
    [node, treatmentOverride],
  )
  // Subscribe to the scene-material palette so editing a `scene:` material a
  // wall slot references re-renders the wall live (the wall-system geometry
  // dirty loop never fires for a material-only edit). `getMaterialsForWall`'s
  // content hash keeps unaffected walls on their cached materials.
  const sceneMaterials = useScene((s) => s.materials)
  // Same for the dynamic library: AI-generated `library:mtl_*` presets
  // register after mount, and a dangling ref cached as the slot default must
  // re-resolve when they land.
  const libraryMaterialsVersion = useLibraryMaterialsVersion()
  // Built geometry's groups index its finish palette; WallCutout swaps the
  // array whenever a rebuild changes that palette.
  const finishData = getWallFinishData(ref.current?.geometry)
  const baseMaterials = getCurtainAwareWallMaterials(
    treatmentNode,
    shading,
    textures,
    colorPreset,
    sceneTheme,
    sceneMaterials,
    finishData?.refs ?? getWallFinishRefs(ref.current?.geometry),
    finishData?.underpinning,
  ).visible
  // Trim and scripted finishes dress a wall's faces: a curtain wall and a railing have none.
  const hasFaces = node.wallType !== 'curtain' && node.wallType !== 'railing'
  const showTreatments = hasFaces && hasWallTreatments(treatmentNode)
  // biome-ignore lint/correctness/useExhaustiveDependencies: libraryMaterialsVersion invalidates the ref resolution inside createWallExtraSlotMaterials
  const extraMaterials = useMemo(
    () => (showTreatments ? createWallExtraSlotMaterials(node, shading, sceneMaterials) : null),
    [node, sceneMaterials, shading, showTreatments, libraryMaterialsVersion],
  )
  useEffect(
    () => () => {
      if (!extraMaterials) return
      const baseSet = new Set(baseMaterials)
      const owned = new Set(
        Object.values(extraMaterials).filter(
          (entry) =>
            !baseSet.has(entry) &&
            !(entry.userData as { __pascalCachedMaterial?: boolean } | undefined)
              ?.__pascalCachedMaterial,
        ),
      )
      for (const entry of owned) entry.dispose()
    },
    [baseMaterials, extraMaterials],
  )

  return (
    <mesh
      castShadow={node.wallType !== 'curtain'}
      geometry={placeholderGeometry}
      material={baseMaterials}
      receiveShadow
      ref={ref}
      visible={node.visible}
    >
      {node.wallType === 'curtain' && <CurtainWallShadowMesh />}
      <mesh
        geometry={collisionPlaceholderGeometry}
        name={WALL_COLLISION_MESH_NAME}
        visible={false}
        {...handlers}
      />

      {showTreatments && extraMaterials && (
        <WallTreatmentSubscription
          childrenNodes={childNodes}
          materials={extraMaterials}
          node={treatmentNode}
        />
      )}

      {hasFaces &&
        (['a', 'b'] as const).map((face) => {
          const script = node.finishScripts?.[face]
          return script ? (
            <WallFaceScriptModel face={face} key={face} node={node} script={script} />
          ) : null
        })}

      {(node.children ?? []).map((childId) => (
        <NodeRenderer key={`${node.id}:${childId}`} nodeId={childId} />
      ))}
    </mesh>
  )
}

export default WallRenderer
