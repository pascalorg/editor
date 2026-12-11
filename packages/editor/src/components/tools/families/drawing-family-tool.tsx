'use client'

import {
  type AnyNode,
  emitter,
  type GridEvent,
  generateId,
  groundHeightAt,
  type NodeEvent,
  nodeRegistry,
  relativeSurfaceFrame,
  resolveCeilingHeight,
  resolveSiteGround,
  spatialGridManager,
  terrainSupportLift,
  useScene,
  worldPoses,
} from '@pascal-app/core'
import { isTypingTarget, useViewer } from '@pascal-app/viewer'
import { Line } from '@react-three/drei'
import { context as threeContext } from '@react-three/fiber'
import { type ComponentType, lazy, Suspense, useContext, useEffect, useMemo } from 'react'
import { Matrix4 } from 'three'
import { create } from 'zustand'
import { markToolCancelConsumed } from '../../../hooks/use-keyboard'
import { EDITOR_LAYER } from '../../../lib/constants'
import {
  createDrawingFamilyController,
  type DrawingInput,
  type DrawingPreview,
} from '../../../lib/drawing-family'
import { drawingSnapTargets } from '../../../lib/drawing-snap'
import {
  installFamilySiteGroundInput,
  siteGroundParent,
} from '../../../lib/family-site-ground-input'
import { parseMeasurement } from '../../../lib/measurement-parser'
import { clearGroundGridCursor } from '../../../lib/site-ground-grid'
import { placesOnSiteGround } from '../../../lib/site-ground-tools'
import { publishSiteGroundGrid, type SiteGround } from '../../../lib/site-pointer-ground'
import useEditor, {
  isAngleSnapActive,
  isGridSnapActive,
  isMagneticSnapActive,
} from '../../../store/use-editor'
import useInteractionScope from '../../../store/use-interaction-scope'
import usePlacementPreview, {
  type PlacementPreviewDimension,
} from '../../../store/use-placement-preview'
import {
  isPlacementTypingKey,
  isPlacementTypingStartKey,
  PLACEMENT_TYPING_LENGTH_ANGLE,
  placementTypingLengthOptions,
  usePlacementTyping,
} from '../../../store/use-placement-typing'
import { visibleScene } from '../../../store/view-layout'
import { PlacementDimensionGuides } from '../shared/placement-dimension-guides'
import { GeometryPreview } from './family-geometry-preview'

export const useDrawingFamilyPreview = create<{ preview: DrawingPreview | null }>(() => ({
  preview: null,
}))
const identity = {
  position: [0, 0, 0] as [number, number, number],
  axes: [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ] as [[number, number, number], [number, number, number], [number, number, number]],
}

