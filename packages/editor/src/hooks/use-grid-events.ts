import {
  type AnyNodeId,
  type EventSuffix,
  emitter,
  type GridEvent,
  hiddenWallPointerEventsHeld,
  nodeRegistry,
  onRegistryChange,
  SITE_DATUM_Y,
  sceneRegistry,
  TUNING,
  useScene,
} from '@pascal-app/core'
import { setSurfaceRaycastLayers, timeSpan, useViewer, useViewerEngine } from '@pascal-app/viewer'
import type { RenderCompiler } from '@pascal-app/viewer/engine'
import { useThree } from '@react-three/fiber'
import { useEffect, useRef } from 'react'
import {
  type Intersection,
  Matrix3,
  Matrix4,
  type Object3D,
  Plane,
  Raycaster,
  Vector2,
  Vector3,
} from 'three'
import { getPlacementSurface } from '../lib/active-placement-surface'
import { raycastCeilingUnderside } from '../lib/ceiling-surface-raycast'
import { movesAsDrawing } from '../lib/gizmo-handles'
import { resolveTerrainGroundHit } from '../lib/ground-surface'
import { markGesturePointerMove } from '../lib/input-marks'
import {
  type DraftingSurfaceExtension,
  registeredDraftingConfig,
  registeredDraftingSurface,
} from '../lib/interaction/registered-drafting'
import { isOver } from '../lib/site-ground-pointer'
import { placesOnSiteGround } from '../lib/site-ground-tools'
import useEditor from '../store/use-editor'
import useInteractionScope, { useMovingNode } from '../store/use-interaction-scope'
import { visibleScene } from '../store/view-layout'

/** Query the page index once. A cutaway host remains available only during an
 * explicit wall hold, when an opening preview needs the face it is cutting. */
export function compiledSurfaceHits(
  compiler: RenderCompiler | undefined,
  ray: Raycaster,
  kinds: ReadonlySet<string>,
  held: boolean,
) {
  const candidates = new Map<string, Intersection[]>()
  if (compiler)
    for (const hit of compiler.pick(ray, kinds)) {
      const id = hit.object.userData.nodeId
      if (!held && compiler.standIns.get(id)?.userData.wallHidden) continue
      const hits = candidates.get(id)
      if (hits) hits.push(hit)
      else candidates.set(id, [hit])
    }
  return candidates
}

// Keep tool previews tracking camera navigation at 10 Hz without querying every move.
const CAMERA_DRAG_MOVE_INTERVAL_MS = 100

let reader: ((event: PointerEvent) => GridEvent | null) | null = null
/** What the grid reads for a pointer event on the canvas: the same reading its own events carry. */
export const gridEventAt = (event: PointerEvent) => reader?.(event) ?? null

/**
 * Custom grid events hook that uses manual raycasting instead of mesh events.
 * This ensures grid events work even when other meshes block pointer events with stopPropagation.
 */
