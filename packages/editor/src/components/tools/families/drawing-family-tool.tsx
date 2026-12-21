'use client'

import {
  type AnyNode,
  emitter,
  type GridEvent,
  generateId,
  type NodeEvent,
  nodeRegistry,
  relativeSurfaceFrame,
  resolveCeilingHeight,
  spatialGridManager,
  terrainSupportLift,
  useScene,
  worldPoses,
} from '@pascal-app/core'
import { transformPoint } from '@pascal-app/core/procedural-items'
import { isTypingTarget, useViewer } from '@pascal-app/viewer'
import { type ComponentType, lazy, Suspense, useEffect, useMemo } from 'react'
import { Matrix4, Vector3 } from 'three'
import { create } from 'zustand'
import { markToolCancelConsumed } from '../../../hooks/use-keyboard'
import {
  clearPlacementSurface,
  publishPlacementSurface,
} from '../../../lib/active-placement-surface'
import {
  createDrawingFamilyController,
  type DrawingInput,
  type DrawingPreview,
} from '../../../lib/drawing-family'
import { drawingSnapTargets } from '../../../lib/drawing-snap'
import { familyGroundPoint, familySurfacePoint } from '../../../lib/family-surface-point'
import { parseMeasurement } from '../../../lib/measurement-parser'
import { presentedPlacementPoint } from '../../../lib/placement-presentation'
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
import { ToolPreviewLine } from '../shared/tool-preview-line'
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
    const groundScoped = parentKind === 'site'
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
      if (!next?.cursor) clearPlacementSurface()
      else if (groundScoped && next.cursor) {
        const nodes = useScene.getState().nodes
        const parent =
          worldPoses(nodes, { explicitParents: true }).pose(drawingParentId) ?? identity
        const point = transformPoint(parent, familyGroundPoint(nodes[drawingParentId], next.cursor))
        publishPlacementSurface(new Vector3(...point), new Vector3(0, 1, 0), 'surface')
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
    const navigating = (native?: {
      shiftKey?: boolean
      ctrlKey?: boolean
      metaKey?: boolean
      buttons?: number
    }) =>
      space ||
      native?.shiftKey ||
      !!((native?.buttons ?? 0) & 6) ||
      useViewer.getState().cameraDragging
    const inputFor = (event: GridEvent): DrawingInput | null => {
      const native = event.nativeEvent?.nativeEvent ?? event.nativeEvent
      if (navigating(native)) {
        native?.preventDefault?.()
        controller.leave()
        return null
      }
      const nodes = useScene.getState().nodes
      const point = familySurfacePoint(
        event,
        groundScoped ? nodes[drawingParentId] : undefined,
        nodes,
      )
      const poses = worldPoses(nodes, { explicitParents: true })
      const local = relativeSurfaceFrame(
        { ...identity, position: point },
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
        else if (family.options.elevation === 'ground' && groundScoped) {
          support = familyGroundPoint(nodes[drawingParentId], local)[1]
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
      const native = event.nativeEvent?.nativeEvent ?? event.nativeEvent
      if (native?.ctrlKey || native?.metaKey) return
      const input = inputFor(event)
      if (!input) return
      last = input
      completed(controller.click(input, (native?.detail ?? 0) >= 2))
      usePlacementTyping.getState().clear()
    }
    // A mesh under the pointer answers on release, then the canvas reports the click of the same
    // press. Taken twice, that click lands on its own point, which finishes the drawing.
    let handledRelease = false
    const gridClick = (event: GridEvent) => {
      if (handledRelease) handledRelease = false
      else click(event)
    }
    const doubleClick = (event: GridEvent) => {
      const native = event.nativeEvent?.nativeEvent ?? event.nativeEvent
      if (native?.ctrlKey || native?.metaKey || navigating(native)) return
      completed(controller.finish())
    }
    const hit = (event: NodeEvent, commit: boolean) => {
      if (navigating(event.nativeEvent?.nativeEvent ?? event.nativeEvent)) return
      const grid = { ...event, localPosition: event.position } as GridEvent
      if (commit) {
        click(grid)
        handledRelease = true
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
    const blur = () => {
      space = false
      controller.leave()
    }
    const press = (event: PointerEvent) => {
      handledRelease = false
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
    // Capture prevents Backspace deleting the selected node before the family consumes it.
    window.addEventListener('keydown', key, true)
    window.addEventListener('keyup', keyUp)
    window.addEventListener('blur', blur)
    window.addEventListener('pointerdown', press)
    window.addEventListener('pointerup', release)
    window.addEventListener('pointercancel', cancel)
    emitter.on('grid:leave', controller.leave)
    emitter.on('grid:move', move)
    emitter.on('grid:click', gridClick)
    emitter.on('grid:double-click', doubleClick)
    emitter.on('node:move', hitMove)
    emitter.on('node:click', hitClick)
    emitter.on('tool:cancel', cancel)
    return () => {
      controller.cancel()
      show(null)
      if (tool) useEditor.getState().setToolDefaults(tool, null)
      usePlacementTyping.getState().clear()
      window.removeEventListener('keydown', key, true)
      window.removeEventListener('keyup', keyUp)
      window.removeEventListener('blur', blur)
      window.removeEventListener('pointerdown', press)
      window.removeEventListener('pointerup', release)
      window.removeEventListener('pointercancel', cancel)
      emitter.off('grid:leave', controller.leave)
      emitter.off('grid:move', move)
      emitter.off('grid:click', gridClick)
      emitter.off('grid:double-click', doubleClick)
      emitter.off('node:move', hitMove)
      emitter.off('node:click', hitClick)
      emitter.off('tool:cancel', cancel)
    }
  }, [definition, levelId, tool, holeId, node, headless, scene, buildingId])
  if (headless || !preview || scene === '2d') return null
  const vertices = [...preview.points, ...(preview.cursor ? [preview.cursor] : [])]
  if (vertices.length < 2) return null
  const closed = definition?.placement?.family === 'draw-area'
  const poses = worldPoses(useScene.getState().nodes, { explicitParents: true })
  const parentId = preview.nodes[0]?.parentId ?? levelId!
  const parent = poses.pose(parentId) ?? identity
  const frame = relativeSurfaceFrame(
    {
      ...parent,
      position: presentedPlacementPoint(parent.position, parentId, useScene.getState().nodes),
    },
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
      <ToolPreviewLine
        points={closed ? [...vertices, vertices[0]!] : vertices}
        color={preview.valid ? '#818cf8' : '#ef4444'}
        lineWidth={2}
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
