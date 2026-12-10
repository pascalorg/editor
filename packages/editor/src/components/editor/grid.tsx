'use client'

import { emitter, type GridEvent, sceneRegistry, useScene } from '@pascal-app/core'
import {
  GRID_LAYER,
  getSceneTheme,
  useImmersiveXRPresentation,
  useViewer,
} from '@pascal-app/viewer'
import { useFrame } from '@react-three/fiber'
import { useEffect, useMemo, useRef, useState } from 'react'
import { DoubleSide, Matrix4, type Mesh, PlaneGeometry, Quaternion, Vector2, Vector3 } from 'three'
import { color, float, fract, fwidth, mix, positionLocal, uniform } from 'three/tsl'
import { MeshBasicNodeMaterial } from 'three/webgpu'
import { useCeilingEvents } from '../../hooks/use-ceiling-events'
import { useGridEvents } from '../../hooks/use-grid-events'
import { getPlacementSurface, usesOrientedPlacementPlane } from '../../lib/active-placement-surface'
import { gridLocalNormal, gridLocalPoint, layHorizontalGrid } from '../../lib/grid-frame'
import { resolvePlacementGridSurface } from '../../lib/placement-grid-surface'
import { getGroundGridCursor, groundLatticeStep } from '../../lib/site-ground-grid'
import { placesOnSiteGround } from '../../lib/site-ground-tools'
import { getActiveGridPose } from '../../lib/world-grid-snap'
import useEditor, { getActiveSnapContext, isGridSnapActive } from '../../store/use-editor'
import { getMovingNode } from '../../store/use-interaction-scope'

export const EDITOR_GRID_INPUT_NAME = 'pascal-editor-grid-input'

// Reveal radius (m) of the cursor-local grid patch shown while placing/moving in
// grid-snap mode — much tighter than the idle reveal so only the area you're
// about to snap into lights up.
const PLACEMENT_REVEAL_RADIUS = 12

// Build tools that always show the grid they place on, whatever their snapping mode: the
// level's floor for rooms, fences, doors, windows and the Advanced kinds (structure, spawn and
// MEP). Site-ground kinds (`placesOnSiteGround`) show the Site ground's grid instead.
const LEVEL_GRID_TOOLS = new Set<string>([
  'wall',
  'room',
  'door',
  'window',
  'fence',
  'slab',
  'ceiling',
  'column',
  'beam',
  'elevator',
  'block',
  'spawn',
  'duct-segment',
  'duct-terminal',
  'hvac-equipment',
  'lineset',
  'liquid-line',
  'pipe-segment',
  'pipe-trap',
])

const UP = new Vector3(0, 1, 0)
// PlaneGeometry faces +Z; the oriented (wall-plane) lattice turns this normal
// into the host's. The flat lattice is laid by `layHorizontalGrid`.
const PLANE_LOCAL_NORMAL = new Vector3(0, 0, 1)