export function useGridEvents(gridY: number) {
  const engine = useViewerEngine()
  const { camera, gl } = useThree()
  const interactionScope = useInteractionScope((state) => state.scope)
  const semanticSurfaceQueryRef = useRef(false)
  // What is drawn slides over the ground: the walls between it and the pointer, itself first, are
  // not where it goes.
  const moving = useMovingNode()
  const slides = !!moving && movesAsDrawing(moving)
  semanticSurfaceQueryRef.current =
    interactionScope.kind === 'placing' ||
    (interactionScope.kind === 'moving' && !slides) ||
    registeredDraftingConfig(interactionScope)?.surfaceQuery === true
  const raycaster = useRef(new Raycaster())
  const pointer = useRef(new Vector2())
  const groundPlane = useRef(new Plane(new Vector3(0, 1, 0), 0))
  const intersectionPoint = useRef(new Vector3())

  type GridIntersection = {
    point: Vector3
    surface?: {
      point: Vector3
      object: Object3D
      hostId: AnyNodeId
      descriptor: DraftingSurfaceExtension
      worldNormal?: Vector3
    }
  }

  // Update ground plane when grid Y changes
  useEffect(() => {
    groundPlane.current.constant = -gridY
  }, [gridY])

  useEffect(() => {
    // XR placement is driven by the controller-ray bridge, never screen coordinates.
    if (gl.xr.isPresenting) return
    const canvas = gl.domElement
    setSurfaceRaycastLayers(raycaster.current.layers)

    const surfaces = new Map<string, DraftingSurfaceExtension>()
    const mounted = new Map<string, string>()
    const kinds = new Set<string>()
    const trackSurface = (id: string, object?: Object3D) => {
      mounted.delete(id)
      if (!object) return
      const node = useScene.document.get(id as AnyNodeId)
      if (!node || kinds.has(node.type)) mounted.set(id, id)
      else if (
        node?.parentId &&
        kinds.has(useScene.document.get(node.parentId as AnyNodeId)?.type ?? '')
      )
        mounted.set(id, node.parentId)
    }
    const updateSurfaces = () => {
      surfaces.clear()
      kinds.clear()
      mounted.clear()
      for (const [kind, definition] of nodeRegistry.kindEntries()) {
        const descriptor = registeredDraftingSurface(definition)
        if (descriptor) {
          surfaces.set(kind, descriptor)
          kinds.add(kind)
        }
      }
      for (const [id, object] of sceneRegistry.mounted) trackSurface(id, object)
    }
    const stopMount = sceneRegistry.onMountChange(trackSurface)
    updateSurfaces()
    const unsubscribe = onRegistryChange(updateSurfaces)

    const getSurfaceIntersection = (): GridIntersection | null => {
      let closest: GridIntersection | null = null
      let closestDistance = Number.POSITIVE_INFINITY
      const heldWalls = hiddenWallPointerEventsHeld()

      const candidates = compiledSurfaceHits(engine?.compiler, raycaster.current, kinds, heldWalls)
      for (const id of mounted.values()) if (!candidates.has(id)) candidates.set(id, [])
      for (const [id, compiledHits] of candidates) {
        const node = useScene.document.get(id as AnyNodeId)
        const descriptor = surfaces.get(
          node?.type ?? [...kinds].find((kind) => sceneRegistry.byType[kind]?.has(id)) ?? '',
        )
        if (!descriptor) continue
        const root = sceneRegistry.nodes.get(id)
        if (!root || (root.userData.wallHidden && !heldWalls)) continue
        const scope = useInteractionScope.getState().scope
        const surfaceDraft = registeredDraftingConfig(scope)?.surfaceQuery === true
        if (node?.visible === false) continue
        if (!root.visible && !(heldWalls && root.userData.wallHidden)) continue
        const intersections = root.userData.compilerStandIn
          ? compiledHits
          : surfaceDraft && descriptor.raycast === 'underside'
            ? raycastCeilingUnderside(raycaster.current, root)
            : raycaster.current.intersectObject(root, true)
        if (root.userData.compilerStandIn) {
          // Mixed subtrees mount outside the detached host. Include their surfaces
          // so a shelf still takes precedence over the wall immediately behind it.
          const node = useScene.document.get(id as AnyNodeId)
          if (node && 'children' in node) {
            for (const childId of node.children ?? []) {
              const child = sceneRegistry.nodes.get(childId)
              if (child && !child.userData.compilerStandIn)
                raycaster.current.intersectObject(child, true, intersections)
            }
          }
        }
        const hit = intersections.find((candidate) => {
          if (node?.visible === false) return false
          let object: Object3D | null = candidate.object
          while (object) {
            // Opening previews cut the visible wall. Its full-height pointer proxy must
            // still answer the canvas ray, just as it answers the mesh event path.
            const heldWall =
              heldWalls &&
              ((object === root && object.userData.wallHidden === true) ||
                (object.parent === root && object.name === 'collision-mesh'))
            if ((!object.visible || object.userData.wallHidden === true) && !heldWall) return false
            object = object.parent
          }
          return true
        })
        if (!hit || hit.distance >= closestDistance) continue
        closestDistance = hit.distance
        const worldNormal = hit.face
          ? hit.face.normal
              .clone()
              .applyNormalMatrix(new Matrix3().getNormalMatrix(hit.object.matrixWorld))
              .normalize()
          : undefined
        if (surfaceDraft && worldNormal && worldNormal.dot(raycaster.current.ray.direction) > 0)
          worldNormal.negate()
        closest = {
          point: hit.point.clone(),
          surface: {
            point: hit.point.clone(),
            object: hit.object,
            hostId: id as AnyNodeId,
            descriptor,
            worldNormal,
          },
        }
      }

      return closest
    }

    const getIntersection = (nativeEvent: MouseEvent | PointerEvent): GridIntersection | null => {
      // Convert mouse position to normalized device coordinates (-1 to +1)
      const rect = canvas.getBoundingClientRect()
      pointer.current.x = ((nativeEvent.clientX - rect.left) / rect.width) * 2 - 1
      pointer.current.y = -((nativeEvent.clientY - rect.top) / rect.height) * 2 + 1

      // Update raycaster
      raycaster.current.setFromCamera(pointer.current, camera)

      // R3F node events can be stopped by another mesh, so this canvas-level
      // raycast is the reliable architectural-surface source for placement and
      // drawing tools. Keep it separate from the ordinary grid point so tools
      // that intentionally place on the floor retain their existing behavior.
      // Architectural meshes are expensive to raycast and are meaningful only
      // to an armed placement/drafting interaction, including its first hover.
      // Ordinary selection retains the terrain/grid intersection.
      const editor = useEditor.getState()
      const placement = nodeRegistry.get(editor.tool ?? '')?.placement
      const familyTool = editor.mode === 'build' && placement && !placement.family
      const surfaceHit =
        familyTool || semanticSurfaceQueryRef.current || hiddenWallPointerEventsHeld()
          ? getSurfaceIntersection()
          : null

      // A semantic architectural hit is the authoritative cursor position.
      // Do not replace it with the terrain/grid intersection below: that would
      // make a wall hit carry wall metadata while still placing at the ground
      // floor, especially in perspective views.
      if (surfaceHit) return surfaceHit

      const scope = useInteractionScope.getState().scope
      const surfaceDraft = registeredDraftingConfig(scope)?.surfaceQuery === true
      const workingSurface = getPlacementSurface()
      if (surfaceDraft && workingSurface?.projection === 'fixed-plane') {
        const plane = new Plane().setFromNormalAndCoplanarPoint(
          workingSurface.normal,
          workingSurface.point,
        )
        const projected = raycaster.current.ray.intersectPlane(plane, intersectionPoint.current)
        return { point: (projected ?? workingSurface.point).clone() }
      }

      // Site-only interactions query terrain regardless of the selected floor.
      // Other tools follow their published construction plane or level datum.
      // Read the ref because listeners stay attached throughout a press.
      const { origin, direction } = raycaster.current.ray
      const fixedConstructionPlane = getPlacementSurface()?.projection === 'fixed-plane'
      const hit = fixedConstructionPlane
        ? null
        : resolveTerrainGroundHit(
            [origin.x, origin.y, origin.z],
            [direction.x, direction.y, direction.z],
            placesOnSiteGround(useEditor.getState().tool)
              ? SITE_DATUM_Y
              : -groundPlane.current.constant,
          )
      if (hit) {
        return {
          point: intersectionPoint.current.set(hit.x, hit.y, hit.z).clone(),
        }
      }

      // Intersect with ground plane
      if (raycaster.current.ray.intersectPlane(groundPlane.current, intersectionPoint.current)) {
        return { point: intersectionPoint.current.clone() }
      }

      return surfaceHit
    }

    let lastEvent: GridEvent | null = null
    let entered = true
    const leave = () => {
      if (!entered) return
      entered = false
      emitter.emit(
        'grid:leave',
        lastEvent ?? ({ position: [0, 0, 0], localPosition: [0, 0, 0] } as GridEvent),
      )
    }
    let latest: { of: Event; event: GridEvent | null } | null = null
    const read = (nativeEvent: MouseEvent | PointerEvent) => {
      if (latest?.of !== nativeEvent) latest = { of: nativeEvent, event: project(nativeEvent) }
      return latest.event
    }
    const project = (nativeEvent: MouseEvent | PointerEvent): GridEvent | null => {
      const point = getIntersection(nativeEvent)
      if (!point) return null

      // Convert world-space point to building-local for tools that live inside a building.
      const scope = useInteractionScope.getState().scope
      const surfaceDraft = registeredDraftingConfig(scope)?.surfaceQuery === true
      const buildingId = surfaceDraft
        ? useViewer.getState().selection.levelId
        : useViewer.getState().selection.buildingId
      const buildingMesh = buildingId ? sceneRegistry.nodes.get(buildingId as AnyNodeId) : null
      const inverseFrame = buildingMesh
        ? new Matrix4().copy(buildingMesh.matrixWorld).invert()
        : null
      const toLocal = (point: Vector3) => (inverseFrame ? point.applyMatrix4(inverseFrame) : point)
      const localPoint = toLocal(point.point.clone())
      const surfaceLocalPoint = point.surface
        ? buildingMesh
          ? toLocal(point.surface.point.clone())
          : point.surface.point.clone()
        : undefined
      const localNormal = point.surface?.worldNormal
        ? buildingMesh
          ? toLocal(point.surface.point.clone().add(point.surface.worldNormal))
              .sub(surfaceLocalPoint ?? localPoint)
              .normalize()
          : point.surface.worldNormal
        : undefined
      const surfaceNode = point.surface ? useScene.document.get(point.surface.hostId) : undefined
      const classifiedFace =
        point.surface && localNormal
          ? point.surface.descriptor.classifyFace?.(surfaceNode, [
              localNormal.x,
              localNormal.y,
              localNormal.z,
            ])
          : null
      const { origin, direction } = raycaster.current.ray
      const localRayOrigin = buildingMesh ? toLocal(origin.clone()) : origin.clone()
      const localRayDirection = buildingMesh
        ? toLocal(origin.clone().add(direction)).sub(localRayOrigin).normalize()
        : direction.clone()

      return {
        localFrameId: buildingMesh ? (buildingId ?? undefined) : undefined,
        position: [point.point.x, point.point.y, point.point.z],
        localPosition: [localPoint.x, localPoint.y, localPoint.z],
        localRay: {
          origin: [localRayOrigin.x, localRayOrigin.y, localRayOrigin.z],
          direction: [localRayDirection.x, localRayDirection.y, localRayDirection.z],
        },
        surfaceLocalPosition: surfaceLocalPoint
          ? [surfaceLocalPoint.x, surfaceLocalPoint.y, surfaceLocalPoint.z]
          : undefined,
        surfaceNormal: localNormal ? [localNormal.x, localNormal.y, localNormal.z] : undefined,
        surfaceObject: point.surface?.object,
        surfaceHit: point.surface
          ? {
              kind: point.surface.descriptor.kind,
              hostId: point.surface.hostId,
              face: classifiedFace?.face ?? 'unknown',
              levelId: useViewer.getState().selection.levelId ?? undefined,
              side: classifiedFace?.side,
            }
          : undefined,
        nativeEvent: nativeEvent as any, // Type compatibility with ThreeEvent
      }
    }
    const emit = (suffix: EventSuffix, nativeEvent: MouseEvent | PointerEvent) => {
      const payload = read(nativeEvent)
      if (!payload) {
        leave()
        if (suffix === 'click' || suffix === 'double-click') nativeEvent.preventDefault()
        return
      }
      lastEvent = payload
      if (!navigating(nativeEvent)) entered = true
      emitter.emit(`grid:${suffix}` as `grid:${EventSuffix}`, payload)
    }
    // Under a moving camera, moves are read as often as the grid's own are. Else nothing is, as the
    // grid hears nothing: not while it is navigated, nor beside the canvas.
    let cameraMove = { event: null as PointerEvent | null, at: Number.NEGATIVE_INFINITY }
    /** Whoever hears a move first asks for all. */
    const isCameraMoveRead = (event: PointerEvent) => {
      const at = performance.now()
      if (cameraMove.event !== event && at - cameraMove.at >= CAMERA_DRAG_MOVE_INTERVAL_MS)
        cameraMove = { event, at }
      return cameraMove.event === event
    }
    const readNow = (event: PointerEvent) => {
      if (!isOver(canvas, event)) return null
      if (event.type === 'pointermove' && useViewer.getState().cameraDragging)
        return isCameraMoveRead(event) ? read(event) : null
      return navigating(event) ? null : read(event)
    }
    reader = readNow

    let press: { x: number; y: number; blocked: boolean } | null = null
    let space = false
    const navigating = (e: MouseEvent) =>
      space || !!(e.buttons & 6) || useViewer.getState().cameraDragging
    const shiftReserved = (e: MouseEvent) =>
      e.shiftKey &&
      useInteractionScope.getState().scope.kind !== 'moving' &&
      (!!nodeRegistry.get(useEditor.getState().tool ?? '')?.placement ||
        placesOnSiteGround(useEditor.getState().tool))
    const track = (e: MouseEvent) => {
      if (
        press &&
        (navigating(e) ||
          shiftReserved(e) ||
          Math.hypot(e.clientX - press.x, e.clientY - press.y) > TUNING.press.placePx)
      )
        press.blocked = true
    }
    const handlePointerDown = (e: PointerEvent) => {
      press = {
        x: e.clientX,
        y: e.clientY,
        blocked: e.button !== 0 || navigating(e) || shiftReserved(e),
      }
      if (press.blocked) leave()
      if (navigating(e)) return
      if (e.button !== 0) return
      emit('pointerdown', e)
    }

    const handlePointerUp = (e: PointerEvent) => {
      track(e)
      if (navigating(e)) return
      if (e.button !== 0) return
      emit('pointerup', e)
    }

    const acceptsClick = (e: MouseEvent) => {
      track(e)
      if (press?.blocked || navigating(e) || shiftReserved(e) || e.button !== 0) {
        e.preventDefault()
        e.stopImmediatePropagation()
        leave()
        return false
      }
      return true
    }
    const handleClick = (e: PointerEvent) => {
      if (acceptsClick(e)) emit('click', e)
    }

    const handlePointerMove = (e: PointerEvent) => {
      track(e)
      // Moves keep tool cursor snapshots current, including wheel zoom during a tool gesture.
      if (useViewer.getState().cameraDragging) {
        if (!isCameraMoveRead(e)) return
      } else {
        cameraMove = { event: null, at: Number.NEGATIVE_INFINITY }
        if (navigating(e)) {
          leave()
          return
        }
      }
      timeSpan('pointer', () => emit('move', e))
      if (navigating(e)) leave()
      markGesturePointerMove()
    }

    const handleDoubleClick = (e: MouseEvent) => {
      if (acceptsClick(e)) emit('double-click', e)
    }

    const handleContextMenu = (e: MouseEvent) => {
      if (useViewer.getState().cameraDragging) return
      emit('context-menu', e)
    }

    const cancelPress = () => {
      if (press) press.blocked = true
      leave()
    }
    // A finger leaves as it is lifted, before its click: that ends its press, and does not undo it.
    const handlePointerLeave = (e: PointerEvent) => {
      if (e.pointerType !== 'touch') cancelPress()
    }
    const keyDown = (e: KeyboardEvent) => {
      if (e.code === 'Space') space = true
      if (space) cancelPress()
    }
    const keyUp = (e: KeyboardEvent) => {
      if (e.code === 'Space') space = false
    }
    const blur = () => {
      space = false
      cancelPress()
    }
    const stopViewer = useViewer.subscribe((state, previous) => {
      if (
        (state.cameraDragging && !previous.cameraDragging) ||
        state.levelMode !== previous.levelMode ||
        state.selection.levelId !== previous.selection.levelId
      )
        cancelPress()
    })
    const stopEditor = useEditor.subscribe((state, previous) => {
      if (visibleScene(state) !== visibleScene(previous)) cancelPress()
    })
    globalThis.window?.addEventListener('keydown', keyDown)
    globalThis.window?.addEventListener('keyup', keyUp)
    globalThis.window?.addEventListener('blur', blur)
    canvas.addEventListener('pointerleave', handlePointerLeave)
    canvas.addEventListener('pointercancel', cancelPress)
    // Capture remembers ownership before mesh listeners or camera controls consume the press.
    // Attach listeners to canvas
    canvas.addEventListener('pointerdown', handlePointerDown, true)
    canvas.addEventListener('pointerup', handlePointerUp)
    canvas.addEventListener('click', handleClick, true)
    canvas.addEventListener('pointermove', handlePointerMove)
    canvas.addEventListener('dblclick', handleDoubleClick)
    canvas.addEventListener('contextmenu', handleContextMenu)

    return () => {
      if (reader === readNow) reader = null
      stopMount()
      unsubscribe()
      stopViewer()
      stopEditor()
      globalThis.window?.removeEventListener('keydown', keyDown)
      globalThis.window?.removeEventListener('keyup', keyUp)
      globalThis.window?.removeEventListener('blur', blur)
      canvas.removeEventListener('pointerleave', handlePointerLeave)
      canvas.removeEventListener('pointercancel', cancelPress)
      canvas.removeEventListener('pointerdown', handlePointerDown, true)
      canvas.removeEventListener('pointerup', handlePointerUp)
      canvas.removeEventListener('click', handleClick, true)
      canvas.removeEventListener('pointermove', handlePointerMove)
      canvas.removeEventListener('dblclick', handleDoubleClick)
      canvas.removeEventListener('contextmenu', handleContextMenu)
    }
  }, [camera, gl, engine])
}
