import * as THREE from 'three'
import * as TSL from 'three/tsl'
import { daylightUniforms } from '../../../lib/daylight/runtime'
import {
  type AttachedPlanarMirror,
  createPlanarMirrorMaterial,
} from '../../../lib/daylight/ultra-planar-mirror'
import { findCarDoor } from './car-door'
import { type DrivingState, SEAT_LEFT, SEATED_EYE_HEIGHT } from './driving-physics'
import type { Windshield } from './windshield-rain'

const V = (x = 0, y = 0, z = 0) => new THREE.Vector3(x, y, z)
const { clamp, degToRad } = THREE.MathUtils

/**
 * The cabin modelled in the Tesla Roadster, in the car's frame: metres, on the ground, -Z ahead. Its
 * yoke is a part of its own, and tells the model apart from a car that is only a body.
 */
export const ROADSTER = {
  yoke: V(-0.4, 0.7, -0.345),
  /** The eyes, from the middle of the car: 0.45 m behind the yoke. */
  seatAhead: -0.105,
  /** Fitted to the vertices of its glass, within 6 mm, and laid 5 mm over it. */
  windshield: {
    rake: degToRad(19.66),
    length: 1.035,
    cowl: { y: 0.772, z: -1.213, halfWidth: 0.52 },
    headerHalfWidth: 0.5,
    wrap: 0.253,
    crown: 0.0286,
    header: { wrap: 0.04, drop: 0.078 },
    /** The surface that its glass was modelled on, and the panes to 6 mm from their edges. */
    canopy: {
      sections: [
        [-1.02, 0.565, 0.742, 0.768],
        [-0.86, 0.665, 0.755, 0.846],
        [-0.55, 0.742, 0.772, 0.992],
        [-0.25, 0.764, 0.784, 1.106],
        [0, 0.764, 0.794, 1.16],
        [0.2, 0.757, 0.802, 1.175],
        [0.45, 0.738, 0.814, 1.164],
        [0.8, 0.692, 0.826, 1.112],
      ],
      door: [
        [-0.795, 0.064, 0.074],
        [-0.785, 0.06, 0.096],
        [-0.75, 0.058, 0.176],
        [-0.735, 0.058, 0.198],
        [-0.7, 0.058, 0.226],
        [-0.4, 0.054, 0.392],
        [-0.38, 0.054, 0.4],
        [0, 0.052, 0.48],
        [0.2, 0.052, 0.484],
        [0.22, 0.052, 0.478],
        [0.25, 0.052, 0.452],
        [0.29, 0.052, 0.396],
        [0.3, 0.052, 0.37],
        [0.36, 0.054, 0.122],
        [0.37, 0.062, 0.082],
      ],
      roof: [
        [-0.155, 0.606, 0.68],
        [-0.15, 0.6, 0.786],
        [-0.14, 0.596, 0.984],
        [0.2, 0.598, 0.984],
        [0.23, 0.604, 0.984],
        [0.24, 0.626, 0.984],
        [0.25, 0.856, 0.984],
        [0.255, 0.975, 0.984],
      ],
    },
  } satisfies Windshield,
  /** The two small screens behind the yoke: the middle of their glass and the way it faces. */
  speed: { at: [-0.5495, 0.803, -0.4515], yaw: 0.384, size: [0.122, 0.0595] },
  power: { at: [-0.2505, 0.803, -0.4515], yaw: -0.384, size: [0.122, 0.0595] },
  /**
   * The faces of its mirrors, from the vertices of its model: `look` is the way the glass faces, and
   * `shows` the way that the driver looks in it. They are parts of one mesh with the rest of the
   * chrome, so real mirrors are laid over them, to their very outline.
   */
  mirrors: [
    { name: 'rearview', at: [0, 1.0519, -0.3034], look: [-0.1, -0.12, 1], shows: [0.05, -0.07, 1] },
    {
      name: 'wing-left',
      at: [-0.9, 0.905, -0.5347],
      look: [0.347, 0, 1],
      shows: [-0.16, -0.05, 1],
    },
    { name: 'wing-right', at: [0.9, 0.905, -0.5347], look: [-0.347, 0, 1], shows: [0.2, -0.05, 1] },
  ],
} as const

