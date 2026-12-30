'use client'
import {
  type AnyNode,
  type AnyNodeId,
  type CabinetNode,
  editRecord,
  emitter,
  type GridEvent,
  getWallLocalFaceZ,
  isApplyingRemoteSceneChange,
  isCurvedWall,
  isNativeWall,
  isToolKey,
  keyTurn,
  type LevelNode,
  type NodeEvent,
  type PlacedDefinition,
  placementEditChanges,
  placementEditPreview,
  queryWalls,
  randomId,
  recordBase,
  TUNING,
  useLocale,
  useScene,
} from '@pascal-app/core'
import { withIdAllocator } from '@pascal-app/core/runtime'
import {
  clearPlacementSurface,
  commitOrSay,
  getFloorStackPreviewPosition,
  getSideFromNormal,
  isGridSnapActive,
  isMagneticSnapActive,
  isPlacementTypingKey,
  isTypingTarget,
  isValidWallSideFace,
  markToolCancelConsumed,
  movementSfxStepKey,
  onePress,
  PLACEMENT_TYPING_DISTANCE_OFFSET,
  PLACEMENT_TYPING_LENGTH_ANGLE,
  PlacementBox,
  PlacementDimensionGuides,
  type PlacementInput,
  PlacementTypingEntry,
  type PlacementTypingField,
  parseMeasurement,
  placementTypingLengthOptions,
  placeNode,
  publishPlacementSurface,
  type RunningGesture,
  routePlacementTypingKey,
  runGesture,
  same,
  storeyPointer,
  swallowNextClick,
  triggerSFX,
  typedPlacementValues,
  useAlignmentGuides,
  useEditor,
  useFacingPose,
  usePlacementPreview,
  usePlacementTyping,
  watchPressEvents,
} from '@pascal-app/editor'
import {
  disposeObject3DResources,
  prepareTranslucentPreview,
  usePreviewObject3D,
  useViewer,
} from '@pascal-app/viewer'
import { Html } from '@react-three/drei'
import { useFrame } from '@react-three/fiber'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Group, Ray, Vector3 } from 'three'
import { useShallow } from 'zustand/react/shallow'
import { LevelOffsetGroup } from '../shared/level-offset-group'
import { isCabinetContinuousFollowUpClick, isForcePlacementEvent } from './continuous-placement'
import { isCabinetRun } from './definition.render'
import { cabinetPreviewParts, outlineInPreview } from './floorplan'
import { buildCabinetGeometry } from './geometry'
import {
  type CabinetItem,
  type CabinetLanding,
  cabinetPlacementRefusal,
  createCabinetPlacement,
} from './placement'
import {
  buildCabinetPlacementSizeDimensions,
  cabinetSpanCenter,
  findPlacementWallHit,
  getCabinetPlacementCoordinates,
  resolveCabinetDimension,
  resolveCabinetPlacementDimensions,
  resolveCabinetTypedPlacementPosition,
} from './placement-dimensions'
import useCabinetPlacementStatus from './placement-status'
import useCabinetPlacementType from './placement-type'
import { runLocalToPlan } from './run-layout'
import { type CabinetProposal, cabinetStart, planCabinetLeg, type Start } from './run-plan'
import { isHoodCompartmentType } from './stack'

type Hit = GridEvent | NodeEvent
type Point = [number, number, number]
const preview = usePlacementPreview.getState
const typing = usePlacementTyping.getState
const joinLabel = ({ join }: CabinetLanding) =>
  join?.end
    ? `Join ${join.run.name || 'Kitchen run'} · ${join.end.side} side · Depth matched`
    : null
function WallSnapGuide({
  blocked,
  guide,
}: {
  blocked: boolean
  guide: NonNullable<CabinetLanding['guide']>
}) {
  const dx = guide.end[0] - guide.start[0]
  const dz = guide.end[2] - guide.start[2]
  const length = Math.hypot(dx, dz)
  if (length <= 1e-4) return null
  return (
    <group
      position={[
        (guide.start[0] + guide.end[0]) / 2,
        guide.start[1],
        (guide.start[2] + guide.end[2]) / 2,
      ]}
      rotation={[0, Math.atan2(-dz, dx), 0]}
    >
      <mesh>
        <boxGeometry args={[length, 0.018, 0.018]} />
        <meshBasicMaterial
          color={blocked ? '#ef4444' : '#f59e0b'}
          opacity={blocked ? 0.85 : 0.7}
          transparent
        />
      </mesh>
    </group>
  )
}