/** Both adapters mount this controller; only the visible input owner subscribes. */
export function DrawingFamilyTool({ headless = false }: { headless?: boolean }) {
  const threeStore = useContext(threeContext)
  const tool = useEditor((s) => s.tool)
  const levelId = useViewer((s) => s.selection.levelId)
  const buildingId = useViewer((s) => s.selection.buildingId)
  const scene = useEditor(visibleScene)
  const holeId = useInteractionScope((s) =>
    s.scope.kind === 'reshaping' && s.scope.reshape === 'hole' && s.scope.holeIndex === -1
      ? s.scope.nodeId
      : null,
  )
  const node = holeId ? useScene.document.get(holeId) : undefined
  const definition = nodeRegistry.get(node?.type ?? tool ?? '')
  const Preview = useMemo(
    () =>
      definition?.preview
        ? (lazy(definition.preview) as ComponentType<{ node: AnyNode; invalid?: boolean }>)
        : GeometryPreview,
    [definition],
  )
  const preview = useDrawingFamilyPreview((s) => s.preview)
  useEffect(() => {
    const family = definition?.placement
    if (
      !definition ||
      !family ||
      (family.family !== 'draw-area' && family.family !== 'draw-along-path')
    )
      return
    if (headless !== (scene === '2d')) return
    if (holeId && (family.family !== 'draw-area' || !family.options.holes || !node)) return
    const parentKind = definition.floorplanScope ?? 'level'
    let parentId: string | null =
      node?.parentId ??
      levelId ??
      buildingId ??
      useScene
        .getState()
        .rootNodeIds.find((id) => useScene.document.get(id)?.type === parentKind) ??
      null
    while (parentId && useScene.document.get(parentId)?.type !== parentKind)
      parentId = useScene.document.get(parentId)?.parentId ?? null
    if (!parentId) return
    const drawingParentId = parentId
    const siteGround = placesOnSiteGround(definition.kind)
    const siteId = siteGround ? siteGroundParent(drawingParentId) : null
    let eventGround: SiteGround | null = null
    const canvas = threeStore?.getState().gl.domElement
    const fromGroundCanvas = (event: GridEvent | NodeEvent) =>
      siteGround &&
      !!siteId &&
      !headless &&
      !!canvas &&
      (event.nativeEvent?.nativeEvent ?? event.nativeEvent)?.target === canvas
    let space = false
    let rightPress: { x: number; y: number; time: number } | null = null
    let last: DrawingInput | null = null
    let targets = drawingSnapTargets(drawingParentId, holeId ?? undefined)
    const finishTool = () => {
      if (holeId) useInteractionScope.getState().end()
      else {
        useEditor.getState().setTool(null)
        useEditor.getState().setMode('select')
      }
    }
    const seed = () =>
      node ??
      (definition.schema.parse({
        ...definition.defaults(),
        ...useEditor.getState().toolDefaults[tool!],
        id: generateId(definition.kind),
        type: definition.kind,
        parentId: drawingParentId,
      }) as AnyNode)
    const show = (next: DrawingPreview | null) => {
      useDrawingFamilyPreview.setState({ preview: next })
      if (siteGround) {
        if (next?.cursor) {
          const pose =
            worldPoses(useScene.getState().nodes, { explicitParents: true }).pose(
              drawingParentId,
            ) ?? identity
          const [x, y, z] = next.cursor
          const point = pose.position.map(
            (v, i) => v + x * pose.axes[0][i]! + y * pose.axes[1][i]! + z * pose.axes[2][i]!,
          )
          publishSiteGroundGrid(
            [point[0]!, point[2]!],
            eventGround ?? resolveSiteGround(drawingParentId, useScene.getState().nodes),
          )
        } else clearGroundGridCursor()
      }
      let reasonAt: [number, number, number] | null = null
      if (next && !next.valid && next.cursor && levelId) {
        const poses = worldPoses(useScene.getState().nodes, { explicitParents: true })
        const from = relativeSurfaceFrame(
          poses.pose(drawingParentId) ?? identity,
          poses.pose(levelId) ?? identity,
        )
        const [x, y, z] = next.cursor
        reasonAt = from.position.map(
          (v, i) => v + x * from.axes[0][i]! + y * from.axes[1][i]! + z * from.axes[2][i]!,
        ) as [number, number, number]
      }
      usePlacementPreview.getState().setValidity(next?.valid ?? true, next?.reason, reasonAt)
      useEditor.getState().setDraftVertexCount(next?.points.length ?? 0)
      const drawn = next?.nodes.at(-1)
      if (drawn) {
        const end = next?.cursor
        const last = next?.points.at(-1)
        const start =
          last && end && Math.hypot(last[0] - end[0], last[2] - end[2]) < 0.001
            ? next?.points.at(-2)
            : last
        const length = start && end ? Math.hypot(...end.map((v, i) => v - start[i]!)) : 0
        const dimensions: PlacementPreviewDimension[] =
          start && end && length > 0.05
            ? [
                {
                  id: 'drawing-length',
                  start: [start[0], start[1] + 0.22, start[2]],
                  end: [end[0], end[1] + 0.22, end[2]],
                  offsetNormal: [-(end[2] - start[2]) / length, (end[0] - start[0]) / length],
                  offsetDistance: 0.25,
                  value: length,
                },
              ]
            : []
        usePlacementPreview.getState().set(drawn, null, dimensions)
      } else usePlacementPreview.getState().clear()
      usePlacementTyping.getState().setProjectedPosition(next?.cursor ?? null)
    }
    const make = () => {
      targets = drawingSnapTargets(drawingParentId, holeId ?? undefined)
      return createDrawingFamilyController({
        node: seed(),
        definition: family,
        hole: !!holeId,
        onPreview: show,
      })
    }
    let controller = make()
    const completed = (ids: string[]) => {
      if (!ids.length) return
      usePlacementTyping.getState().clear()
      if (holeId || useEditor.getState().continuationByContext.point !== 'repeat') {
        finishTool()
        useViewer.getState().setSelection({ selectedIds: ids })
      } else controller = make()
    }
    const navigating = (native?: { ctrlKey?: boolean; metaKey?: boolean; buttons?: number }) =>
      space ||
      native?.ctrlKey ||
      native?.metaKey ||
      !!((native?.buttons ?? 0) & 6) ||
      useViewer.getState().cameraDragging
    const inputFor = (event: GridEvent): DrawingInput | null => {
      const native = event.nativeEvent?.nativeEvent ?? event.nativeEvent
      if (navigating(native)) return null
      const poses = worldPoses(useScene.getState().nodes, { explicitParents: true })
      const local = relativeSurfaceFrame(
        { ...identity, position: event.position },
        poses.pose(drawingParentId) ?? identity,
      ).position
      let support: number | null = null
      if (family.family === 'draw-area') {
        if (holeId)
          support =
            family.options.elevation === 'ceiling'
              ? resolveCeilingHeight(node as never, useScene.getState().nodes)
              : Number((node as Record<string, unknown>).elevation ?? 0)
        else if (useEditor.getState().toolDefaults[tool!]?.recessed) support = 0
        else if (family.options.elevation === 'ground' && parentKind === 'site') {
          support =
            groundHeightAt(
              useScene.document.get(drawingParentId),
              event.position[0],
              event.position[2],
            ) - (poses.pose(drawingParentId)?.position[1] ?? 0)
        } else if (family.options.elevation === 'ground') {
          const surface = spatialGridManager.getPointedSupportSurface(
            levelId ?? drawingParentId,
            [local[0], 1_000_000, local[2]],
            [0, -1, 0],
          )
          support = surface.slabId
            ? surface.elevation
            : terrainSupportLift(
                useScene.getState().nodes,
                levelId ?? drawingParentId,
                local[0],
                local[2],
              )
        } else if (family.options.elevation === 'ceiling') {
          support = resolveCeilingHeight(seed() as never, useScene.getState().nodes)
        } else support = 0
      }
      if (targets.nodes !== useScene.getState().nodes)
        targets = drawingSnapTargets(drawingParentId, holeId ?? undefined)
      const typing = usePlacementTyping.getState()
      const viewer = useViewer.getState()
      const length = typing.isActive
        ? parseMeasurement(
            typing.fields[0],
            { kind: 'length', unitId: 'm' },
            placementTypingLengthOptions(viewer.unit, viewer.metricNotation),
          )
        : null
      return {
        targets,
        screenY: native?.clientY,
        magnetic: isMagneticSnapActive(),
        point: local,
        supportElevation: support,
        gridStep: isGridSnapActive() ? useEditor.getState().gridSnapStep : 0,
        angleSnap: isAngleSnapActive(),
        alt: native?.altKey,
        length,
      }
    }
    const move = (event: GridEvent) => {
      const input = inputFor(event)
      if (input) {
        last = input
        controller.move(input)
      }
    }
    const click = (event: GridEvent) => {
      const input = inputFor(event)
      if (!input) return
      last = input
      const native = event.nativeEvent?.nativeEvent ?? event.nativeEvent
      completed(controller.click(input, (native?.detail ?? 0) >= 2))
      usePlacementTyping.getState().clear()
    }
    const doubleClick = (event: GridEvent) => {
      if (navigating(event.nativeEvent?.nativeEvent ?? event.nativeEvent)) return
      completed(controller.finish())
    }
    const hit = (event: NodeEvent, commit: boolean) => {
      if (fromGroundCanvas(event)) return
      if (navigating(event.nativeEvent?.nativeEvent ?? event.nativeEvent)) return
      const grid = { ...event, localPosition: event.position } as GridEvent
      if (commit) {
        click(grid)
        event.stopPropagation()
      } else move(grid)
    }
    const hitMove = (event: NodeEvent) => hit(event, false)
    const hitClick = (event: NodeEvent) => hit(event, true)
    const refreshLength = () => {
      if (!last) return
      const typing = usePlacementTyping.getState()
      const viewer = useViewer.getState()
      last = {
        ...last,
        length: typing.isActive
          ? parseMeasurement(
              typing.fields[0],
              { kind: 'length', unitId: 'm' },
              placementTypingLengthOptions(viewer.unit, viewer.metricNotation),
            )
          : null,
      }
      controller.move(last)
    }
    const cancel = () => {
      markToolCancelConsumed()
      usePlacementTyping.getState().clear()
      if (!controller.cancel()) finishTool()
    }
    const key = (event: KeyboardEvent) => {
      if (isTypingTarget(event.target) || event.metaKey || event.ctrlKey) return
      if (event.code === 'Space') {
        space = true
        return
      }
      if (event.key === 'Escape') return // The mounted global keyboard owns cancellation.
      const typing = usePlacementTyping.getState()
      if (event.key === 'Tab') {
        event.preventDefault()
        event.stopImmediatePropagation()
        controller.cycleRay()
        return
      }
      if (event.key === 'Enter') {
        event.preventDefault()
        event.stopImmediatePropagation()
        if (typing.isActive) {
          if (last && last.length != null && last.length > 0) {
            completed(controller.click(last))
            usePlacementTyping.getState().clear()
            last = { ...last, length: null }
          }
        } else completed(controller.finish())
        return
      }
      if (event.key === 'Backspace') {
        event.preventDefault()
        event.stopImmediatePropagation()
        if (typing.isActive) {
          typing.backspace()
          refreshLength()
        } else controller.backspace()
        return
      }
      if (
        event.key.toLowerCase() === 'v' &&
        !typing.isActive &&
        family.family === 'draw-along-path' &&
        family.options.vertical
      ) {
        event.preventDefault()
        event.stopImmediatePropagation()
        controller.toggleVertical()
        return
      }
      if (
        controller.preview()?.points.length &&
        (typing.isActive ? isPlacementTypingKey(event.key) : isPlacementTypingStartKey(event.key))
      ) {
        event.preventDefault()
        event.stopImmediatePropagation()
        if (!typing.isActive) typing.begin({ labels: [PLACEMENT_TYPING_LENGTH_ANGLE[0]!] })
        usePlacementTyping.getState().append(event.key)
        refreshLength()
      }
    }
    const keyUp = (event: KeyboardEvent) => {
      if (event.code === 'Space') space = false
    }
    const press = (event: PointerEvent) => {
      if (event.button === 2)
        rightPress = { x: event.clientX, y: event.clientY, time: performance.now() }
    }
    const release = (event: PointerEvent) => {
      if (
        event.button === 2 &&
        rightPress &&
        performance.now() - rightPress.time < 250 &&
        Math.hypot(event.clientX - rightPress.x, event.clientY - rightPress.y) < 5
      ) {
        controller.cancel()
        finishTool()
      }
      rightPress = null
    }
    const gridMove = (event: GridEvent) => {
      if (!fromGroundCanvas(event)) move(event)
    }
    const gridClick = (event: GridEvent) => {
      if (!fromGroundCanvas(event)) click(event)
    }
    const gridDoubleClick = (event: GridEvent) => {
      if (!fromGroundCanvas(event)) doubleClick(event)
    }
    const groundInput = (
      handler: (event: GridEvent) => void,
      event: GridEvent,
      ground: SiteGround,
    ) => {
      eventGround = ground
      try {
        handler(event)
      } finally {
        eventGround = null
      }
    }
    const stopGroundInput =
      siteGround && siteId && !headless && threeStore
        ? installFamilySiteGroundInput({
            store: threeStore,
            siteId,
            onMove: (event, ground) => groundInput(move, event, ground),
            onClick: (event, ground) => groundInput(click, event, ground),
            onDoubleClick: () => completed(controller.finish()),
            onLeave: () => {
              last = null
              controller.leave()
            },
          })
        : () => {}
    // Capture prevents Backspace deleting the selected node before the family consumes it.
    window.addEventListener('keydown', key, true)
    window.addEventListener('keyup', keyUp)
    window.addEventListener('pointerdown', press)
    window.addEventListener('pointerup', release)
    window.addEventListener('pointercancel', cancel)
    emitter.on('grid:move', gridMove)
    emitter.on('grid:click', gridClick)
    emitter.on('grid:double-click', gridDoubleClick)
    emitter.on('node:move', hitMove)
    emitter.on('node:click', hitClick)
    emitter.on('tool:cancel', cancel)
    return () => {
      stopGroundInput()
      controller.cancel()
      show(null)
      if (tool) useEditor.getState().setToolDefaults(tool, null)
      usePlacementTyping.getState().clear()
      window.removeEventListener('keydown', key, true)
      window.removeEventListener('keyup', keyUp)
      window.removeEventListener('pointerdown', press)
      window.removeEventListener('pointerup', release)
      window.removeEventListener('pointercancel', cancel)
      emitter.off('grid:move', gridMove)
      emitter.off('grid:click', gridClick)
      emitter.off('grid:double-click', gridDoubleClick)
      emitter.off('node:move', hitMove)
      emitter.off('node:click', hitClick)
      emitter.off('tool:cancel', cancel)
    }
  }, [definition, levelId, tool, holeId, node, headless, scene, buildingId, threeStore])
  if (headless || !preview || scene === '2d') return null
  const vertices = [...preview.points, ...(preview.cursor ? [preview.cursor] : [])]
  if (vertices.length < 2) return null
  const closed = definition?.placement?.family === 'draw-area'
  const poses = worldPoses(useScene.getState().nodes, { explicitParents: true })
  const frame = relativeSurfaceFrame(
    poses.pose(preview.nodes[0]?.parentId ?? levelId!) ?? identity,
    buildingId ? (poses.pose(buildingId) ?? identity) : identity,
  )
  const matrix = new Matrix4().fromArray([
    ...frame.axes[0],
    0,
    ...frame.axes[1],
    0,
    ...frame.axes[2],
    0,
    ...frame.position,
    1,
  ])
  return (
    <group matrix={matrix} matrixAutoUpdate={false}>
      <Suspense fallback={null}>
        {preview.nodes
          .filter((n) => !('polygon' in n && Array.isArray(n.polygon) && n.polygon.length < 3))
          .map((n) => (
            <Preview key={n.id} node={n} invalid={!preview.valid} />
          ))}
      </Suspense>
      <Line
        layers={EDITOR_LAYER}
        points={closed ? [...vertices, vertices[0]!] : vertices}
        color={preview.valid ? '#818cf8' : '#ef4444'}
        lineWidth={2}
        raycast={() => {}}
      />
    </group>
  )
}