export type CarInterior = {
  yoke: THREE.Object3D
  seatAhead: number
  windshield: Windshield
  /** The live screens, in the car's frame. */
  screens: THREE.Group
  steer: (angle: number) => void
  /** Swings the driver's door, 0 shut to 1 wide open. Nothing on a model that has it welded shut. */
  setDoorOpen: (amount: number) => void
  draw: (state: DrivingState, load: number) => void
  dispose: () => void
}

/** Of the screen's own resolution, for what is seen in a mirror. */
const MIRROR_SCALE = 0.38
/** Sub-texel tent blur radius on car mirrors to smooth jagged edges under DRS. */
const MIRROR_SOFTEN = 1.15

const [PALE, DIM, ACCENT] = ['#d9f3f5', '#3b474c', '#f3a58d'] as const
const FONT = 'system-ui, sans-serif'

type Paint = (pen: CanvasRenderingContext2D, state: DrivingState, load: number) => void

/** Speed, gear and power, laid out like the picture that the model has there. */
const paintSpeed: Paint = (pen, { speed, gear, phase }, load) => {
  pen.textAlign = 'center'
  pen.fillStyle = PALE
  pen.font = `400 150px ${FONT}`
  pen.fillText(String(Math.round(Math.abs(speed) * 3.6)), 146, 158)
  pen.font = `400 34px ${FONT}`
  pen.fillText(phase === 'auto-arriving' ? 'AUTO' : 'km/h', 146, 208)
  pen.font = `600 36px ${FONT}`
  for (const [i, letter] of ['P', 'R', 'N', 'D'].entries()) {
    pen.fillStyle = letter === gear ? ACCENT : DIM
    pen.fillText(letter, 318 + i * 44, 66)
  }
  const lit = Math.round(Math.abs(load) * 10)
  for (let i = 0; i < 10; i++) {
    const height = 20 + i * 9
    pen.fillStyle = i >= lit ? DIM : load < 0 ? '#7cf0b4' : i > 7 ? ACCENT : PALE
    pen.fillRect(292 + i * 18, 206 - height, 12, height)
  }
}

/** Where the car's weight goes, and what its motors give or take back. */
const paintPower: Paint = (pen, { speed, yawRate }, load) => {
  const side = clamp((speed * yawRate) / 9.81, -1, 1)
  const pull = Math.hypot(side, load * 0.95)
  pen.strokeStyle = PALE
  pen.lineWidth = 5
  pen.beginPath()
  for (const radius of [78, 40]) {
    pen.moveTo(140 + radius, 124)
    pen.arc(140, 124, radius, 0, Math.PI * 2)
  }
  pen.moveTo(40, 124)
  pen.lineTo(240, 124)
  pen.moveTo(140, 24)
  pen.lineTo(140, 224)
  pen.stroke()
  pen.fillStyle = ACCENT
  pen.beginPath()
  pen.arc(140 + side * 78, 124 + load * 74, 13, 0, Math.PI * 2)
  pen.fill()
  pen.fillStyle = PALE
  pen.textAlign = 'center'
  pen.font = `400 40px ${FONT}`
  pen.fillText(`G ${pull.toFixed(2)}`, 380, 84)
  pen.fillText(`kW ${Math.round((load * Math.abs(speed) * 40) / 10) * 10}`, 380, 142)
  pen.font = `500 34px ${FONT}`
  pen.fillText('TRACK', 380, 200)
}

