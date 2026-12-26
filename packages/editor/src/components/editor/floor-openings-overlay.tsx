'use client'

import {
  type AnyNode,
  type AnyNodeId,
  type CeilingNode,
  type FloorOpeningNode,
  type GridEvent,
  openingsForSurface,
  openingWithin,
  pointInPolygon2D,
  resolveCeilingHeight,
  roomFloorElevation,
  sceneRegistry,
  storeyOutline,
  useLiveNodeOverrides,
  useScene,
} from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { type ThreeEvent, useFrame } from '@react-three/fiber'
import { useEffect, useMemo, useRef } from 'react'
import {
  BufferGeometry,
  DoubleSide,
  Float32BufferAttribute,
  type Group,
  ShapeUtils,
  Vector2,
} from 'three'
import { LineBasicNodeMaterial, MeshBasicNodeMaterial } from 'three/webgpu'
import { EDITOR_LAYER } from '../../lib/constants'
import {
  openingRoom,
  roomSurfaceOpenings,
  selectFloorOpening,
  useFloorEditSession,
} from '../../lib/floor-edit-session'
import { useOpeningDraft } from '../../lib/floor-opening-draft'

// The openings of the room being edited ("Edit floor", its selected ceiling, or a
// "Cut opening" in progress), outlined where they cut: amber, a light fill to
// click them by, and the selected one's corner handles. Openings are intent
// nodes with no mesh of their own — the surfaces they cut show the void.

const COLOR = '#f59e0b'
const LIFT = 0.015

type Nodes = Readonly<Record<string, AnyNode>>

/** Where an opening is drawn: its room's floor, or the ceiling it was drawn on. */
export function openingElevation(nodes: Nodes, opening: FloorOpeningNode): number {
  if (opening.hostZoneId) return roomFloorElevation(nodes, opening.hostZoneId)
  const zoneId = openingRoom(nodes, opening)
  if (opening.drawnOn === 'ceiling') {
    const ceiling = Object.values(nodes).find(
      (node) =>
        node.type === 'ceiling' && node.parentId === opening.parentId && node.zoneId === zoneId,
    )
    return ceiling?.type === 'ceiling'
      ? resolveCeilingHeight(ceiling, nodes as Record<AnyNodeId, AnyNode>)
      : 2.5
  }
  return zoneId ? roomFloorElevation(nodes, zoneId) : 0.05
}

/** An opening as another storey has it: one drawn on a ceiling opens the floor above it too. */
const seenFrom = (
  opening: FloorOpeningNode,
  levelId: string,
  drawnOn: FloorOpeningNode['drawnOn'],
): FloorOpeningNode =>
  opening.parentId === levelId ? opening : { ...opening, parentId: levelId, drawnOn }

/** An opening its stair or lift cut, which only they reshape. */
const isCutByOwner = ({ source }: FloorOpeningNode) =>
  source === 'stair' || source === 'elevator' || source === 'room'

/**
 * The opening of `levelId` a click goes through, nearest first. It has no mesh to answer the
 * pointer, so this is asked of a click that nothing else took. As in the plan, what stands in a
 * stair's or lift's opening is picked through it.
 */
export function openingUnderClick(
  nodes: Nodes,
  levelId: string,
  { localRay, localFrameId }: Pick<GridEvent, 'localRay' | 'localFrameId'>,
): FloorOpeningNode | null {
  if (!localRay) return null
  const heightOf = (id?: string) => {
    const object = id ? sceneRegistry.nodes.get(id) : undefined
    object?.updateWorldMatrix(true, false)
    return object?.matrixWorld.elements[13] ?? 0
  }
  const base = heightOf(levelId) - heightOf(localFrameId)
  const { origin, direction } = localRay
  let nearest: FloorOpeningNode | null = null
  let nearestAt = Number.POSITIVE_INFINITY
  const drawn = useScene.document.byKind('floor-opening') as readonly FloorOpeningNode[]
  const around = openingsForSurface(nodes, levelId, 'floor').filter((o) => o.parentId !== levelId)
  for (const opening of [
    ...drawn.filter((o) => o.parentId === levelId),
    ...around.map((o) => seenFrom(o, levelId, 'floor')),
  ]) {
    if (opening.visible === false || isCutByOwner(opening)) continue
    const at = (base + openingElevation(nodes, opening) - origin[1]) / direction[1]
    if (!(at > 0 && at < nearestAt)) continue
    const point: [number, number] = [origin[0] + direction[0] * at, origin[2] + direction[2] * at]
    if (!pointInPolygon2D(point, opening.polygon)) continue
    nearest = opening
    nearestAt = at
  }
  return nearest
}