export function DrawingFamilyPlanPreview() {
  const levelId = useViewer((s) => s.selection.levelId)
  const preview = useDrawingFamilyPreview((s) => s.preview)
  if (!preview) return null
  const poses = worldPoses(useScene.getState().nodes, { explicitParents: true })
  const frame = relativeSurfaceFrame(
    poses.pose(preview.nodes[0]?.parentId ?? levelId!) ?? identity,
    poses.pose(levelId!) ?? identity,
  )
  const points = [...preview.points, ...(preview.cursor ? [preview.cursor] : [])].map((p) =>
    frame.position.map(
      (v, i) => v + p[0] * frame.axes[0][i]! + p[1] * frame.axes[1][i]! + p[2] * frame.axes[2][i]!,
    ),
  )
  const Shape = preview.nodes.some((n) => 'polygon' in n) ? 'polygon' : 'polyline'
  return (
    <Shape
      points={points.map((p) => `${p[0]},${p[2]}`).join(' ')}
      fill="none"
      stroke={preview.valid ? '#818cf8' : '#ef4444'}
      strokeWidth={2}
      vectorEffect="non-scaling-stroke"
      pointerEvents="none"
    />
  )
}

export function DrawingFamilyDimensions() {
  const preview = useDrawingFamilyPreview((s) => s.preview)
  const levelId = useViewer((s) => s.selection.levelId)
  const buildingId = useViewer((s) => s.selection.buildingId)
  const poses = worldPoses(useScene.getState().nodes, { explicitParents: true })
  const frame = relativeSurfaceFrame(
    poses.pose(preview?.nodes[0]?.parentId ?? levelId!) ?? identity,
    buildingId ? (poses.pose(buildingId) ?? identity) : identity,
  )
  const matrix = new Matrix4().fromArray([
    ...frame.axes[0],
    0,
    ...frame.axes[1],
    0,
    ...frame.axes[2],
    0,
    ...frame.position,
    1,
  ])
  return (
    <group matrix={matrix} matrixAutoUpdate={false}>
      <PlacementDimensionGuides />
    </group>
  )
}
