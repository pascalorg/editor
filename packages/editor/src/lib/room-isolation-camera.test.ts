import { afterEach, describe, expect, test } from 'bun:test'
import { type AnyNode, BuildingNode, LevelNode, sceneRegistry, ZoneNode } from '@pascal-app/core'
import { Group, OrthographicCamera, PerspectiveCamera, Vector3 } from 'three'
import {
  createRoomIsolationCameraSession,
  ROOM_ISOLATION_SMOOTH_TIME,
  type RoomIsolationCameraControl,
  type RoomIsolationCameraMode,
  roomIsolationWorldBounds,
} from './room-isolation-camera'

function makeRoomScene() {
  const building = BuildingNode.parse({ id: 'building_cam', children: ['level_cam0'] })
  const level = LevelNode.parse({
    id: 'level_cam0',
    parentId: building.id,
    level: 0,
    height: 3,
    children: ['zone_cam_a', 'zone_cam_b'],
  })
  const zoneA = ZoneNode.parse({
    id: 'zone_cam_a',
    parentId: level.id,
    name: 'Studio',
    polygon: [
      [0, 0],
      [6, 0],
      [6, 4],
      [0, 4],
    ],
  })
  const zoneB = ZoneNode.parse({
    id: 'zone_cam_b',
    parentId: level.id,
    name: 'Kitchen',
    polygon: [
      [10, 0],
      [14, 0],
      [14, 4],
      [10, 4],
    ],
  })
  return Object.fromEntries([building, level, zoneA, zoneB].map((n) => [n.id, n])) as Record<
    string,
    AnyNode
  >
}

function makeFakeControl(
  camera: PerspectiveCamera | OrthographicCamera,
  initialPos: [number, number, number],
  initialTarget: [number, number, number],
) {
  const position = new Vector3(...initialPos)
  const target = new Vector3(...initialTarget)
  const calls: Array<{
    kind: 'setLookAt' | 'zoomTo'
    pos?: [number, number, number]
    target?: [number, number, number]
    zoom?: number
    animate: boolean
  }> = []

  const control: RoomIsolationCameraControl = {
    camera,
    smoothTime: 0.25,
    minDistance: 0.5,
    maxDistance: 500,
    minZoom: 0.1,
    maxZoom: 200,
    getPosition(out) {
      return out.copy(position)
    },
    getTarget(out) {
      return out.copy(target)
    },
    setLookAt(px, py, pz, tx, ty, tz, animate = false) {
      position.set(px, py, pz)
      target.set(tx, ty, tz)
      calls.push({ kind: 'setLookAt', pos: [px, py, pz], target: [tx, ty, tz], animate })
    },
    zoomTo(zoom, animate = false) {
      camera.zoom = zoom
      calls.push({ kind: 'zoomTo', zoom, animate })
    },
  }
  return { control, position, target, calls }
}

afterEach(() => {
  sceneRegistry.nodes.delete('level_cam0')
  sceneRegistry.nodes.delete('zone_cam_a')
  sceneRegistry.nodes.delete('zone_cam_b')
})

