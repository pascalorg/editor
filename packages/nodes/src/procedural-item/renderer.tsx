'use client'
import {
  type AnyNode,
  type AnyNodeId,
  emitter,
  isNativeWall,
  shownNode,
  useDrawnOverrides,
  useDrawnTransforms,
  useInteractive,
  useRegistry,
  useScene,
} from '@pascal-app/core'
import {
  type EvaluatedMotion,
  motionAxis,
  motionRestOffset,
  type ProceduralItemNode,
  ProceduralMotionController,
  proceduralLocalPose,
} from '@pascal-app/core/procedural-items'
import {
  cloneWithProceduralEmission,
  createSurfaceRoleMaterial,
  linkedVisualSources,
  lod0Locked,
  materialCastsShadow,
  NodeRenderer,
  notifyRoomMaterialsChanged,
  proceduralSlotMeshes,
  projectedLevel,
  registerVisualOwner,
  resolveMaterialRef,
  resolveSlotDefaultMaterial,
  setProceduralEmission,
  useItemLightPool,
  useLibraryMaterialsVersion,
  useNodeEvents,
  useViewer,
  type VisualLevel,
  visualBudgetForCamera,
  withLiveTransform,
} from '@pascal-app/viewer'
import { useFrame, useThree } from '@react-three/fiber'
import { type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Box3, Group, Mesh, Vector3 } from 'three'
import { canRegisterItemLight } from '../shared/item-light-placement'
import { releaseFromBatch } from '../shared/node-batch/release'
import { setProceduralMotionPlaying } from './animation'
import { acquireProceduralGeometry, type BuiltItem, geometrySignature } from './geometry'

