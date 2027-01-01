import { afterAll, beforeAll, expect, test } from 'bun:test'
import { Box3, BoxGeometry, Color, Group, Mesh, Vector3 } from 'three'
import { cpuNode } from './__tests__/node-cpu'
import { backlight } from './backlit-pane'
import { daylightRooms, type RoomSceneInput } from './rooms'
import { daylightUniforms } from './runtime'
import { windowSky } from './sky'
import { windowAdaptation, windowGlare, windowInView } from './window-radiance'

const FLOOR = 3
const EMPTY: RoomSceneInput = {
  bounds: new Box3(new Vector3(0, FLOOR, 0), new Vector3(4, FLOOR + 2.7, 4)),
  levels: [{ y: FLOOR, building: 0 }],
  zones: [],
  covers: [],
  walls: [],
  openings: [],
  lamps: [],
  virtualLampsOn: false,
}

function box(w: number, h: number, d: number, x: number, y: number, z: number) {
  const mesh = new Mesh(new BoxGeometry(w, h, d))
  mesh.position.set(x, FLOOR + y, z)
  mesh.updateMatrixWorld(true)
  return mesh
}

/** A 4 × 4 m room on an upper floor, with a 1 × 1.2 m window in its west wall (x = 0, z 1.5…2.5). */
beforeAll(() => {
  const glass = new Mesh(new BoxGeometry(0.02, 1.2, 1))
  glass.userData.slotId = 'glass'
  const window = new Group().add(glass)
  window.position.set(-0.05, FLOOR + 1.5, 2)
  window.updateMatrixWorld(true)
  daylightRooms.build({
    ...EMPTY,
    zones: [
      {
        id: 'bathroom',
        levelIndex: 0,
        polygon: [
          [0, 0],
          [4, 0],
          [4, 4],
          [0, 4],
        ],
      },
    ],
    covers: [{ object: box(4.2, 0.2, 4.2, 2, 2.8, 2), kind: 'ceiling' }],
    walls: [
      box(4.2, 2.7, 0.1, 2, 1.35, -0.05),
      box(4.2, 2.7, 0.1, 2, 1.35, 4.05),
      box(0.1, 2.7, 4, 4.05, 1.35, 2),
      box(0.1, 0.9, 4, -0.05, 0.45, 2),
      box(0.1, 0.6, 4, -0.05, 2.4, 2),
      box(0.1, 1.2, 1.5, -0.05, 1.5, 0.75),
      box(0.1, 1.2, 1.5, -0.05, 1.5, 3.25),
    ].map((object) => ({ object, levelIndex: 0 })),
    openings: [{ object: window, kind: 'window', id: 'window' }],
  })
  const [sky, sun] = [new Color(0.2, 0.3, 0.5), new Color(1, 0.9, 0.8)]
  daylightRooms.updateSky(() => sky.clone(), new Vector3(0, 1, 0), sun, 3)
})
afterAll(() => {
  daylightUniforms.ultraCloseLight.value = 0
  windowSky.pane.value.setRGB(1, 1, 1)
  windowGlare.value = 0
  windowAdaptation.value = 0
  daylightUniforms.cameraOutside.value = 1
  daylightRooms.build(EMPTY)
})

test('a frosted pane glows from indoors with the light of the window it fills, and only then', () => {
  const glow = cpuNode(
    { position: 'vec3', normal: 'vec3', eye: 'vec3' },
    ({ position, normal, eye }) => backlight(position, normal, eye),
  )
  const window = daylightRooms.portals.find((portal) => portal.kind === 0)!
  const pane = { position: [-0.05, FLOOR + 1.5, 2], normal: [1, 0, 0], eye: [3, FLOOR + 1.6, 2] }
  expect(glow(pane)).toEqual([0, 0, 0])

  daylightUniforms.ultraCloseLight.value = 1
  const lit = glow(pane)
  const at = (daylightRooms['portalBase'] + daylightRooms.portals.indexOf(window) * 4 + 2) * 4
  const incoming = [...daylightRooms['data'].slice(at, at + 3)]
  expect(incoming[2]).toBeGreaterThan(0)
  incoming.forEach((channel, i) => {
    expect(lit[i]).toBeCloseTo(channel * daylightRooms.portalGain.value * 0.85, 5)
  })
  // A deep night's pane is tinted for a camera indoors.
  windowSky.pane.value.setRGB(1.8, 1.25, 0.42)
  expect(glow(pane)).toEqual(lit)
  daylightUniforms.cameraOutside.value = 0
  glow(pane).forEach((channel, i) => {
    expect(channel).toBeCloseTo(lit[i]! * [1.8, 1.25, 0.42][i]!, 5)
  })
  windowSky.pane.value.setRGB(1, 1, 1)
  // Under a high sun it glows brighter and warmer, until the eye adapts or from another room.
  windowGlare.value = 1
  windowInView.value = 1
  const sunlit = glow(pane).map((channel, i) => channel / lit[i]!)
  expect(sunlit[0]!).toBeGreaterThan(sunlit[1]!)
  expect(sunlit[1]!).toBeGreaterThan(sunlit[2]!)
  expect(sunlit[2]!).toBeGreaterThan(1)
  windowAdaptation.value = 1
  expect(glow(pane)).toEqual(lit)
  windowAdaptation.value = 0
  windowGlare.value = 0
  // Even over the whole pane, on either face of the glass.
  expect(glow({ ...pane, position: [-0.06, FLOOR + 1, 1.6] })).toEqual(lit)
  expect(glow({ ...pane, normal: [-1, 0, 0] })).toEqual(lit)
  // From the garden, and a shower screen standing in the room or along the window's wall.
  expect(glow({ ...pane, eye: [-3, FLOOR + 1.6, 2] })).toEqual([0, 0, 0])
  expect(glow({ ...pane, position: [1.5, FLOOR + 1.5, 2] })).toEqual([0, 0, 0])
  expect(glow({ ...pane, position: [0.1, FLOOR + 1.5, 3.2] })).toEqual([0, 0, 0])
})