// A mesh can report the same press as the grid. The wall face owns its local station,
// while a top face still contributes its horizontal point.
function sample(event: Hit, levelId: AnyNodeId, island: boolean) {
  const nodes = useScene.getState().nodes
  const alt = isForcePlacementEvent(event)
  const pointer = storeyPointer(event, levelId, nodes, island)
  const [x, , z] =
    'at' in pointer ? pointer.at : (storeyPointer(event, levelId, nodes, true) as { at: Point }).at
  const raw: Point = [x, 0, z]
  const wall =
    'node' in event && isNativeWall(event.node) && event.node.parentId === levelId
      ? event.node
      : null
  const ray =
    'at' in pointer
      ? new Ray(new Vector3(x, 1000, z), new Vector3(0, -1, 0))
      : new Ray(new Vector3(...pointer.origin), new Vector3(...pointer.direction))
  const sight = alt ? null : { ray, reach: wall ? event.nativeEvent.distance : Infinity }
  const input: PlacementInput = { parentId: levelId, gridStep: 0, alt, view: '3d', point: raw }
  if (
    wall &&
    !alt &&
    !island &&
    (isGridSnapActive() || isMagneticSnapActive()) &&
    !isCurvedWall(wall) &&
    'normal' in event &&
    event.normal &&
    isValidWallSideFace(event.normal)
  ) {
    const face = getSideFromNormal(event.normal) === 'front' ? 'a' : 'b'
    input.host = wall
    input.feature = face
    input.point = [event.localPosition[0], event.localPosition[1], getWallLocalFaceZ(wall, face)]
  }
  return { raw, input, sight }
}

export function cabinetClicks(click: (event: Hit) => void, doubleClick: (event: Hit) => void) {
  return {
    'grid:click': click,
    'node:click': click,
    'grid:double-click': doubleClick,
    'node:double-click': doubleClick,
  }
}

function pictureKey(p: CabinetProposal) {
  const { position, yaw, valid, wallId, stretch, edit, join, run } = p
  return [position, yaw, valid, wallId, stretch, join?.run.id, run?.position, run?.rotation, edit]
}