function createScreen({ at, yaw, size }: typeof ROADSTER.speed | typeof ROADSTER.power) {
  const canvas = Object.assign(document.createElement('canvas'), { width: 512, height: 250 })
  const pen = canvas.getContext('2d')
  const texture = new THREE.CanvasTexture(canvas)
  texture.colorSpace = THREE.SRGBColorSpace
  texture.anisotropy = 8
  const material = new THREE.MeshBasicMaterial({ map: texture })
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(size[0], size[1]), material)
  mesh.position.fromArray(at)
  mesh.rotation.set(-0.07, yaw, 0, 'YXZ')
  mesh.translateZ(0.003)
  mesh.raycast = () => {}
  let shown = ''
  return {
    mesh,
    draw(paint: Paint, state: DrivingState, load: number) {
      // As bright as the lit screens of the model beside it, at any exposure.
      material.color.setScalar(3.2 * daylightUniforms.emitterExpInv.value)
      const { speed, yawRate, gear, phase } = state
      const drawn = [speed * 3.6, load * 20, yawRate * speed * 5].map(Math.round)
      const key = [...drawn, gear, phase].join()
      if (key === shown || !pen) return
      shown = key
      pen.fillStyle = '#050608'
      pen.fillRect(0, 0, canvas.width, canvas.height)
      paint(pen, state, load)
      texture.needsUpdate = true
    },
    dispose() {
      for (const part of [mesh.geometry, material, texture]) part.dispose()
    },
  }
}

export function isWithin(root: THREE.Object3D, part: THREE.Object3D) {
  let at: THREE.Object3D | null = part
  while (at && at !== root) at = at.parent
  return at === root
}

/** The outline of a mirror of the model, a hair inside of its rim, in the plane of its glass. */
export function mirrorOutline(name: (typeof ROADSTER.mirrors)[number]['name']) {
  const round = (c: number) => Math.sign(c) * Math.abs(c) ** 0.72
  return Array.from({ length: 56 }, (_, i) => {
    const [c, s] = [Math.cos((i / 28) * Math.PI), Math.sin((i / 28) * Math.PI)]
    if (name === 'rearview') {
      const corner = 0.0165
      return new THREE.Vector2(
        Math.sign(c) * (0.1083 - corner) + corner * c,
        Math.sign(s) * (0.0225 - corner) + corner * s,
      )
    }
    const side = name === 'wing-left' ? -1 : 1
    const across = 0.0745 * round(c)
    return new THREE.Vector2(side * across, 0.0322 * round(s) * (1 + 0.22 * round(c)) + 0.01 * c)
  })
}

function createMirrorPane(spec: (typeof ROADSTER.mirrors)[number], turn: number, planar: boolean) {
  const at = V(...spec.at)
  const face = V(...spec.look).normalize()
  const right = V(0, 1, 0).cross(face).normalize()
  const facing = new THREE.Matrix4().makeBasis(right, V().crossVectors(face, right), face)
  const outline = mirrorOutline(spec.name)
  const wound = THREE.ShapeUtils.isClockWise(outline) ? outline.reverse() : outline
  const geometry = new THREE.ShapeGeometry(new THREE.Shape(wound))
  const base = new THREE.MeshPhysicalMaterial({
    color: 0xe6eff8,
    metalness: 1,
    roughness: 0.015,
    clearcoat: 1,
    clearcoatRoughness: 0.01,
    envMapIntensity: 1.5,
  })
  const mesh: THREE.Mesh<THREE.BufferGeometry, THREE.Material> = new THREE.Mesh(geometry, base)
  mesh.name = `driving-mirror-${spec.name}`
  mesh.quaternion.setFromRotationMatrix(facing)
  mesh.position.copy(at).addScaledVector(face, 0.0015)
  mesh.raycast = () => {}
  let attached: AttachedPlanarMirror | null = null
  if (planar) {
    // Like the glass of a real mirror, which its driver turns inside of a fixed housing: halfway
    // between the way to the eyes and what they should see.
    const eye = V(-SEAT_LEFT, SEATED_EYE_HEIGHT, -ROADSTER.seatAhead).sub(at).normalize()
    const aim = eye.add(V(...spec.shows).normalize()).normalize()
    const localNormal = aim.applyQuaternion(mesh.quaternion.clone().invert())
    // The reflection starts at the middle of the mesh's box. A point that no triangle uses brings
    // that ahead of the housing, whose edge would otherwise stand in the turned glass's way.
    const { position } = geometry.attributes as Record<string, THREE.BufferAttribute>
    const clear = 0.004 + 2 * 0.11 * Math.hypot(localNormal.x, localNormal.y)
    const points = [...(position!.array as Float32Array), 0, 0, clear]
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(points, 3))
    for (const [name, value] of [
      ['normal', [0, 0, 1]],
      ['uv', [0, 0]],
    ] as const) {
      const { array, itemSize } = geometry.getAttribute(name) as THREE.BufferAttribute
      const grown = new THREE.Float32BufferAttribute([...array, ...value], itemSize)
      geometry.setAttribute(name, grown)
    }
    geometry.computeBoundingBox()
    attached = createPlanarMirrorMaterial({
      source: base,
      mesh,
      localNormal,
      tint: new THREE.Color('#e6f0fa'),
      reflectivity: 0.96,
      // The whole scene once more for a glass of a hand's size: never two of them in one frame.
      maxResolutionScale: MIRROR_SCALE,
      updateStride: ROADSTER.mirrors.length,
      updatePhase: turn,
      soften: MIRROR_SOFTEN,
    })
    mesh.material = attached.material
  }
  return {
    mesh,
    dispose() {
      attached?.dispose()
      geometry.dispose()
      base.dispose()
    },
  }
}