const axis = new Vector3()
const noRaycast = () => {}
// What a hidden mesh raycast with, which may be SceneBVH's accelerated raycast.
const hiddenRaycasts = new WeakMap<Mesh, Mesh['raycast']>()
// Hidden mesh sets are skipped by raycasts too (three raycasts invisible objects).
function setDrawn(container: Group, drawn: boolean) {
  container.visible = drawn
  container.traverse((child) => {
    if (!(child instanceof Mesh)) return
    if (drawn) {
      child.raycast = hiddenRaycasts.get(child) ?? child.raycast
      hiddenRaycasts.delete(child)
    } else if (child.raycast !== noRaycast) {
      hiddenRaycasts.set(child, child.raycast)
      child.raycast = noRaycast
    }
  })
}
export default function ProceduralRenderer({ node }: { node: ProceduralItemNode }) {
  const ref = useRef<Group>(null!)
  // Part-tree designs draw their merged rest pose while idle and their joint groups while moving.
  const restRef = useRef<Group>(null)
  const splitRef = useRef<Group>(null)
  const controller = useRef<ProceduralMotionController | null>(null)
  const lastCommand = useRef(0)
  // The commanded run whose end is still to be announced (a door or drawer landing).
  const settling = useRef<number | null>(null)
  const awake = useRef(false)
  const get = useThree((state) => state.get)
  const invalidate = useThree((state) => state.invalidate)
  const overrides = useDrawnOverrides((s) => s.overrides.get(node.id))
  const live = useDrawnTransforms((s) => s.get(node.id as AnyNodeId))
  const effective = withLiveTransform(
    { ...node, ...overrides } as AnyNode,
    live,
  ) as ProceduralItemNode
  // Only wall and ceiling hosts pose a design; a level host changes with every child it gains.
  const host = useScene(() => {
    const parent = shownNode(node.parentId)
    return isNativeWall(parent) || parent?.type === 'ceiling' ? parent : undefined
  })
  const hostOverride = useDrawnOverrides((s) =>
    node.parentId ? s.overrides.get(node.parentId) : undefined,
  )
  const { position, rotation } = proceduralLocalPose(
    effective,
    host ? { [host.id]: { ...host, ...hostOverride } as AnyNode } : {},
  )
  const sceneMaterials = useScene((s) => s.materials)
  const shading = useViewer((s) => s.shading),
    textures = useViewer((s) => s.textures),
    colorPreset = useViewer((s) => s.colorPreset),
    sceneTheme = useViewer((s) => s.sceneTheme)
  const libraryVersion = useLibraryMaterialsVersion()
  const [tier, setTier] = useState<VisualLevel>(0)
  const key = geometrySignature(effective, tier)
  const pendingBuild = useRef<(() => void) | null>(null)
  const leaseValue = useRef<BuiltItem | null>(null)
  const [built, setBuilt] = useState<BuiltItem | null>(null)
  const lightsOn = useInteractive(
    (state) => state.procedural[node.id]?.lightsOn ?? state.lampDefault,
  )
  const handlers = useNodeEvents(node as unknown as AnyNode, 'procedural-item' as AnyNode['type'])
  useRegistry(node.id as AnyNodeId, 'procedural-item', ref)
  const poseKey = JSON.stringify([position, rotation])
  // biome-ignore lint/correctness/useExhaustiveDependencies: poseKey is the rendered pose
  useLayoutEffect(() => {
    // Re-rendering a changed pose restores base Y after the previous frame consumed the
    // elevation mark; an unchanged one is not reapplied, and a mark would release the batch.
    useScene.getState().markDirty(node.id as AnyNodeId)
  }, [poseKey, node.id])
  useLayoutEffect(() => {
    let release: (() => void) | undefined
    const build = () => {
      if (!leaseValue.current && !lod0Locked()) {
        const { gl, camera, clock } = get()
        if (!visualBudgetForCamera(gl, clock.elapsedTime, camera).tryAdmit(1, 'missing')) {
          pendingBuild.current = build
          invalidate()
          return
        }
      }
      pendingBuild.current = null
      const [recipe, parameters, , level] = JSON.parse(key)
      const lease = acquireProceduralGeometry({ recipe, parameters } as ProceduralItemNode, level)
      leaseValue.current = lease.value
      release = lease.release
      setBuilt(lease.value)
    }
    build()
    return () => {
      pendingBuild.current = null
      release?.()
    }
  }, [get, invalidate, key])
  useEffect(() => () => void setProceduralMotionPlaying(node.id, false), [node.id])
  // A recessed design's host ceiling re-cuts whenever its cut can move, live values included.
  const cutKey = effective.recipe.cuts
    ? JSON.stringify([
        node.parentId,
        effective.position,
        effective.rotation,
        effective.parameters,
        effective.visible,
        effective.recipe.cuts,
        effective.recipe.surfaces,
        effective.recipe.mounting?.reference,
      ])
    : ''
  useEffect(() => {
    const parentId = node.parentId as AnyNodeId | null
    if (!(cutKey && parentId)) return
    const recut = (id: string | null | undefined = parentId) => {
      if (id && useScene.getState().nodes[id as AnyNodeId])
        useScene.getState().markDirty(id as AnyNodeId)
    }
    recut()
    return () => recut()
  }, [cutKey, node.parentId])
  // Another scene is loaded with everything as it comes.
  const unset = useInteractive((state) => !(node.id in state.procedural))
  // biome-ignore lint/correctness/useExhaustiveDependencies: unset puts the joints back too
  useLayoutEffect(() => {
    // Continuous joints start running, as in the baked viewer; flat spins keep #930's default.
    const running = new Set(
      (node.recipe.joints ?? [])
        .filter((joint) => joint.kind === 'continuous')
        .map((joint) => joint.child),
    )
    controller.current = built
      ? new ProceduralMotionController(
          built.evaluation.motions,
          Object.fromEntries([...running].map((partId) => [partId, true])),
        )
      : null
    lastCommand.current = 0
    if (built)
      useInteractive
        .getState()
        .initProcedural(
          node.id,
          [...new Set(built.evaluation.motions.map((motion) => motion.partId))],
          [...running],
        )
    for (const motion of built?.evaluation.motions ?? []) {
      const group = ref.current?.getObjectByName(`${node.id}__motion__${motion.id}`)
      if (!group) continue
      group.position.set(...motionRestOffset(motion, built!.evaluation.motions))
      group.quaternion.identity()
    }
    if (restRef.current) setDrawn(restRef.current, true)
    if (splitRef.current) setDrawn(splitRef.current, false)
    if (built?.evaluation.motions.length) {
      awake.current = true
      invalidate()
    }
  }, [built, node.id, invalidate, node.recipe.joints, unset])
  useEffect(
    () =>
      useInteractive.subscribe((state, previous) => {
        if (state.procedural[node.id] === previous.procedural[node.id]) return
        awake.current = true
        invalidate()
      }),
    [node.id, invalidate],
  )
  const localBounds = useMemo(
    () =>
      built
        ? new Box3(new Vector3(...built.evaluation.min), new Vector3(...built.evaluation.max))
        : null,
    [built],
  )
  const committed = useRef<VisualLevel | null>(null)
  const settled = useRef(new Set<() => void>())
  useLayoutEffect(() => {
    // setBuilt runs in the preceding layout effect. Its geometry is committed on the following render.
    if (!built || built !== leaseValue.current) return
    committed.current = tier
    if (!tier) {
      for (const done of settled.current) done()
      settled.current.clear()
    }
  }, [built, tier])
  useLayoutEffect(() => {
    const unregister = registerVisualOwner(async () => {
      setTier(0)
      pendingBuild.current?.()
      if (committed.current === 0) return
      releaseFromBatch(node.id)
      await new Promise<void>((resolve) => settled.current.add(resolve))
    }, invalidate)
    return () => {
      unregister()
      for (const done of settled.current) done()
      settled.current.clear()
    }
  }, [node.id, invalidate])
  useFrame(({ gl, camera, size, clock }, delta) => {
    pendingBuild.current?.()
    if (
      ref.current &&
      localBounds &&
      built &&
      !built.evaluation.motions.length &&
      !built.evaluation.lights.length
    ) {
      const locked = lod0Locked()
      const next = locked
        ? 0
        : projectedLevel(localBounds, ref.current.matrixWorld, camera, size.height, tier)
      if (next !== tier) {
        if (
          !locked &&
          !visualBudgetForCamera(gl, clock.elapsedTime, camera).tryAdmit(
            1,
            next < tier ? 'upgrade' : 'downgrade',
          )
        ) {
          invalidate()
          return
        }
        releaseFromBatch(node.id)
        setTier(next)
      }
    }
    if (!awake.current || !built || !ref.current) return
    const state = useInteractive.getState().procedural[node.id]
    if (state?.motionCommand && state.motionCommand.sequence > lastCommand.current) {
      controller.current?.command(state.motionCommand)
      lastCommand.current = state.motionCommand.sequence
      settling.current = state.motionCommand.sequence
    }
    const frame = controller.current?.tick(delta)
    if (!frame) return
    if (settling.current !== null && frame.settled) {
      emitter.emit('procedural:motion-settled', { nodeId: node.id, sequence: settling.current })
      settling.current = null
    }
    for (const motion of built.evaluation.motions) {
      const group = ref.current.getObjectByName(`${node.id}__motion__${motion.id}`)
      if (!group) continue
      const angle =
        motion.kind === 'spin'
          ? (frame.spins[motion.id]?.phase ?? 0)
          : motion.amount * (frame.fractions[motion.id] ?? 0)
      if (motion.kind === 'slide')
        group.position
          .set(...motionRestOffset(motion, built.evaluation.motions))
          .addScaledVector(axis.set(...motionAxis(motion)), angle)
      else if (motion.direction)
        group.quaternion.setFromAxisAngle(axis.set(...motion.direction), angle)
      else group.rotation[motion.axis] = angle
    }
    if (restRef.current && splitRef.current) {
      const moving =
        frame.pending ||
        Object.values(frame.fractions).some((fraction) => fraction > 0) ||
        Object.values(frame.spins).some((spin) => spin.speed > 0)
      if (restRef.current.visible === moving) {
        setDrawn(restRef.current, !moving)
        setDrawn(splitRef.current, moving)
      }
    }
    // A playing motion draws its own meshes; it rejoins the node batch at the settled pose.
    if (setProceduralMotionPlaying(node.id, frame.pending)) releaseFromBatch(node.id)
    if (frame.pending) invalidate()
    else awake.current = false
  }, -1)
  useLayoutEffect(() => {
    if (!built || !ref.current || !canRegisterItemLight(effective.metadata)) return
    const pool = useItemLightPool.getState()
    const keys: string[] = []
    for (const light of built.evaluation.lights) {
      const key = `${node.id}:procedural:${light.id}`
      keys.push(key)
      const local = new Vector3(...light.position)
      const motion = built.evaluation.motions.find((entry) => entry.id === light.motionGroup)
      if (motion) local.sub(new Vector3(...motion.pivot))
      pool.register({
        key,
        nodeId: node.id,
        color: light.color,
        distance: light.distance,
        getWorldPosition: (out) => {
          const root = ref.current
          if (!root) return false
          const object = light.motionGroup
            ? root.getObjectByName(`${node.id}__motion__${light.motionGroup}`)
            : root
          if (!object) return false
          object.updateWorldMatrix(true, false)
          out.copy(local).applyMatrix4(object.matrixWorld)
          return true
        },
        getIntensity: () => light.intensity,
        isEligible: () =>
          effective.visible !== false &&
          (useInteractive.getState().procedural[node.id]?.lightsOn ??
            useInteractive.getState().lampDefault),
      })
    }
    return () => {
      for (const key of keys) useItemLightPool.getState().unregister(key)
    }
  }, [built, node.id, effective.visible, effective.metadata?.isNew, effective.metadata])
  const materialKey = JSON.stringify([effective.recipe.slots, effective.slots, libraryVersion])
  const materials = useMemo(() => {
    const [slots, overrides] = JSON.parse(materialKey) as [
      ProceduralItemNode['recipe']['slots'],
      ProceduralItemNode['slots'],
    ]
    const emission = new Map(
      built?.evaluation.lights
        .filter((light) => light.emissiveSlot)
        .map((light) => [light.emissiveSlot, light.color]) ?? [],
    )
    return new Map(
      slots.map((s) => {
        const ref = overrides[s.id]
        const material = textures
          ? (resolveMaterialRef(ref, sceneMaterials, shading) ??
            resolveSlotDefaultMaterial(ref?.startsWith('#') ? ref : s.color, shading, 0.75))
          : createSurfaceRoleMaterial('furnishing', colorPreset, undefined, sceneTheme)
        return [
          s.id,
          emission.has(s.id)
            ? cloneWithProceduralEmission(material, emission.get(s.id)!, true)
            : material,
        ] as const
      }),
    )
  }, [materialKey, sceneMaterials, shading, textures, colorPreset, sceneTheme, built])
  useLayoutEffect(() => {
    const slots = new Set<string>()
    for (const light of built?.evaluation.lights ?? []) {
      if (light.emissiveSlot) {
        slots.add(light.emissiveSlot)
        const material = materials.get(light.emissiveSlot)
        if (material) setProceduralEmission(material, lightsOn)
      }
    }
    for (const mesh of ref.current ? proceduralSlotMeshes(ref.current, slots) : []) {
      const active = Array.isArray(mesh.material) ? mesh.material : [mesh.material]
      for (const material of active) setProceduralEmission(material, lightsOn)
    }
  }, [built, materials, lightsOn])
  useLayoutEffect(
    () => () => {
      for (const material of materials.values())
        if (!material.userData.__pascalCachedMaterial) material.dispose()
    },
    [materials],
  )
  const holder = useRef<Group>(null)
  useLayoutEffect(() => {
    const root = holder.current
    if (
      !root ||
      !built ||
      !localBounds ||
      built.evaluation.motions.length ||
      built.evaluation.lights.length
    )
      return
    const [recipe, parameters] = JSON.parse(key)
    const source = { recipe, parameters } as ProceduralItemNode
    linkedVisualSources.set(root, {
      viewer: get,
      templateNodeId: node.id,
      bounds: localBounds,
      hash: (level) => String(level),
      load: async (hash) => {
        const lease = acquireProceduralGeometry(source, Number(hash) as VisualLevel)
        const group = new Group()
        for (const batch of lease.value.rest ?? lease.value.batches) {
          const mesh = new Mesh(batch.geometry, materials.get(batch.slot))
          mesh.castShadow = materialCastsShadow(mesh.material)
          mesh.receiveShadow = true
          group.add(mesh)
        }
        return { root: group, release: lease.release }
      },
    })
    return () => {
      linkedVisualSources.delete(root)
    }
  }, [built, get, key, localBounds, materials, node.id])
  const meshes = useMemo(() => {
    const make = (batch: NonNullable<BuiltItem['rest']>[number], geometry = batch.geometry) => {
      const mesh = new Mesh(geometry, materials.get(batch.slot))
      mesh.name = `slot_${batch.slot}`
      mesh.userData = { slotId: batch.slot, proceduralRanges: batch.ranges }
      mesh.castShadow = materialCastsShadow(mesh.material)
      mesh.receiveShadow = true
      return { mesh, motionGroup: batch.motionGroup }
    }
    return {
      split:
        built?.batches.map((batch) => make(batch, batch.motionGeometry ?? batch.geometry)) ?? [],
      rest: built?.rest?.map((batch) => make(batch)) ?? [],
    }
  }, [built, materials])
  // biome-ignore lint/correctness/useExhaustiveDependencies: publish after React installs the replacement materials.
  useLayoutEffect(() => {
    if (ref.current) notifyRoomMaterialsChanged(ref.current)
  }, [meshes])
  const motions = built?.evaluation.motions ?? []
  const motionGroup = (motion: EvaluatedMotion): ReactNode => (
    <group
      key={motion.id}
      name={`${node.id}__motion__${motion.id}`}
      position={motionRestOffset(motion, motions)}
      userData={{
        proceduralMotion: {
          nodeId: node.id,
          partId: motion.partId,
          groupId: motion.id,
          kind: motion.kind,
        },
      }}
    >
      {meshes.split
        .filter((entry) => entry.motionGroup === motion.id)
        .map(({ mesh }) => (
          <primitive key={mesh.uuid} object={mesh} dispose={null} />
        ))}
      {motions.filter((child) => child.parent === motion.id).map(motionGroup)}
    </group>
  )
  const split = (
    <>
      {meshes.split
        .filter((entry) => !entry.motionGroup)
        .map(({ mesh }) => (
          <primitive key={mesh.uuid} object={mesh} dispose={null} />
        ))}
      {motions.filter((motion) => !motion.parent).map(motionGroup)}
    </>
  )
  return (
    <group
      ref={ref}
      userData={{ pascalId: node.id }}
      position={position}
      rotation={rotation}
      visible={effective.visible}
      {...handlers}
    >
      <group ref={holder}>
        {meshes.rest.length ? (
          <>
            <group ref={restRef} userData={{ pascalProceduralRest: true }}>
              {meshes.rest.map(({ mesh }) => (
                <primitive key={mesh.uuid} object={mesh} dispose={null} />
              ))}
            </group>
            <group ref={splitRef} userData={{ pascalProceduralSplit: true }} visible={false}>
              {split}
            </group>
          </>
        ) : (
          split
        )}
      </group>
      {effective.children.map((id) => {
        const surface = built?.evaluation.surfaces.find((s) => s.id === effective.attachments[id])
        return (
          <group
            key={id}
            position={surface?.position ?? [0, 0, 0]}
            rotation={surface?.rotation ?? [0, 0, 0]}
          >
            <NodeRenderer nodeId={id as AnyNodeId} />
          </group>
        )
      })}
    </group>
  )
}