export const Grid = ({
  cellSize = 0.5,
  cellThickness = 0.5,
  cellColor = '#888888',
  sectionSize = 1,
  sectionThickness = 1,
  sectionColor = '#000000',
  fadeDistance = 100,
  fadeStrength = 1,
  revealRadius = 10,
}: {
  cellSize?: number
  cellThickness?: number
  cellColor?: string
  sectionSize?: number
  sectionThickness?: number
  sectionColor?: string
  fadeDistance?: number
  fadeStrength?: number
  revealRadius?: number
}) => {
  const immersive = useImmersiveXRPresentation()
  const isDark = useViewer((state) => getSceneTheme(state.sceneTheme).appearance === 'dark')

  // Use slightly lighter colors for dark themes' grid to make it apparent
  const effectiveCellColor = isDark ? '#555566' : cellColor
  const effectiveSectionColor = isDark ? '#666677' : sectionColor

  const cursorPositionRef = useRef(new Vector2(0, 0))
  // Scratch for reading a moving node's world Y (surface elevation) each frame.
  const worldPosRef = useRef(new Vector3())
  // Scratch for the wall-anchored branch: invert the plane orientation to map the
  // ghost into plane-local XY (the cursor reveal) without re-centring the mesh.
  const invQuatRef = useRef(new Quaternion())
  const wallCursorRef = useRef(new Vector3())
  // Scratch for deriving a moving wall-item's host normal from its mesh.
  const wallNormalRef = useRef(new Vector3())
  const localSurfaceRef = useRef(new Vector3())
  const localNormalRef = useRef(new Vector3())
  const localAnchorRef = useRef(new Vector3())
  const localCursorRef = useRef(new Vector3())
  const wallTangentURef = useRef(new Vector3())
  const wallTangentVRef = useRef(new Vector3())
  const localTangentURef = useRef(new Vector3())
  const localTangentVRef = useRef(new Vector3())
  const basisXRef = useRef(new Vector3())
  const basisYRef = useRef(new Vector3())
  const basisZRef = useRef(new Vector3())
  const basisMatrixRef = useRef(new Matrix4())
  // Last Y pushed to `gridY` state, so the per-frame surface follow only triggers
  // a React re-render when the height actually changes (not every frame).
  const lastGridYRef = useRef<number | null>(null)

  // Reveal radius + baseline alpha are uniforms so a placement/move can shrink
  // the grid to a tight cursor patch (and drop the always-on baseline) without
  // rebuilding the shader. Driven each frame in `useFrame`.
  const revealRadiusUniform = useMemo(() => uniform(revealRadius), [revealRadius])
  const baseAlphaUniform = useMemo(() => uniform(0.4), [])
  // Created once and driven by `.value` each frame (see `useFrame`). Keying this
  // on `cellSize` rebuilt the uniform AND the material `useMemo` below on every
  // `gridSnapStep` change — a full shader recompile that stalled hard whenever
  // the grid resolution changed. The live cell size is a uniform write only.
  // biome-ignore lint/correctness/useExhaustiveDependencies: created once on purpose; `.value` is driven each frame.
  const cellSizeUniform = useMemo(() => uniform(cellSize), [])
  const patchAlphaUniform = useMemo(() => uniform(1), [])

  const material = useMemo(() => {
    // Use xy since plane geometry is in XY space (before rotation)
    const pos = positionLocal.xy

    // Cursor position uniform
    const cursorPos = uniform(cursorPositionRef.current)

    // Grid line function using fwidth for anti-aliasing
    // Returns 1 on grid lines, 0 elsewhere
    const getGrid = (size: number | typeof cellSizeUniform, thickness: number) => {
      const r = pos.div(size)
      const fw = fwidth(r)
      // Distance to nearest grid line for each axis
      const grid = fract(r.sub(0.5)).sub(0.5).abs()
      // Anti-aliased step: divide by fwidth and clamp
      const lineX = float(1).sub(
        grid.x
          .div(fw.x)
          .add(1 - thickness)
          .min(1),
      )
      const lineY = float(1).sub(
        grid.y
          .div(fw.y)
          .add(1 - thickness)
          .min(1),
      )
      // Combine both axes - max gives us lines in both directions
      return lineX.max(lineY)
    }

    const g1 = getGrid(cellSizeUniform, cellThickness)
    const g2 = getGrid(sectionSize, sectionThickness)

    // Distance fade from center
    const dist = pos.length()
    const fade = float(1).sub(dist.div(fadeDistance).min(1)).pow(fadeStrength)

    // Cursor reveal effect - distance from cursor
    const cursorDist = pos.sub(cursorPos).length()
    const cursorFade = float(1)
      .sub(cursorDist.div(revealRadiusUniform).clamp(0, 1))
      .smoothstep(0, 1)

    // Mix colors based on section grid
    const gridColor = mix(
      color(effectiveCellColor),
      color(effectiveSectionColor),
      float(sectionThickness).mul(g2).min(1),
    )

    // Combined alpha with cursor fade and baseline minimum
    const alpha = g1.add(g2).mul(fade).mul(cursorFade.max(baseAlphaUniform))
    const boostedAlpha = alpha.mul(patchAlphaUniform).min(1)
    const finalAlpha = mix(boostedAlpha.mul(0.75), boostedAlpha, g2)

    return new MeshBasicNodeMaterial({
      transparent: true,
      colorNode: gridColor,
      opacityNode: finalAlpha,
      depthWrite: false,
      // `depthTest` is toggled per-frame in `useFrame`: ON for the floor lattice
      // (so the ground occludes a sub-floor grid) and OFF on a wall (so the
      // lattice shows through the wall when the opening is handled from the far
      // side). Default ON for the floor case.
      depthTest: true,
      // Wall-plane placements are handled from either side of the wall, so the
      // lattice must render from both faces.
      side: DoubleSide,
    })
  }, [
    cellThickness,
    effectiveCellColor,
    sectionSize,
    sectionThickness,
    effectiveSectionColor,
    fadeDistance,
    fadeStrength,
    revealRadiusUniform,
    baseAlphaUniform,
    cellSizeUniform,
    patchAlphaUniform,
  ])

  const gridRef = useRef<Mesh>(null!)
  const [gridY, setGridY] = useState(0)

  // Use custom raycasting for grid events (independent of mesh events)
  useGridEvents(gridY)
  // Same technique for ceiling-item placement: a math-plane raycast per ceiling,
  // so commits don't depend on hitting the thin, single-sided `ceiling-grid`
  // overlay mesh (which dropped clicks even with the green box showing).
  useCeilingEvents()

  // Track the last world-space cursor hit. The reveal-fade shader reads
  // `positionLocal.xy` (vertex position on the un-transformed plane), so the
  // cursor is taken into the plane's frame every frame from the stored world
  // hit — the reveal stays put wherever the mesh origin sits and however it
  // is turned.
  const lastWorldCursorRef = useRef<Vector3 | null>(null)
  useEffect(() => {
    const onGridMove = (event: GridEvent) => {
      lastWorldCursorRef.current ??= new Vector3()
      lastWorldCursorRef.current.set(...event.position)
    }

    emitter.on('grid:move', onGridMove)
    return () => {
      emitter.off('grid:move', onGridMove)
    }
  }, [])

  useFrame(() => {
    const { levelId } = useViewer.getState().selection
    let levelY = 0
    if (levelId) {
      const levelMesh = sceneRegistry.nodes.get(levelId)
      if (levelMesh) {
        levelMesh.getWorldPosition(worldPosRef.current)
        levelY = gridLocalPoint(
          gridRef.current.parent,
          worldPosRef.current,
          localSurfaceRef.current,
        ).y
      }
    }

    // Resolve the surface the active ghost is snapped to (contact point +
    // normal). A fresh GLB item / drawn kind publishes via the surface module; a
    // moving node is read straight off its mesh (treated as horizontal). Null
    // when nothing is being placed.
    const published = getPlacementSurface()
    const movingForGrid = getMovingNode()
    let surfacePoint: Vector3 | null = null
    let surfaceNormal = UP
    let surfaceAnchor: Vector3 | undefined
    let surfaceTangentU: Vector3 | undefined
    let surfaceTangentV: Vector3 | undefined
    if (published) {
      surfacePoint = published.point
      surfaceNormal = published.normal
      surfaceAnchor = published.anchor
      surfaceTangentU = published.tangentU
      surfaceTangentV = published.tangentV
    } else if (movingForGrid) {
      const resolved = resolvePlacementGridSurface(movingForGrid, useScene.getState().nodes)
      if (resolved) {
        surfacePoint = worldPosRef.current.set(...resolved.point)
        surfaceNormal = wallNormalRef.current.set(...resolved.normal)
        if (resolved.anchor) surfaceAnchor = localAnchorRef.current.set(...resolved.anchor)
        if (resolved.tangentU) surfaceTangentU = wallTangentURef.current.set(...resolved.tangentU)
        if (resolved.tangentV) surfaceTangentV = wallTangentVRef.current.set(...resolved.tangentV)
      }
    }

    const gridMesh = gridRef.current
    if (surfacePoint) {
      surfacePoint = gridLocalPoint(gridMesh.parent, surfacePoint, localSurfaceRef.current)
      surfaceNormal = gridLocalNormal(gridMesh.parent, surfaceNormal, localNormalRef.current)
      if (surfaceAnchor)
        surfaceAnchor = gridLocalPoint(gridMesh.parent, surfaceAnchor, localAnchorRef.current)
      if (surfaceTangentU)
        surfaceTangentU = gridLocalNormal(
          gridMesh.parent,
          surfaceTangentU,
          localTangentURef.current,
        )
      if (surfaceTangentV)
        surfaceTangentV = gridLocalNormal(
          gridMesh.parent,
          surfaceTangentV,
          localTangentVRef.current,
        )
    }
    // A Site-ground tool's landing point: the lattice lies on the ground there, on the Site's axes
    // (the frame those tools snap in). Visual only — the event plane (`gridY`) is not moved, so the
    // pointer plane never hangs at a hovered terrain height.
    const groundCursor = published || movingForGrid ? null : getGroundGridCursor()
    const onOrientedPlane = surfacePoint != null && usesOrientedPlacementPlane(surfaceNormal)
    const hasPublishedChart =
      surfacePoint != null && (surfaceTangentU != null || surfaceTangentV != null)
    if (groundCursor) {
      const local = gridLocalPoint(gridMesh.parent, groundCursor, localSurfaceRef.current)
      layHorizontalGrid(null, local.y + 0.001, gridMesh.position, gridMesh.quaternion)
      // Centre the plane on the landing point: anchored at the origin, the plane's distance fade
      // (and its finite size) left the patch faint or missing around an offset lot. It moves in
      // steps that are whole cells AND whole sections, so both line sets stay on the Site's snap
      // lines whatever the snap step.
      const step = groundLatticeStep(useEditor.getState().gridSnapStep, sectionSize)
      gridMesh.position.x = step ? Math.round(local.x / step) * step : 0
      gridMesh.position.z = step ? Math.round(local.z / step) * step : 0
      invQuatRef.current.copy(gridMesh.quaternion).invert()
      local.sub(gridMesh.position).applyQuaternion(invQuatRef.current)
      cursorPositionRef.current.set(local.x, local.y)
    } else if ((onOrientedPlane || hasPublishedChart) && surfacePoint) {
      // Surface-anchored lattice: orient the plane into the host and pin the mesh to
      // the published chart anchor (or the plane's foot) — never the moving ghost.
      // Sliding along the host then only moves the reveal patch (the cursor uniform);
      // the snap lattice stays put. Applies to oriented planes (walls, sloped roofs)
      // and horizontal surfaces that publish chart tangents (flat roofs, slab/item tops).
      if (surfaceTangentU || surfaceTangentV) {
        const zAxis = basisZRef.current.copy(surfaceNormal).normalize()
        const xAxis = basisXRef.current
        const yAxis = basisYRef.current
        let built = false
        if (surfaceTangentU) {
          xAxis.copy(surfaceTangentU).addScaledVector(zAxis, -surfaceTangentU.dot(zAxis))
          if (xAxis.lengthSq() > 1e-10) {
            xAxis.normalize()
            yAxis.crossVectors(zAxis, xAxis).normalize()
            built = true
          }
        }
        if (!built && surfaceTangentV) {
          yAxis.copy(surfaceTangentV).addScaledVector(zAxis, -surfaceTangentV.dot(zAxis))
          if (yAxis.lengthSq() > 1e-10) {
            yAxis.normalize()
            xAxis.crossVectors(yAxis, zAxis).normalize()
            built = true
          }
        }
        if (built) {
          basisMatrixRef.current.makeBasis(xAxis, yAxis, zAxis)
          gridMesh.quaternion.setFromRotationMatrix(basisMatrixRef.current)
        } else {
          gridMesh.quaternion.setFromUnitVectors(PLANE_LOCAL_NORMAL, surfaceNormal)
        }
      } else {
        gridMesh.quaternion.setFromUnitVectors(PLANE_LOCAL_NORMAL, surfaceNormal)
      }
      const planeOffset = surfacePoint.dot(surfaceNormal)
      const latticeAnchor = surfaceAnchor ?? surfacePoint
      gridMesh.position.copy(latticeAnchor)
      gridMesh.position.addScaledVector(
        surfaceNormal,
        -latticeAnchor.dot(surfaceNormal) + planeOffset + (onOrientedPlane ? 0 : 0.001),
      )
      // Cursor → plane-local XY: rotate (ghost − anchor) by the inverse plane
      // orientation. Both lie in the plane, so the resulting local Z is ~0.
      invQuatRef.current.copy(gridMesh.quaternion).invert()
      wallCursorRef.current
        .copy(surfacePoint)
        .sub(gridMesh.position)
        .applyQuaternion(invQuatRef.current)
      cursorPositionRef.current.set(wallCursorRef.current.x, wallCursorRef.current.y)
      const nextGridY = onOrientedPlane ? levelY : surfacePoint.y
      if (lastGridYRef.current !== nextGridY) {
        lastGridYRef.current = nextGridY
        setGridY(nextGridY)
      }
    } else {
      // Horizontal: lay the lattice on the frame the tools snap in — the
      // active building's yaw and offset, so a turned house's walls sit square
      // on it, or world XZ (0,0) for site work; only the Y origin follows the
      // surface height (floor / shelf top). Snap directly — the old lerp made
      // the grid visibly drift up to a new floor height.
      const targetY = surfacePoint ? surfacePoint.y : levelY
      // Visual mesh rides 1mm above the surface: at exactly the surface Y the
      // lattice is coplanar with the slab top and z-fights it. The event plane
      // (`gridY` → useGridEvents) stays at the true surface height.
      layHorizontalGrid(
        getActiveGridPose(),
        targetY + 0.001,
        gridMesh.position,
        gridMesh.quaternion,
      )
      // Cursor uniform → plane-local XY, as for the wall plane above.
      const world = lastWorldCursorRef.current
      if (world) {
        invQuatRef.current.copy(gridMesh.quaternion).invert()
        const local = gridLocalPoint(gridMesh.parent, world, localCursorRef.current)
          .sub(gridMesh.position)
          .applyQuaternion(invQuatRef.current)
        cursorPositionRef.current.set(local.x, local.y)
      }
      if (lastGridYRef.current !== targetY) {
        lastGridYRef.current = targetY
        setGridY(targetY)
      }
    }

    // Floor grid depth-tests against the scene (ground occludes a sub-floor
    // lattice); the wall grid ignores depth so it stays visible through the wall
    // when the opening is being handled from the opposite side.
    if (material.depthTest === onOrientedPlane) {
      material.depthTest = !onOrientedPlane
      material.needsUpdate = true
    }

    // The grid is a placement aid: a tight cursor patch (no always-on baseline)
    // shown whenever the active context is in grid-snap mode — ANY armed
    // draft/build tool (wall / slab / fence / ceiling / zone / column / MEP / …),
    // a node move, or a reshape — and hidden in select/idle, paint, and non-grid
    // (lines/off) modes. `isGridSnapActive()` already derives the snap context
    // from the interaction scope OR the armed build tool and is true only when
    // that context resolves to grid, so it IS the gate. (Previously this also
    // required a ghost in flight, so a merely-armed draft tool showed nothing.)
    // Rooms (Walls / Rectangle), fences, doors and windows always lay the floor grid of
    // the level they place on — as stairs and roofs do — so the user sees which
    // level they're working on, even when their snapping is lines or angles.
    // Visual only: snapping keeps its own mode.
    const editorState = useEditor.getState()
    const armedTool = editorState.mode === 'build' ? editorState.tool : null
    // A Site-ground tool shows only the ground's grid, once it has a landing point: never the
    // selected floor's, which is not where it places.
    const siteGroundToolArmed = placesOnSiteGround(armedTool)
    const levelGridToolArmed =
      armedTool !== null && (LEVEL_GRID_TOOLS.has(armedTool) || siteGroundToolArmed)
    const snapPatchVisible =
      (!siteGroundToolArmed || groundCursor !== null) &&
      (isGridSnapActive() || levelGridToolArmed || (immersive && getActiveSnapContext() !== null))
    revealRadiusUniform.value = PLACEMENT_REVEAL_RADIUS
    baseAlphaUniform.value = 0
    cellSizeUniform.value = editorState.gridSnapStep
    patchAlphaUniform.value = 1.5
    gridRef.current.visible = snapPatchVisible
  })

  // Pass the geometry as a prop instead of a JSX child so the mesh
  // is never reconciled with R3F's empty placeholder `BufferGeometry`.
  // Combined with the grid's `MeshBasicNodeMaterial`, the child-attach
  // path can submit a `Draw(0, 1, 0, 0)` on the first frame before
  // `<planeGeometry>` attaches — which WebGPU flags as "Vertex buffer
  // slot 0 ... was not set" (see `wall-move-side-handles.tsx`).
  const geometry = useMemo(
    () => new PlaneGeometry(fadeDistance * 2, fadeDistance * 2),
    [fadeDistance],
  )
  useEffect(() => () => geometry.dispose(), [geometry])

  return (
    // Orientation is driven imperatively in `useFrame` (horizontal by default,
    // tilted into the wall plane while placing on a wall), so no static rotation.
    <mesh
      geometry={geometry}
      layers={GRID_LAYER}
      material={material}
      name={EDITOR_GRID_INPUT_NAME}
      ref={gridRef}
      renderOrder={1}
    />
  )
}