function CabinetPlacementTool() {
  const activeLevelId = useViewer((s) => s.selection.levelId)
  const unit = useViewer((s) => s.unit)
  const metricNotation = useViewer((s) => s.metricNotation)
  const locale = useLocale()
  const activeDimensionId = usePlacementPreview((s) => s.activeDimensionId)
  const dimensionInput = usePlacementPreview((s) => s.dimensionInput)
  const defaults = useEditor((s) => s.toolDefaults.cabinet)
  const [shown, setShown] = useState<{
    placement: CabinetProposal
    placing: ReturnType<typeof createCabinetPlacement>
    drafts: ReturnType<typeof cabinetPreviewParts>
  } | null>(null)
  const painted = useRef<CabinetProposal | null>(null)
  useLayoutEffect(() => {
    if (shown) painted.current = shown.placement
  }, [shown])
  const guide = useRef<Group>(null)
  useFrame(() => {
    if (!guide.current || !shown) return
    const { placement, placing } = shown
    const point = guide.current.getWorldPosition(new Vector3())
    useFacingPose.getState().set({
      position: point.toArray(),
      rotationY: placement.yaw,
      depth: placing.footprint.body[2],
    })
    const normal = new Vector3(0, 1, 0)
    if (placement.snappedToWall) {
      guide.current.getWorldDirection(normal)
      point.addScaledVector(normal, -placing.module.depth / 2)
    }
    publishPlacementSurface(point, normal)
  })

  useEffect(() => {
    if (!activeLevelId) return
    const levelId = activeLevelId
    const item: CabinetItem = {
      defaults,
      island: useCabinetPlacementType.getState().type === 'island',
    }
    const continuous = () => useEditor.getState().getContinuation('cabinet') === 'continuous'
    let turn = 0
    let start: Start | null = null
    let sampleAt: ReturnType<typeof sample> | null = null
    let current: CabinetProposal | null = null
    let picture: ReturnType<typeof placementEditPreview> | undefined
    let seen = useScene.getState().nodes
    let pending: Hit | null = null
    let wallEvent: Event | undefined
    let typedHit: ReturnType<typeof findPlacementWallHit> = null
    let gesture: RunningGesture<boolean> | undefined
    let previousSnap: string | null = null
    let ids: string[] = []
    const makePlacement = () =>
      createCabinetPlacement(item, {
        levelId,
        joins: () => !continuous(),
        pointed: () => sampleAt?.sight ?? null,
      })
    let placing = makePlacement()
    const press = onePress()
    const hide = (blank: CabinetProposal | null = null) => {
      painted.current = blank
      setShown(null)
      preview().clear()
      useAlignmentGuides.getState().clear()
      clearPlacementSurface()
      useFacingPose.getState().clear()
      useCabinetPlacementStatus.getState().setBlocked(false)
    }
    const forget = () => {
      start = current = sampleAt = pending = typedHit = null
      picture = undefined
      placing.pin(null)
      ids = []
      previousSnap = null
      if (typing().isActive) typing().clear()
      hide()
    }
    const clear = () => {
      gesture?.end()
      forget()
    }
    const propose = (): CabinetProposal => {
      const { input, raw } = sampleAt!
      const { module, footprint } = placing
      const nodes = useScene.getState().nodes
      seen = nodes
      const values = typedPlacementValues()
      if (start && 'seat' in start && start.wallId && !nodes[start.wallId]) {
        const { position, yaw } = current?.stretch ? current : start
        start = { position, yaw, snappedToWall: false }
      }
      if (start)
        return planCabinetLeg(
          start,
          raw,
          item,
          module,
          levelId,
          nodes,
          footprint.body,
          !!input.alt,
          values[0],
        )
      if (typedHit && current) {
        const [distance, offset] = values.map((v, i) =>
          v === null ? typing().fieldDefaults[i] : v,
        )
        const hit = findPlacementWallHit({
          levelId,
          nodes,
          position: current.position,
          wallId: typedHit.wall.id,
          maxDistance: Infinity,
        })
        const pose =
          distance != null &&
          offset != null &&
          hit &&
          resolveCabinetTypedPlacementPosition({
            depth: module.depth,
            width: module.width,
            distance,
            offset,
            hit: { ...hit, side: typedHit.side },
            levelId,
            nodes,
            position: current.position,
          })
        if (!pose) return { ...current, valid: false, refusal: 'floor', edit: undefined }
        placing.pin({
          ...pose,
          snappedToWall: true,
          wallId: typedHit.wall.id,
          guide: current.guide,
          snapReason: current.snapReason,
        })
      }
      const host = input.host && nodes[input.host.id]
      const placed = placeNode(
        placing.node,
        placing.definition as PlacedDefinition,
        {
          ...input,
          host,
          alt: placing.pinned() ? false : input.alt,
          turn,
          gridStep: isGridSnapActive() ? useEditor.getState().gridSnapStep : 0,
          alignment: { candidates: [], magnetic: isMagneticSnapActive() },
        },
        nodes,
      )
      const landing = placing.landing()
      if (!landing)
        return {
          position: raw,
          yaw: 0,
          snappedToWall: false,
          valid: false,
          reason: placed.reason,
          scene: nodes,
        }
      const edit = placing.definition.plan!(placed.node as CabinetNode, nodes)
      const scene = editRecord(nodes)
      for (const { id, data } of edit.changes ?? [])
        scene[id] = { ...nodes[id], ...data } as AnyNode
      for (const { node } of edit.creates ?? []) scene[node.id] = node
      scene[edit.node.id] = edit.node
      for (const id of edit.removals ?? []) delete scene[id]
      const run = landing.join ? (scene[landing.join.run.id] as CabinetNode) : edit.node
      return {
        ...landing,
        run,
        valid: placed.valid && !edit.refused,
        reason: placed.reason ?? edit.refused?.reason,
        scene,
        edit,
      }
    }
    const draw = (next: CabinetProposal, tick = false) => {
      const { module } = placing
      const { valid, stretch, edit, run, join, scene } = next
      picture = edit ? placementEditPreview(edit) : { draftNodes: [], overrides: {} }
      const was = current
      current = next
      if (valid && !edit) {
        hide(next)
        return picture
      }
      const center = cabinetSpanCenter(next, stretch)
      const width = stretch?.length ?? module.width
      const depth = join?.end?.depth ?? module.depth
      const span = { depth, width, position: center, rotation: next.yaw }
      const dims =
        item.island || (start && 'root' in start)
          ? []
          : resolveCabinetPlacementDimensions({
              ...span,
              levelId,
              nodes: seen,
              wallId: next.wallId,
              providedWallHit:
                typedHit && next.wallLocalX != null
                  ? { ...typedHit, localX: next.wallLocalX }
                  : undefined,
            })
      if (!start && !item.island)
        dims.push(...buildCabinetPlacementSizeDimensions({ ...span, height: module.carcassHeight }))
      const reason = valid ? null : (next.reason ?? cabinetPlacementRefusal(next))
      useCabinetPlacementStatus.setState({
        blocked: !valid,
        target: valid ? joinLabel(next) : reason,
      })
      if (!start && !typedHit && !preview().activeDimensionId)
        useAlignmentGuides.getState().set(next.guides ?? [])
      preview().setValidity(valid, reason, valid ? null : center)
      const context = new Map<string, AnyNode>()
      if (run) for (const id of run.children) if (scene[id]) context.set(id, scene[id]!)
      for (const n of picture.draftNodes) if (n.id !== run?.id) context.set(n.id, n)
      for (const { id } of edit?.changes ?? [])
        if (id !== run?.id && scene[id]) context.set(id, scene[id]!)
      preview().set(
        run ?? null,
        null,
        dims.map((d) => ({ ...d, typeable: true })),
        [...context.values()],
      )
      const drafts = cabinetPreviewParts(scene)
      // A stored run cannot see its new children yet. Its ghost supplies the new
      // worktop and trim while its original modules stay visible and can shift.
      for (const { id } of edit?.changes ?? []) {
        const draft = drafts.find(({ node }) => node.id === id)
        if (!draft) {
          delete picture.overrides[id]
          continue
        }
        const { node: part, trimOnly } = draft
        if (!isCabinetRun(part)) {
          picture.overrides[id] = { ...picture.overrides[id], visible: false }
          continue
        }
        // Draft child ids and layout revisions belong to the ghost alone.
        const { children, metadata, ...patch } = picture.overrides[part.id] ?? {}
        picture.overrides[part.id] = {
          ...patch,
          [outlineInPreview]: true,
          withCountertop: false,
          showPlinth: trimOnly && part.showPlinth,
          withWaterfall: false,
          withFinishedEnds: false,
          withFinishedBack: trimOnly && part.withFinishedBack,
          barLedge: undefined,
        }
      }
      setShown({ placement: next, placing, drafts })
      if (typing().isActive) typing().setProjectedPosition(center)
      if (tick && !useScene.getState().readOnly) {
        const snap = movementSfxStepKey({
          coords:
            next.snappedToWall && next.wallLocalX != null
              ? [next.wallLocalX]
              : [next.position[0], next.position[2]],
          gridSnapActive: isGridSnapActive(),
          gridStep: useEditor.getState().gridSnapStep,
        })
        const picked =
          (next.snappedToWall && !was?.snappedToWall) || (next.join?.end && !was?.join?.end)
        if (picked || previousSnap !== snap) triggerSFX(picked ? 'sfx:item-pick' : 'sfx:grid-snap')
        previousSnap = snap
      }
      return picture
    }
    const paint = () => {
      const event = pending
      pending = null
      if (event) {
        placing.pin(null)
        sampleAt = sample(event, levelId, item.island)
      }
      if (!sampleAt) return {}
      const previous = seen
      let index = 0
      const proposal = withIdAllocator((prefix) => {
        if (index === ids.length) ids.push(randomId())
        return `${prefix}_${ids[index++]}`
      }, propose)
      // Several pointer positions land in the very same gap or below the minimum
      // tail width. Keep that picture mounted, including its plan symbols.
      if (
        event &&
        current &&
        picture &&
        previous === seen &&
        (current.join || current.stretch) &&
        same(pictureKey(current), pictureKey(proposal))
      )
        return picture
      return draw(proposal, !!event)
    }
    const begin = () => {
      if (!gesture?.active)
        gesture = runGesture<boolean>(
          {
            begin() {},
            preview: (defer) => (defer ? paint : paint()),
            commit(tx) {
              if (current?.edit) tx.applyNodeChanges(placementEditChanges(current.edit))
            },
            cancel: forget,
          },
          {
            kind: 'cabinet',
            keepSelection: true,
            stale: () =>
              !!start &&
              'root' in start &&
              [start.run, start.end, start.root].some((id) => !useScene.document.get(id)),
            hovering: () => !start || isApplyingRemoteSceneChange('host'),
            refresh() {
              if (pending) return gesture?.preview(true)
              // Keep the last proposal for comparison even after the document withdrew its gap.
              if (current?.join) {
                setShown(null)
                preview().clear()
              }
            },
          },
        )
      return gesture
    }
    const show = () => begin().preview(false)
    const flush = () => {
      if (pending) show()
    }
    const move = (event: Hit) => {
      if (typing().isActive) return
      if ('node' in event) {
        if (event.node.parentId !== levelId) return
        wallEvent = event.nativeEvent.nativeEvent ?? event.nativeEvent
        event.stopPropagation()
      } else if (wallEvent && wallEvent === (event.nativeEvent.nativeEvent ?? event.nativeEvent))
        return
      pending = event
      begin().preview(true)
    }
    const accept = (finish = false, tap = false) => {
      if (useScene.getState().readOnly || typedPlacementValues().includes(undefined)) return
      const changed = seen !== useScene.getState().nodes
      let before = tap && !changed ? null : painted.current
      // Alt can override a refusal at the same position in an unchanged scene.
      if (before && !changed && pending && isForcePlacementEvent(pending))
        before = { ...before, valid: true }
      if (pending || changed) show()
      if (!current || !sampleAt) return
      const next = current
      if (before && before !== next && !same(pictureKey(before), pictureKey(next))) return
      if (finish && next.valid && !next.edit) return clear()
      if (!next.valid || !next.edit || !gesture?.active) return
      const at = sampleAt
      if (!start && continuous()) {
        const anchor = cabinetStart(next, placing.module, levelId, seen)
        if (typing().isActive) at.raw = next.position
        typedHit = null
        typing().clear()
        start = anchor
        useAlignmentGuides.getState().clear()
        show()
        triggerSFX('sfx:item-pick')
        return
      }
      if (!commitOrSay(() => gesture!.commit())) {
        show()
        return
      }
      triggerSFX('sfx:item-place')
      const single = !start
      painted.current = start = typedHit = null
      typing().clear()
      ids = []
      if (single) {
        const id = next.edit.selection?.[0] ?? next.edit.node.id
        clear()
        useViewer.getState().setSelection({ selectedIds: [id as AnyNodeId] })
        useEditor.getState().setMode('select')
      } else if (finish || !next.next) clear()
      else {
        start = next.next
        show()
      }
    }
    let touch = false
    const click = (event: Hit) => {
      const native = event.nativeEvent.nativeEvent ?? event.nativeEvent
      if (!native.type) press.down(native)
      if (press.isAnswered() || native.ctrlKey || native.metaKey || native.button > 0) return
      press.answer()
      if ('node' in event) {
        event.stopPropagation()
        swallowNextClick(native)
      }
      if (useScene.getState().readOnly) return
      if (start && !touch && isCabinetContinuousFollowUpClick(native.detail)) {
        clear()
        return
      }
      if (
        !typing().isActive &&
        (touch ||
          (!current && !pending) ||
          (!pending && !sampleAt?.input.alt && isForcePlacementEvent(event)))
      ) {
        pending = event
      }
      accept(false, touch && !typing().isActive)
    }
    const doubleClick = (event: Hit) => {
      if (!start || touch || press.lost || useScene.getState().readOnly) return
      if (press.isAnswered()) clear()
      else {
        press.answer()
        pending = event
        accept(true)
      }
    }
    const beginTyping = (activeField: PlacementTypingField) => {
      if (!current || preview().activeDimensionId) return false
      if (start) {
        typing().begin({
          labels: PLACEMENT_TYPING_LENGTH_ANGLE.slice(0, 1),
          fieldDefaults: [current.stretch?.length ?? null, null],
        })
        return true
      }
      const { wallId, position, snappedToWall } = current
      if (!snappedToWall || !wallId) return false
      const nodes = useScene.getState().nodes
      const hit = findPlacementWallHit({ levelId, nodes, position, wallId, maxDistance: Infinity })
      if (!hit) return false
      const { width, depth } = placing.module
      const { distance, offset } = getCabinetPlacementCoordinates({
        depth,
        hit,
        levelId,
        nodes,
        position,
        width,
      })
      typedHit = hit
      typing().begin({
        labels: PLACEMENT_TYPING_DISTANCE_OFFSET,
        fieldDefaults: [distance, offset],
        activeField,
      })
      return true
    }
    const applyDimension = () => {
      const { activeDimensionId, dimensionInput } = preview()
      if (!activeDimensionId || !dimensionInput || !current || (start && 'root' in start)) return
      const { unit, metricNotation } = useViewer.getState()
      const value = parseMeasurement(
        dimensionInput,
        { kind: 'length', unitId: 'm' },
        { ...placementTypingLengthOptions(unit, metricNotation), locale },
      )
      if (value === null) return
      const nodes = useScene.getState().nodes
      const resolved = resolveCabinetDimension({
        current,
        levelId,
        nodes,
        dimensionId: activeDimensionId,
        value,
        module: placing.module,
        pin: placing.pinned(),
      })
      if (!resolved) return
      if ('size' in resolved) {
        item.size = resolved.size
        placing = makePlacement()
        placing.pin(resolved.pin ?? null)
      } else if (start && current.stretch && sampleAt) {
        const anchor = { ...current, ...resolved }
        start = cabinetStart(anchor, placing.module, levelId, nodes)
        const { direction, length, modules } = current.stretch
        sampleAt.raw = runLocalToPlan({ position: anchor.position, rotation: anchor.yaw }, [
          direction * (length - modules[0]!.width / 2),
          0,
          0,
        ])
      } else placing.pin({ ...current, ...resolved })
      show()
      preview().clearDimensionEditor()
    }
    const key = (event: KeyboardEvent) => {
      if (isTypingTarget(event.target) || event.metaKey || event.ctrlKey) return
      flush()
      const result = routePlacementTypingKey(event, { begin: beginTyping })
      if (result === 'commit') typing().requestCommit()
      if (result) return
      const editor = preview()
      const { dimensions, activeDimensionId, dimensionInput } = editor
      if (event.key === 'Tab' && dimensions.length) {
        const i = dimensions.findIndex((d) => d.id === activeDimensionId)
        editor.selectDimension(
          dimensions[(i + (event.shiftKey ? -1 : 1) + dimensions.length) % dimensions.length]!.id,
        )
      } else if (activeDimensionId && current) {
        if (event.key === 'Enter') applyDimension()
        else if (event.key === 'Escape') editor.clearDimensionEditor()
        else if (event.key === 'Delete') editor.setDimensionInput('')
        else if (event.key === 'Backspace') editor.setDimensionInput(dimensionInput.slice(0, -1))
        else if (!event.altKey && isPlacementTypingKey(event.key))
          editor.setDimensionInput(dimensionInput + event.key)
        else return
      } else if (start && event.key === 'Enter') accept(true)
      else if (start && event.key === 'Backspace') clear()
      else if (isToolKey(event.key, 'island')) {
        useCabinetPlacementType.getState().cycleType()
        triggerSFX('sfx:item-rotate')
      } else {
        const turned = keyTurn(event.key)
        if (!turned) return
        turn += turned
        if (current && !current.snappedToWall && !start) show()
        triggerSFX('sfx:item-rotate')
      }
      event.preventDefault()
      event.stopPropagation()
    }
    const cancel = () => {
      if (!start && !typing().isActive) return
      markToolCancelConsumed()
      if (typing().isActive) typing().clear()
      else clear()
    }
    const leave = () => {
      if (start || typing().isActive || preview().activeDimensionId) return
      pending = null
      if (current?.join) clear()
    }
    let right: PointerEvent | undefined
    const events = {
      ...cabinetClicks(click, doubleClick),
      'grid:move': move,
      'wall:move': move,
      'grid:leave': leave,
      'tool:cancel': cancel,
    }
    const stops = [
      press.watch(
        (e) => useViewer.getState().cameraDragging || !!(e.buttons & 6),
        (e) => {
          touch = e.pointerType === 'touch'
          right = e.button === 2 ? e : undefined
        },
      ),
      watchPressEvents(['pointerup', 'blur', 'pointercancel', 'lostpointercapture'], (e) => {
        const held = right
        right = undefined
        if (e.type === 'blur') leave()
        if (!held || e.type !== 'pointerup') return
        const up = e as PointerEvent
        if (
          up.button === 2 &&
          up.pointerId === held.pointerId &&
          up.timeStamp - held.timeStamp < TUNING.press.cancelMs &&
          Math.hypot(up.clientX - held.clientX, up.clientY - held.clientY) < TUNING.press.cancelPx
        ) {
          clear()
          useEditor.getState().setTool(null)
          useEditor.getState().setMode('select')
        }
      }),
      useCabinetPlacementType.subscribe(({ type }) => {
        if (item.island === (type === 'island')) return
        item.island = type === 'island'
        placing = makePlacement()
        if (start) return clear()
        typedHit = null
        typing().clear()
        if (sampleAt && current) {
          const { host, feature, ...input } = sampleAt.input
          sampleAt.input = { ...input, point: host ? current.position : input.point }
          show()
        }
      }),
      usePlacementPreview.subscribe(({ activeDimensionId: id }, before) => {
        if (id === before.activeDimensionId || start) return
        const size = id === 'cabinet-width' || id === 'cabinet-depth' || id === 'cabinet-height'
        useAlignmentGuides.getState().set(size ? [] : (current?.guides ?? []))
      }),
      usePlacementTyping.subscribe((state, before) => {
        if (!state.isActive) {
          if (before.isActive && (typedHit || start)) {
            typedHit = null
            placing.pin(null)
            show()
          }
        } else if (state.submitRevision !== before.submitRevision) accept(!!start)
        else if (
          before.isActive &&
          (state.fields !== before.fields || state.activeField !== before.activeField)
        )
          show()
      }),
      useEditor.subscribe((now, before) => {
        if (!now.isFloorplanHovered && before.isFloorplanHovered) leave()
        if (start && !continuous()) {
          start = typedHit = null
          preview().clearDimensionEditor()
          typing().clear()
          placing.pin(null)
          show()
        }
      }),
      useViewer.subscribe((now, before) => {
        if (now.unit !== before.unit || now.metricNotation !== before.metricNotation)
          preview().clearDimensionEditor()
      }),
      useScene.document.subscribe(({ kind }) => {
        if (kind === 'undo' || kind === 'redo') clear()
      }),
    ]
    for (const [name, hear] of Object.entries(events)) {
      emitter.on(name as never, hear as never)
      stops.push(() => emitter.off(name as never, hear as never))
    }
    window.addEventListener('keydown', key, true)
    return () => {
      window.removeEventListener('keydown', key, true)
      for (const stop of stops) stop()
      clear()
    }
  }, [activeLevelId, defaults, locale])

  if (!shown || !activeLevelId) return null
  const { placement, placing, drafts } = shown
  const { module: previewNode, footprint } = placing
  const { stretch, run, scene } = placement
  const labelPosition = cabinetSpanCenter(placement, stretch)
  const root = placement.next ? (scene[placement.next.root] as CabinetNode) : run
  const lift = root
    ? getFloorStackPreviewPosition({
        node: root,
        position: root.position,
        rotation: root.rotation,
        levelId: activeLevelId,
        nodes: scene,
      })[1] - root.position[1]
    : 0
  const visualPosition: Point = [
    placement.position[0],
    placement.position[1] + lift,
    placement.position[2],
  ]
  const placementLabel = !placement.valid
    ? null
    : placement.join?.end
      ? joinLabel(placement)
      : stretch
        ? `1 leg · ${stretch.modules.length} module${stretch.modules.length === 1 ? '' : 's'} · Click to continue · Double-click/Esc to finish`
        : placement.snappedToWall
          ? placement.snapReason === 'cabinet-edge'
            ? 'Edge snap'
            : placement.snapReason === 'corner'
              ? 'Corner snap'
              : 'Wall snap'
          : `Place ${previewNode.name ?? 'cabinet'}`
  const placementBoxDimensions: [number, number, number] = [
    stretch
      ? stretch.length + (previewNode.withCountertop ? previewNode.countertopOverhang * 2 : 0)
      : footprint.dimensions[0],
    footprint.dimensions[1],
    placement.join?.end?.depth ?? footprint.dimensions[2],
  ]
  const placementBoxPlanPosition = runLocalToPlan(
    { position: placement.position, rotation: placement.yaw },
    [stretch?.centerLocalX ?? 0, 0, footprint.offset[1]],
  )
  const placementBoxPosition: [number, number, number] = [
    placementBoxPlanPosition[0],
    visualPosition[1],
    placementBoxPlanPosition[2],
  ]

  return (
    <LevelOffsetGroup>
      {placement.guide && <WallSnapGuide blocked={!placement.valid} guide={placement.guide} />}
      <PlacementBox
        activeDimensionId={stretch ? null : activeDimensionId}
        dimensionInput={dimensionInput}
        dimensions={placementBoxDimensions}
        measurements={{ unit, metricNotation }}
        measurementValues={
          stretch
            ? undefined
            : [
                previewNode.width,
                previewNode.carcassHeight,
                placement.join?.end?.depth ?? previewNode.depth,
              ]
        }
        onDimensionSelect={
          stretch ? undefined : (id) => usePlacementPreview.getState().selectDimension(id)
        }
        position={placementBoxPosition}
        rotationY={placement.yaw}
        valid={placement.valid}
      />
      <PlacementDimensionGuides />

      <group
        ref={guide}
        position={[labelPosition[0], visualPosition[1], labelPosition[2]]}
        rotation={[0, placement.yaw, 0]}
      />
      <group position-y={lift}>
        <Ghosts levelId={activeLevelId} drafts={drafts} scene={scene} />
      </group>
      <PlacementTypingEntry
        position={[
          labelPosition[0],
          visualPosition[1] + previewNode.carcassHeight + 0.45,
          labelPosition[2],
        ]}
      />
      {placementLabel ? (
        <Html
          center
          position={[
            labelPosition[0],
            previewNode.plinthHeight + previewNode.carcassHeight + 0.35,
            labelPosition[2],
          ]}
          style={{ pointerEvents: 'none', userSelect: 'none' }}
          zIndexRange={[100, 0]}
        >
          <div className="flex items-center gap-2 whitespace-nowrap rounded-full border border-border/60 bg-background/90 px-4 py-1.5 text-xs shadow-sm backdrop-blur">
            <span className="font-medium text-foreground">{placementLabel}</span>
          </div>
        </Html>
      ) : null}
    </LevelOffsetGroup>
  )
}