type N = any
const { diffuseColor, float, normalWorld, positionWorld, uniform, vec3, vec4 } = TSL as N

/** What lights the cabin at night: where, facing where, in display brightness, and how wide. */
const GLOWS = [
  // The screen in the middle, and the two behind the yoke.
  { at: [0, 0.752, -0.47], look: [-0.1, 0.2, 1], light: [0.06, 0.078, 0.086], size: 0.13 },
  { at: [-0.5495, 0.803, -0.445], look: [0.3, 0.05, 1], light: [0.017, 0.021, 0.023], size: 0.05 },
  { at: [-0.2505, 0.803, -0.445], look: [-0.3, 0.05, 1], light: [0.017, 0.021, 0.023], size: 0.05 },
  // The amber line under the dashboard, and the wells for the feet that it shines into.
  { at: [-0.42, 0.66, -0.56], look: [0, -0.5, 1], light: [0.075, 0.038, 0.014], size: 0.2 },
  { at: [0.42, 0.66, -0.56], look: [0, -0.5, 1], light: [0.075, 0.038, 0.014], size: 0.2 },
] as const
/** What the cabin is covered in. Its lines of light and its screens have a brightness of their own. */
const LIT = /^(alcantara|carbon|nappa|caliper|chassis|chrome)$/
const OWN_LIGHT: Record<string, number> = { screen_ui: 0.55, ambient_led: 0.75 }

/**
 * The light of its screens on the cabin of one driven car. A lamp of three's would do, but one that
 * joins the scene compiles every surface of it again: this is worked out in copies of the car's own
 * materials, which the scene shares, and which `restore` puts back.
 */