describe('room isolation camera transitions', () => {
  test('bookmarks once on entry, preserves orbit heading, keeps original bookmark across room switch, and eases back on exit', () => {
    const nodes = makeRoomScene()
    const levelObj = new Group()
    levelObj.position.set(2, 1, 0)
    levelObj.updateMatrixWorld(true)
    sceneRegistry.nodes.set('level_cam0', levelObj)

    const boundsA = roomIsolationWorldBounds('zone_cam_a', nodes)
    expect(boundsA).not.toBeNull()
    expect(boundsA!.min.toArray()).toEqual([2, 1, 0])
    expect(boundsA!.max.toArray()).toEqual([8, 4, 4])

    let mode: RoomIsolationCameraMode = 'perspective'
    const session = createRoomIsolationCameraSession({
      getCameraMode: () => mode,
      setCameraMode: (m) => {
        mode = m
      },
    })
    const cam = new PerspectiveCamera(50, 16 / 9, 0.1, 1000)
    const { control, calls } = makeFakeControl(cam, [20, 15, 20], [5, 1, 5])
    const initialDir = new Vector3(20 - 5, 15 - 1, 20 - 5).normalize()

    // Enter zone_cam_a smoothly (~300 ms smoothTime).
    expect(
      session.onIsolationChange({
        zoneId: 'zone_cam_a',
        control,
        nodes,
        aspect: 16 / 9,
        isFirstPersonMode: false,
        animate: true,
      }),
    ).toBe('frame')
    expect(control.smoothTime).toBe(ROOM_ISOLATION_SMOOTH_TIME)
    const enterCall = calls.at(-1)!
    expect(enterCall.animate).toBe(true)
    expect(enterCall.target).toEqual([5, 2.5, 2])
    const framedDir = new Vector3(...enterCall.pos!)
      .sub(new Vector3(...enterCall.target!))
      .normalize()
    expect(framedDir.dot(initialDir)).toBeGreaterThan(0.999)

    // Rest restores smoothTime.
    session.onRest(control)
    expect(control.smoothTime).toBe(0.25)

    // Switch directly to zone_cam_b: must NOT overwrite the pre-isolation bookmark!
    expect(
      session.onIsolationChange({
        zoneId: 'zone_cam_b',
        control,
        nodes,
        aspect: 16 / 9,
        isFirstPersonMode: false,
        animate: true,
      }),
    ).toBe('frame')
    expect(session.getState().restore?.position.toArray()).toEqual([20, 15, 20])
    expect(session.getState().restore?.target.toArray()).toEqual([5, 1, 5])

    // Exit isolation: eases back to original pre-isolation bookmark.
    expect(
      session.onIsolationChange({
        zoneId: null,
        control,
        nodes,
        aspect: 16 / 9,
        isFirstPersonMode: false,
        animate: true,
      }),
    ).toBe('return')
    const exitCall = calls.at(-1)!
    expect(exitCall.animate).toBe(true)
    expect(exitCall.pos).toEqual([20, 15, 20])
    expect(exitCall.target).toEqual([5, 1, 5])
    expect(session.getState().returning?.position.toArray()).toEqual([20, 15, 20])

    // Rapid re-entry before return finishes reuses the original bookmark (not mid-flight pose).
    control.setLookAt(10, 8, 10, 4, 2, 2, false)
    expect(
      session.onIsolationChange({
        zoneId: 'zone_cam_a',
        control,
        nodes,
        aspect: 16 / 9,
        isFirstPersonMode: false,
        animate: true,
      }),
    ).toBe('frame')
    expect(session.getState().restore?.position.toArray()).toEqual([20, 15, 20])
    expect(session.getState().restore?.target.toArray()).toEqual([5, 1, 5])
  })

  test('snaps instantly when reduced-motion is active (animate=false) without altering smoothTime', () => {
    const nodes = makeRoomScene()
    sceneRegistry.nodes.set('level_cam0', new Group())

    const session = createRoomIsolationCameraSession({
      getCameraMode: () => 'perspective',
      setCameraMode: () => {},
    })
    const cam = new PerspectiveCamera(50, 16 / 9, 0.1, 1000)
    const { control, calls } = makeFakeControl(cam, [12, 10, 12], [0, 0, 0])

    session.onIsolationChange({
      zoneId: 'zone_cam_a',
      control,
      nodes,
      aspect: 16 / 9,
      isFirstPersonMode: false,
      animate: false,
    })
    expect(control.smoothTime).toBe(0.25)
    expect(calls.at(-1)!.animate).toBe(false)

    session.onIsolationChange({
      zoneId: null,
      control,
      nodes,
      aspect: 16 / 9,
      isFirstPersonMode: false,
      animate: false,
    })
    expect(calls.at(-1)!.animate).toBe(false)
    expect(calls.at(-1)!.pos).toEqual([12, 10, 12])
  })

  test('handles delayed mount in onFrame, projection restoration on exit, and orthographic zoom', () => {
    const nodes = makeRoomScene()
    let mode: RoomIsolationCameraMode = 'orthographic'
    const session = createRoomIsolationCameraSession({
      getCameraMode: () => mode,
      setCameraMode: (m) => {
        mode = m
      },
    })
    const ortho = new OrthographicCamera(-10, 10, 10, -10, 0.1, 500)
    ortho.zoom = 12
    const { control: orthoControl, calls: orthoCalls } = makeFakeControl(
      ortho,
      [15, 15, 15],
      [3, 0, 2],
    )

    // Level not mounted yet -> defers framing until object mounts.
    expect(
      session.onIsolationChange({
        zoneId: 'zone_cam_a',
        control: orthoControl,
        nodes,
        aspect: 16 / 9,
        isFirstPersonMode: false,
        animate: true,
      }),
    ).toBe('defer-frame')
    expect(orthoCalls).toHaveLength(0)

    // Mount level and tick onFrame -> frames immediately and adjusts ortho zoom.
    sceneRegistry.nodes.set('level_cam0', new Group())
    expect(
      session.onFrame({
        control: orthoControl,
        isolatedZoneId: 'zone_cam_a',
        nodes,
        aspect: 16 / 9,
        isFirstPersonMode: false,
        animate: true,
      }),
    ).toBe(true)
    expect(orthoCalls.some((c) => c.kind === 'zoomTo')).toBe(true)
    expect(ortho.zoom).not.toBe(12)

    // User toggles to perspective while isolated, then exits: triggers projection switch back to
    // orthographic and applies bookmarked pose + zoom once orthographic controls mount.
    mode = 'perspective'
    const persp = new PerspectiveCamera(50, 16 / 9, 0.1, 1000)
    const { control: perspControl } = makeFakeControl(persp, [5, 5, 5], [3, 1, 2])
    expect(
      session.onIsolationChange({
        zoneId: null,
        control: perspControl,
        nodes,
        aspect: 16 / 9,
        isFirstPersonMode: false,
        animate: true,
      }),
    ).toBe('switch-projection')
    expect(mode as RoomIsolationCameraMode).toBe('orthographic')

    // Once orthographic camera mounts, onFrame completes the return including original zoom=12.
    expect(
      session.onFrame({
        control: orthoControl,
        isolatedZoneId: null,
        nodes,
        aspect: 16 / 9,
        isFirstPersonMode: false,
        animate: true,
      }),
    ).toBe(true)
    expect(ortho.zoom).toBe(12)
    expect(orthoCalls.at(-1)!.pos).toEqual([15, 15, 15])
  })
})