// Remount when the chosen item changes so typed dimensions and drafts cannot leak
// from a base cabinet into a fridge or an overhead cabinet.
export default function CabinetTool() {
  const preset = useEditor((state) => state.toolDefaults.cabinet?.kitchenPreset)
  return <CabinetPlacementTool key={String(preset ?? 'base-door')} />
}

function Ghosts({
  levelId,
  drafts,
  scene,
}: {
  levelId: AnyNodeId
  drafts: ReturnType<typeof cabinetPreviewParts>
  scene: CabinetProposal['scene']
}) {
  // One pool per shape. Copies share geometry and materials, and are disposed together.
  const base = recordBase(scene)
  const materials = useScene((s) => s.materials)
  const look = useViewer(
    useShallow((s) => [s.shading, s.textures, s.colorPreset, s.sceneTheme] as const),
  )
  const ghost = usePreviewObject3D(
    () => Object.assign(new Group(), { base, materials, look }),
    [base, materials, look],
  )
  useLayoutEffect(() => {
    if (!ghost || ghost.base !== base) return
    for (const shape of ghost.children) shape.userData.used = 0
    for (const { node, ctx, key, pose, trimOnly } of drafts) {
      let shape = ghost.children.find((child) => child.name === key)
      if (!shape) {
        shape = new Group()
        shape.name = key
        const mesh = trimOnly ? { ...node, showPlinth: false, withFinishedBack: false } : node
        const resolve = (id: AnyNodeId) => {
          if (id !== levelId) return scene[id]
          // Only a hood needs the storey's walls to find its duct height.
          if (!node.stack?.some(({ type }) => isHoodCompartmentType(type))) return
          return { ...(scene[id] as LevelNode), children: queryWalls(scene, id).map((w) => w.id) }
        }
        const context = {
          ...ctx,
          materials: ghost.materials,
          parent: node.parentId ? (resolve(node.parentId) ?? null) : null,
          resolve: <N,>(id: AnyNodeId) => resolve(id) as N | undefined,
        }
        const standing = base?.[node.id] && isCabinetRun(node)
        const group = standing
          ? buildCabinetGeometry(mesh, context, ...ghost.look)
          : buildCabinetGeometry(mesh, context)
        if (!standing) prepareTranslucentPreview(group, { opacity: 0.55 })
        shape.userData.used = 0
        shape.add(group)
        ghost.add(shape)
      }
      let copy = shape.children[shape.userData.used++]
      if (!copy) {
        copy = shape.children[0]!.clone()
        shape.add(copy)
      }
      if (copy.userData.nodeId !== node.id)
        copy.traverse((child) => {
          child.userData.nodeId = node.id
          child.raycast = () => {}
        })
      copy.visible = true
      copy.position.fromArray(pose.position)
      copy.rotation.y = pose.rotation
    }
    for (const shape of ghost.children) {
      shape.visible = shape.userData.used > 0
      if (shape.visible)
        for (const copy of shape.children.slice(shape.userData.used)) copy.visible = false
    }
    // Reversing a drag reuses both the worktop and the cut-to-width cabinet at each step.
    for (const old of ghost.children.filter((s) => !s.visible).slice(0, -64)) {
      ghost.remove(old)
      disposeObject3DResources(old)
    }
  }, [ghost, base, levelId, drafts, scene])
  return ghost ? <primitive object={ghost} /> : null
}