function lightCabin(car: THREE.Object3D) {
  const toCar = uniform(new THREE.Matrix4())
  const at = toCar.mul(vec4(positionWorld, 1)).xyz.toVar()
  const facing = toCar.mul(vec4(normalWorld, 0)).xyz.normalize().toVar()
  let light: N = vec3(0)
  for (const glow of GLOWS) {
    const way = vec3(...glow.at)
      .sub(at)
      .toVar()
    const far = way.length().max(0.02).toVar()
    const to = way.div(far).toVar()
    const sent = to.negate().dot(
      vec3(
        ...V(...glow.look)
          .normalize()
          .toArray(),
      ),
    )
    // Wrapped: each of them is a panel or a line, not a point.
    const caught = facing.dot(to).mul(0.8).add(0.2).max(0).mul(sent.mul(0.7).add(0.3).max(0))
    const spread = far.mul(far).add(glow.size * glow.size)
    light = light.add(
      vec3(...glow.light)
        .mul(caught)
        .div(spread),
    )
  }
  // Only the cabin: the same carbon and chrome are on the outside of the car.
  const inside = float(0.8).sub(at.x.abs()).mul(18).clamp()
  const within = inside.mul(at.z.add(0.95).mul(8).clamp()).mul(at.z.oneMinus().mul(4).clamp())
  const night = daylightUniforms.lampLevel.mul(daylightUniforms.emitterExpInv)
  // Black leather gives back a twentieth of its light: it still has a sheen to show.
  const glow = light.mul(within).mul(night).mul(diffuseColor.rgb.mul(1.6).add(0.045))

  const copies = new Map<THREE.Material, THREE.Material>()
  const swapped: [THREE.Mesh, THREE.Material, THREE.Material][] = []
  const lines: [THREE.MeshStandardMaterial, number][] = []
  car.traverse((object) => {
    const mesh = object as THREE.Mesh
    const material = mesh.material as THREE.MeshStandardMaterial & { emissiveNode?: N }
    if (!mesh.isMesh || Array.isArray(material)) return
    const slot = String(mesh.userData.slotId ?? material.name.replace(/^slot_/, ''))
    const brightness = OWN_LIGHT[slot]
    if (!brightness && !LIT.test(slot)) return
    let copy = copies.get(material) as typeof material | undefined
    if (!copy) {
      copy = material.clone()
      copy.name = material.name
      copies.set(material, copy)
      if (brightness) lines.push([copy, brightness])
      else copy.emissiveNode = (material.emissiveNode ?? TSL.materialEmissive).add(glow)
    }
    mesh.material = copy
    swapped.push([mesh, material, copy])
  })
  return {
    update(frame: THREE.Object3D) {
      toCar.value.copy(frame.matrixWorld).invert()
      // Authored for noon, they burnt out to white at midnight. Like any screen, they dim for it.
      const { emitterExpInv, lampLevel } = daylightUniforms
      const level = (4.5 - 3.5 * lampLevel.value) * emitterExpInv.value
      for (const [line, brightness] of lines) line.emissiveIntensity = brightness * level
    },
    restore() {
      for (const [mesh, material, copy] of swapped)
        if (mesh.material === copy) mesh.material = material
      for (const copy of copies.values()) copy.dispose()
    },
  }
}

/**
 * The interior of the driven car, or null for a car that has none to sit in. `frame` has the car's
 * pose, and the car is where that says.
 */
export function openInterior(
  car: THREE.Object3D,
  frame: THREE.Object3D,
  planarMirrors = false,
): CarInterior | null {
  let found: THREE.Object3D | undefined
  car.updateWorldMatrix(true, true)
  car.traverse((object) => {
    if (object.userData.pascal?.part === 'yoke') found = object
  })
  const yoke = found
  if (!yoke) return null
  const at = frame.worldToLocal(yoke.getWorldPosition(V()))
  if (at.distanceTo(ROADSTER.yoke) > 0.03) return null

  const rest = yoke.quaternion.clone()
  const turn = new THREE.Quaternion()
  // Its axis runs down the column, away from the driver.
  const axis = V(0, 0, -1)
  function steer(angle: number) {
    yoke!.quaternion.copy(rest).multiply(turn.setFromAxisAngle(axis, angle))
    yoke!.updateMatrix()
    yoke!.updateMatrixWorld(true)
  }
  const [speed, power] = [createScreen(ROADSTER.speed), createScreen(ROADSTER.power)]
  const mirrors = ROADSTER.mirrors.map((spec, turn) => createMirrorPane(spec, turn, planarMirrors))
  const screens = new THREE.Group()
  screens.name = 'driving-screens'
  screens.add(speed.mesh, power.mesh, ...mirrors.map((m) => m.mesh))
  const cabin = lightCabin(car)
  // The left mirror is screwed to the door.
  const wing = mirrors.map(({ mesh }) => mesh).filter(({ name }) => name.endsWith('wing-left'))
  const door = findCarDoor(car, frame, wing)
  const setDoorOpen = (amount: number) => door?.set(amount)
  const { canopy } = ROADSTER.windshield
  return {
    yoke,
    seatAhead: ROADSTER.seatAhead,
    windshield: { ...ROADSTER.windshield, canopy: { ...canopy, hinge: door?.hinge } },
    screens,
    steer,
    setDoorOpen,
    draw(state, load) {
      cabin.update(frame)
      speed.draw(paintSpeed, state, load)
      power.draw(paintPower, state, load)
    },
    dispose() {
      steer(0)
      setDoorOpen(0)
      cabin.restore()
      screens.removeFromParent()
      for (const screen of [speed, power]) screen.dispose()
      for (const mirror of mirrors) mirror.dispose()
    },
  }
}