function useShownOpenings(): { levelId: string | null; openings: FloorOpeningNode[] } {
  const nodes = useScene((s) => s.nodes)
  const floorSession = useFloorEditSession((s) => s.session)
  const draftHost = useOpeningDraft((s) => s.host)
  const selectedId = useViewer((s) =>
    s.selection.selectedIds.length === 1 ? s.selection.selectedIds[0] : null,
  )
  return useMemo(() => {
    const shown = new Map<string, FloorOpeningNode>()
    let levelId: string | null = null
    const add = (zoneId: string, on: string | null, surface: FloorOpeningNode['drawnOn']) => {
      levelId = on
      if (!on) return
      for (const opening of roomSurfaceOpenings(nodes, zoneId, surface))
        shown.set(opening.id, seenFrom(opening, on, surface))
    }
    if (floorSession) add(floorSession.zoneId, floorSession.levelId, 'floor')
    const ceiling = selectedId
      ? (useScene.document.byKind('ceiling') as readonly CeilingNode[]).find(
          (entry) => entry.id === selectedId,
        )
      : undefined
    if (ceiling?.zoneId) add(ceiling.zoneId, ceiling.parentId, 'ceiling')
    if (draftHost) add(draftHost.zoneId, draftHost.levelId, draftHost.drawnOn)
    const selected = selectedId ? nodes[selectedId as AnyNodeId] : undefined
    if (selected?.type === 'floor-opening' && !shown.has(selected.id)) {
      shown.set(selected.id, selected)
      levelId = selected.parentId
    }
    return {
      levelId,
      openings: [...shown.values()].filter((opening) => opening.parentId === levelId),
    }
  }, [nodes, floorSession, draftHost, selectedId])
}

function outlineGeometry(polygon: FloorOpeningNode['polygon'], y: number) {
  const positions: number[] = []
  polygon.forEach((a, i) => {
    const b = polygon[(i + 1) % polygon.length]!
    positions.push(a[0], y, a[1], b[0], y, b[1])
  })
  const geometry = new BufferGeometry()
  geometry.setAttribute('position', new Float32BufferAttribute(positions, 3))
  return geometry
}

function fillGeometry(polygon: FloorOpeningNode['polygon'], y: number) {
  const contour = polygon.map(([x, z]) => new Vector2(x, z))
  const positions: number[] = []
  for (const triangle of ShapeUtils.triangulateShape(contour, []))
    for (const index of triangle) positions.push(contour[index]!.x, y, contour[index]!.y)
  const geometry = new BufferGeometry()
  geometry.setAttribute('position', new Float32BufferAttribute(positions, 3))
  return geometry
}

function OpeningOutline({
  opening,
  polygon: stored,
  elevation,
  selected,
  materials,
}: {
  opening: FloorOpeningNode
  polygon: FloorOpeningNode['polygon']
  elevation: number
  selected: boolean
  materials: {
    line: LineBasicNodeMaterial
    fill: MeshBasicNodeMaterial
    fillSelected: MeshBasicNodeMaterial
  }
}) {
  const live = useLiveNodeOverrides((s) => s.overrides.get(opening.id)) as
    | Partial<FloorOpeningNode>
    | undefined
  const polygon = live?.polygon ?? stored
  const geometry = useMemo(
    () => ({
      line: outlineGeometry(polygon, elevation + LIFT),
      fill: fillGeometry(polygon, elevation + LIFT),
    }),
    [polygon, elevation],
  )
  useEffect(
    () => () => {
      geometry.line.dispose()
      geometry.fill.dispose()
    },
    [geometry],
  )
  const select = (event: ThreeEvent<MouseEvent>) => {
    event.stopPropagation()
    selectFloorOpening(opening)
  }
  return (
    <group data-floor-opening={opening.id}>
      <lineSegments
        geometry={geometry.line}
        layers={EDITOR_LAYER}
        material={materials.line}
        raycast={() => {}}
        renderOrder={1001}
      />
      <mesh
        geometry={geometry.fill}
        layers={EDITOR_LAYER}
        material={selected ? materials.fillSelected : materials.fill}
        onClick={select}
        renderOrder={1000}
      />
    </group>
  )
}

export function FloorOpeningsOverlay3D() {
  const { levelId, openings } = useShownOpenings()
  const nodes = useScene((s) => s.nodes)
  const selectedId = useViewer((s) =>
    s.selection.selectedIds.length === 1 ? s.selection.selectedIds[0] : null,
  )
  const root = useRef<Group>(null)
  const materials = useMemo(
    () => ({
      line: new LineBasicNodeMaterial({ color: COLOR, depthTest: false, depthWrite: false }),
      fill: new MeshBasicNodeMaterial({
        color: COLOR,
        depthTest: false,
        depthWrite: false,
        opacity: 0.12,
        side: DoubleSide,
        transparent: true,
      }),
      fillSelected: new MeshBasicNodeMaterial({
        color: COLOR,
        depthTest: false,
        depthWrite: false,
        opacity: 0.28,
        side: DoubleSide,
        transparent: true,
      }),
    }),
    [],
  )
  useEffect(
    () => () => {
      materials.line.dispose()
      materials.fill.dispose()
      materials.fillSelected.dispose()
    },
    [materials],
  )
  useFrame(() => {
    const level = levelId ? sceneRegistry.nodes.get(levelId) : null
    if (!root.current) return
    root.current.visible = !!level
    if (level) {
      level.updateWorldMatrix(true, false)
      root.current.matrix.copy(level.matrixWorld)
    }
  })
  const storey = useMemo(
    () => (levelId && openings.length ? storeyOutline(nodes, levelId) : []),
    [nodes, levelId, openings],
  )
  if (!levelId || openings.length === 0) return null
  return (
    <group matrixAutoUpdate={false} ref={root}>
      {openings.flatMap((opening) => {
        const selected = opening.id === selectedId
        // One in hand shows the outline its corners are on.
        const rings = selected ? [opening.polygon] : openingWithin(opening.polygon, storey)
        return rings.map((polygon, index) => (
          <OpeningOutline
            elevation={openingElevation(nodes, opening)}
            key={`${opening.id}:${index}`}
            materials={materials}
            opening={opening}
            polygon={polygon}
            selected={selected}
          />
        ))
      })}
    </group>
  )
}
