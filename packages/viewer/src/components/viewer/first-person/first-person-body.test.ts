import { afterEach, describe, expect, test } from 'bun:test'
import * as THREE from 'three'
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js'
import { applyShadowOnly, clearShadowOnly } from '../../../lib/shadow-only'
import {
  createFirstPersonBodyRig,
  FIRST_PERSON_YOKE,
  type FirstPersonBodyRig,
  type FirstPersonBodyUpdate,
} from './first-person-body'
import { createPedalSignals, openPedals, PEDALS, ROADSTER_FLOOR } from './first-person-feet'

const DT = 1 / 60
const DEG = Math.PI / 180
const rigs: FirstPersonBodyRig[] = []

afterEach(() => {
  for (const rig of rigs.splice(0)) rig.dispose()
})

function setup() {
  const rig = createFirstPersonBodyRig()
  rigs.push(rig)
  const state: FirstPersonBodyUpdate = {
    eyePos: new THREE.Vector3(3, 2.65, -4),
    groundY: 1,
    cameraYaw: 0,
    cameraPitch: 0,
    speed: 0,
    stridePhase: 0,
    dt: DT,
    mode: 'walk',
  }
  const update = (change: Partial<FirstPersonBodyUpdate> = {}) => {
    rig.update(Object.assign(state, change))
    rig.root.updateMatrixWorld(true)
  }
  const walk = (seconds: number, speed: number, each?: () => void) => {
    for (let t = 0; t < seconds; t += DT) {
      state.stridePhase += speed * DT
      state.eyePos.x -= Math.sin(state.cameraYaw) * speed * DT
      state.eyePos.z -= Math.cos(state.cameraYaw) * speed * DT
      update({ speed })
      each?.()
    }
  }
  return { rig, state, update, walk }
}

const meshesOf = (rig: FirstPersonBodyRig) =>
  rig.root.children.filter(
    (child): child is THREE.SkinnedMesh => child instanceof THREE.SkinnedMesh,
  )
const meshOf = (rig: FirstPersonBodyRig, name: string) =>
  meshesOf(rig).find((mesh) => mesh.name === `first-person-body-${name}`)!

function vertices(mesh: THREE.SkinnedMesh) {
  const { position, skinIndex, skinWeight } = mesh.geometry.attributes
  const bones = mesh.skeleton.bones.map((bone, i) =>
    new THREE.Matrix4().multiplyMatrices(bone.matrixWorld, mesh.skeleton.boneInverses[i]!),
  )
  const [rest, share] = [new THREE.Vector3(), new THREE.Vector3()]
  return Array.from({ length: position!.count }, (_, i) => {
    rest.fromBufferAttribute(position!, i)
    const out = rest.clone().applyMatrix4(bones[skinIndex!.getX(i)]!)
    const next = skinWeight!.getY(i)
    return next ? out.lerp(share.copy(rest).applyMatrix4(bones[skinIndex!.getY(i)]!), next) : out
  })
}
const lowest = (rig: FirstPersonBodyRig) =>
  Math.min(...vertices(meshOf(rig, 'sole')).map((point) => point.y))

/** The joints of one side (0 right, 1 left), by their place in the skeleton. */
function joints(rig: FirstPersonBodyRig, side: number) {
  const { bones } = meshesOf(rig)[0]!.skeleton
  const at = (index: number) => bones[1 + side * 21 + index]!
  return { foot: at(2), toe: at(3), hand: at(6) }
}
const worldOf = (object: THREE.Object3D) => object.getWorldPosition(new THREE.Vector3())

/** Where the hand holds the yoke: a point fixed in the palm. */
const gripOf = (rig: FirstPersonBodyRig, side: number) =>
  joints(rig, side).hand.localToWorld(new THREE.Vector3(side ? 0.031 : -0.031, -0.084, 0))

function yokeGrip(center: THREE.Vector3, yaw: number, steer: number, side: number) {
  const turn = new THREE.Quaternion()
    .setFromEuler(new THREE.Euler(-FIRST_PERSON_YOKE.tilt, yaw, 0, 'YXZ'))
    .multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), steer))
  const across = side ? -FIRST_PERSON_YOKE.gripX : FIRST_PERSON_YOKE.gripX
  return new THREE.Vector3(across, 0, 0).applyQuaternion(turn).add(center)
}

const nearest = (rig: FirstPersonBodyRig, { eyePos }: FirstPersonBodyUpdate) =>
  Math.min(...meshesOf(rig).flatMap((mesh) => vertices(mesh).map((p) => p.distanceTo(eyePos))))

/** Radians from the horizon down to the highest point ahead of the eye. */
function clearance(rig: FirstPersonBodyRig, { eyePos, cameraYaw }: FirstPersonBodyUpdate) {
  const ahead = new THREE.Vector3(-Math.sin(cameraYaw), 0, -Math.cos(cameraYaw))
  let least = Math.PI / 2
  for (const mesh of meshesOf(rig))
    for (const point of vertices(mesh)) {
      const depth = point.sub(eyePos).dot(ahead)
      if (depth > 0) least = Math.min(least, Math.atan2(-point.y, depth))
    }
  return least
}

describe('first-person body', () => {
  test('every mesh is unshadowed, unculled, unpickable and wound outward', () => {
    const { rig, update } = setup()
    update()
    const meshes = meshesOf(rig)
    expect(meshes.length).toBeGreaterThan(0)
    const hits = new THREE.Raycaster(
      new THREE.Vector3(3, 9, -3.9),
      new THREE.Vector3(0, -1, 0),
    ).intersectObject(rig.root, true)
    expect(hits).toHaveLength(0)
    for (const mesh of meshes) {
      expect([mesh.castShadow, mesh.receiveShadow, mesh.frustumCulled]).toEqual([
        false,
        true,
        false,
      ])
      // A closed form wound outward encloses a positive volume, on the mirrored side too.
      const { index, attributes } = mesh.geometry
      const at = (i: number) =>
        new THREE.Vector3().fromBufferAttribute(attributes.position!, index!.getX(i))
      const [volume, facing] = [
        [0, 0],
        [0, 0],
      ]
      for (let i = 0; i < index!.count; i += 3) {
        const [a, b, c] = [at(i), at(i + 1), at(i + 2)]
        const left = attributes.skinIndex!.getX(index!.getX(i)) > 21 ? 1 : 0
        volume[left]! += a.dot(b.clone().cross(c)) / 6
        const normal = new THREE.Vector3().fromBufferAttribute(attributes.normal!, index!.getX(i))
        facing[left]! += Math.sign(b.sub(a).cross(c.sub(a)).dot(normal))
      }
      for (const side of [0, 1]) if (facing[side]) expect(facing[side]).toBeGreaterThan(0)
      expect(volume[0]! + volume[1]!).toBeGreaterThan(0)
    }
  })

  test('stands on the floor it is given', () => {
    const { rig, state, update } = setup()
    for (const groundY of [1, -2.4]) {
      state.eyePos.y = groundY + 1.65
      update({ groundY })
      expect(lowest(rig)).toBeCloseTo(groundY, 4)
      for (const side of [0, 1]) expect(worldOf(joints(rig, side).toe).y).toBeCloseTo(groundY, 4)
    }
    // Crouched, the knees fold and the soles stay where they are.
    state.eyePos.y = state.groundY + 1.3
    update()
    expect(lowest(rig)).toBeCloseTo(state.groundY, 4)
  })

  test('stays in world space under a car that is turned, pitched and far away', () => {
    const { rig, state, update } = setup()
    update()
    const free = meshesOf(rig)[0]!.skeleton.bones.map(worldOf)
    const car = new THREE.Group().add(rig.root)
    car.position.set(-12, 0.4, 7)
    car.rotation.set(0.04, 2, -0.03)
    for (let i = 0; i < 3; i++) update({ dt: 0 })
    const carried = meshesOf(rig)[0]!.skeleton.bones.map(worldOf)
    for (const [i, at] of carried.entries()) expect(at.distanceTo(free[i]!)).toBeLessThan(1e-6)
    expect(lowest(rig)).toBeCloseTo(state.groundY, 4)
  })

  test('walks and runs without sinking, skating or lifting both feet at a walk', () => {
    for (const speed of [1.2, 2, 5]) {
      const { rig, state, walk } = setup()
      walk(1.5, speed)
      const last = [0, 1].map((side) => worldOf(joints(rig, side).toe))
      const steps: number[] = []
      let sunk = 0
      let apex = 0
      let skate = 0
      walk(2, speed, () => {
        sunk = Math.min(sunk, lowest(rig) - state.groundY)
        for (const side of [0, 1]) {
          const toe = worldOf(joints(rig, side).toe)
          const down = toe.y - state.groundY < 1e-3 && last[side]!.y - state.groundY < 1e-3
          if (down)
            skate = Math.max(skate, Math.hypot(toe.x - last[side]!.x, toe.z - last[side]!.z))
          if (down && steps.at(-1) !== side) steps.push(side)
          apex = Math.max(apex, toe.y - state.groundY)
          last[side] = toe
        }
      })
      expect(sunk).toBeGreaterThan(-0.002)
      // The body covers `speed / 60` in the same frame.
      expect(skate).toBeLessThan(speed * DT * 0.12)
      expect(apex).toBeGreaterThan(0.05)
      expect(steps.length).toBeGreaterThan(3)
      for (let i = 1; i < steps.length; i++) expect(steps[i]).toBe(1 - steps[i - 1]!)
    }
  })

  test('swings each arm with the opposite leg and settles when it stops', () => {
    const { rig, state, update, walk } = setup()
    walk(1.5, 2)
    let together = 0
    walk(2, 2, () => {
      const z = (side: number, joint: 'hand' | 'foot') => worldOf(joints(rig, side)[joint]).z
      together += (z(0, 'hand') - z(1, 'hand')) * (z(0, 'foot') - z(1, 'foot'))
    })
    expect(together).toBeLessThan(0)
    for (let i = 0; i < 120; i++) update({ speed: 0 })
    const [right, left] = [0, 1].map((side) => worldOf(joints(rig, side).foot))
    expect(right!.z).toBeCloseTo(left!.z, 3)
    expect(lowest(rig)).toBeCloseTo(state.groundY, 3)
  })

  test('keeps clear of the eye, and out of a level 60° view on foot', () => {
    const { rig, state, update, walk } = setup()
    update()
    expect(clearance(rig, state)).toBeGreaterThan(50 * DEG)
    update({ cameraPitch: -1.5 })
    expect(nearest(rig, state)).toBeGreaterThan(0.15)
    update({ cameraPitch: 0 })
    for (const speed of [2, 5])
      walk(1.2, speed, () => expect(clearance(rig, state)).toBeGreaterThan(30 * DEG))
    state.eyePos.y = state.groundY + 0.98
    update({ mode: 'driving', speed: 0 })
    expect(nearest(rig, state)).toBeGreaterThan(0.15)
  })

  test('lets the head turn before the hips, the short way round', () => {
    const { rig, update, walk } = setup()
    update({ cameraYaw: 3.1 })
    const yaw = () => new THREE.Euler().setFromQuaternion(rig.root.quaternion, 'YXZ').y
    update({ cameraYaw: -3 })
    expect(yaw()).toBeCloseTo(3.1, 4)
    update({ cameraYaw: -2.2 })
    expect(Math.cos(yaw() - (-2.2 - 0.55))).toBeCloseTo(1, 5)
    walk(1.5, 1.4)
    expect(yaw()).toBeCloseTo(-2.2, 3)
  })

  test('grips the yoke it is given through the whole lock', () => {
    const { rig, state, update } = setup()
    state.eyePos.y = state.groundY + 0.98
    for (const yokeYaw of [0, 2.1])
      for (const steerAngle of [-0.6, 0, 0.6]) {
        const yokeWorldPos = new THREE.Vector3(0.02, -0.33, -0.5)
          .applyAxisAngle(new THREE.Vector3(0, 1, 0), yokeYaw)
          .add(state.eyePos)
        update({ mode: 'driving', cameraYaw: yokeYaw + 0.4, yokeYaw, yokeWorldPos, steerAngle })
        for (const side of [0, 1])
          expect(
            gripOf(rig, side).distanceTo(yokeGrip(yokeWorldPos, yokeYaw, steerAngle, side)),
          ).toBeLessThan(0.002)
      }
    // Left lock raises the right hand.
    expect(gripOf(rig, 0).y).toBeGreaterThan(gripOf(rig, 1).y + 0.1)
  })

  test('holds a yoke of its own when given none', () => {
    const { rig, state, update } = setup()
    state.eyePos.y = state.groundY + 0.98
    update({ mode: 'driving', steerAngle: 0.3 })
    const center = new THREE.Vector3(...FIRST_PERSON_YOKE.offset).add(state.eyePos)
    for (const side of [0, 1])
      expect(gripOf(rig, side).distanceTo(yokeGrip(center, 0, 0.3, side))).toBeLessThan(0.002)
    expect(lowest(rig)).toBeGreaterThan(state.groundY)
  })

  test('leaves the car from the driving pose to the standing one, left foot first', () => {
    const { rig, state, update } = setup()
    const seat = state.eyePos.clone().setY(state.groundY + 0.98)
    const yokeWorldPos = new THREE.Vector3(...FIRST_PERSON_YOKE.offset).add(seat)
    const pose = () => meshesOf(rig)[0]!.skeleton.bones.map(worldOf)
    const apart = (a: THREE.Vector3[], b: THREE.Vector3[]) =>
      Math.max(...a.map((point, i) => point.distanceTo(b[i]!)))
    state.eyePos.copy(seat)
    update({ mode: 'driving', yokeWorldPos, yokeYaw: 0, steerAngle: 0.2 })
    const driving = pose()
    const atTheWheel = clearance(rig, state)
    update({ mode: 'exiting-car', exitProgress: 0 })
    expect(apart(driving, pose())).toBeLessThan(1e-6)

    const landed = [0, 0]
    let last = pose()
    const frames = 111
    for (let i = 1; i <= frames; i++) {
      const progress = i / frames
      const out = THREE.MathUtils.smootherstep(progress, 0.2, 0.8)
      state.eyePos.set(seat.x - 1.08 * out, state.groundY + 0.98 + 0.68 * out, seat.z)
      update({ exitProgress: progress, cameraYaw: 0.8 * out })
      expect(nearest(rig, state)).toBeGreaterThan(0.15)
      expect(clearance(rig, state)).toBeGreaterThan(atTheWheel - 1 * DEG)
      const now = pose()
      expect(apart(last, now)).toBeLessThan(0.14)
      last = now
      for (const side of [0, 1])
        if (!landed[side] && worldOf(joints(rig, side).toe).y - state.groundY < 2e-3)
          landed[side] = progress
    }
    expect(landed[1]).toBeGreaterThan(0.3)
    expect(landed[0]).toBeGreaterThan(landed[1]!)
    expect(lowest(rig)).toBeCloseTo(state.groundY, 3)
    update({ mode: 'walk', yokeWorldPos: undefined, yokeYaw: undefined })
    expect(apart(last, pose())).toBeLessThan(5e-3)
  })

  test('survives a stalled or missing frame time', () => {
    const { rig, update } = setup()
    for (const dt of [0, Number.NaN, 30]) update({ dt, speed: 2, cameraYaw: 1, stridePhase: dt })
    update({ dt: 0, speed: 0, stridePhase: 0 })
    for (const { x, y, z } of meshesOf(rig)[0]!.skeleton.bones.map(worldOf))
      expect(Number.isFinite(x + y + z)).toBe(true)
  })

  test('hides, and frees each geometry and material once', () => {
    const { rig } = setup()
    rig.setVisible(false)
    expect(rig.root.visible).toBe(false)
    rig.setVisible(true)
    expect(rig.root.visible).toBe(true)
    const scene = new THREE.Scene().add(rig.root)
    const freed: unknown[] = []
    const owned = meshesOf(rig).flatMap((mesh) => [mesh.geometry, mesh.material as THREE.Material])
    for (const item of owned) item.addEventListener('dispose', () => freed.push(item))
    rig.dispose()
    expect(freed).toHaveLength(new Set(owned).size)
    expect(new Set(freed).size).toBe(owned.length)
    expect(scene.children).toHaveLength(0)
    rigs.length = 0
  })
})

test('the skeleton is posed by the update itself, so a moving car never leaves the hands behind', () => {
  const { rig, state } = setup()
  const { skeleton } = meshesOf(rig)[0]!
  for (let i = 0; i < 5; i++) {
    state.eyePos.z -= 0.6
    // No help from the scene here, unlike in `setup`: the renderer may draw right after this.
    rig.update(Object.assign(state, { mode: 'driving' }))
    const sent = new THREE.Matrix4()
    skeleton.bones.forEach((bone, index) => {
      sent.fromArray(skeleton.boneMatrices!, index * 16)
      const now = new THREE.Matrix4().multiplyMatrices(
        bone.matrixWorld,
        skeleton.boneInverses[index]!,
      )
      for (let e = 0; e < 16; e++) expect(sent.elements[e]).toBeCloseTo(now.elements[e]!, 4)
    })
    const [mesh] = meshesOf(rig)
    expect(mesh!.matrixWorld.elements[14]).toBeCloseTo(state.eyePos.z, 6)
    expect(mesh!.bindMatrixInverse.elements[14]).toBeCloseTo(-state.eyePos.z, 6)
  }
})

describe('the feet of the driver', () => {
  const EYE = new THREE.Vector3(3, 2.65, -4)
  const [RIGHT, LEFT] = [0, 1]

  function drive(slope = new THREE.Euler()) {
    const it = setup()
    const turn = new THREE.Quaternion().setFromEuler(slope)
    const cabin = { eye: EYE, turn, floor: ROADSTER_FLOOR, pedalTravel: 1 }
    const press = (change: Partial<FirstPersonBodyUpdate>, frames = 40) => {
      for (let i = 0; i < frames; i++) it.update({ mode: 'driving', cabin, ...change })
    }
    const toCabin = new THREE.Matrix4().compose(EYE, turn, new THREE.Vector3(1, 1, 1)).invert()
    /** The soles in the cabin's frame, the eye at its origin. */
    const soles = (side: number) => {
      const mesh = meshOf(it.rig, 'sole')
      const { skinIndex } = mesh.geometry.attributes
      return vertices(mesh)
        .filter((_, i) => (skinIndex!.getX(i) > 21 ? LEFT : RIGHT) === side)
        .map((p) => p.applyMatrix4(toCabin))
    }
    return { ...it, press, soles }
  }
  const lowestOf = (points: THREE.Vector3[]) => Math.min(...points.map((p) => p.y))

  /** Metres from a pedal, as far as it has swung, to the nearest of the sole in front of it. */
  function gap(name: keyof typeof PEDALS, swing: number, points: THREE.Vector3[]) {
    const { face, hinge } = PEDALS[name]
    const back = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), swing)
    const normal = new THREE.Vector3(0, 0.51, 0.86).normalize()
    const wide = name === 'brake' ? 0.046 : 0.026
    const tall = name === 'brake' ? 0.044 : 0.075
    let least = Number.POSITIVE_INFINITY
    for (const point of points) {
      const p = point.clone().sub(hinge).applyQuaternion(back.clone().invert()).add(hinge).sub(face)
      const off = p.dot(normal)
      const up = p.clone().addScaledVector(normal, -off).length()
      if (Math.abs(p.x) < wide && up < tall + wide && Math.abs(p.y) < tall)
        least = Math.min(least, off)
    }
    return least
  }

  test('the right foot follows the throttle, and the pedal gives way under it', () => {
    const { rig, press, soles } = drive()
    press({ throttle: 0 })
    const [heel, planted] = [soles(RIGHT), joints(rig, LEFT).foot.quaternion.clone()]
    const read = () => {
      const { foot } = joints(rig, RIGHT)
      return { angle: foot.rotation.reorder('YXZ').x, ankle: foot.position.clone() }
    }
    const idle = read()
    let [before, swung] = [idle, 0]
    expect(rig.pedals).toEqual({ accelerator: 0, brake: 0 })
    for (const throttle of [0.25, 0.5, 0.75, 1]) {
      press({ throttle })
      const now = read()
      // The toes go down and the shin leans after them.
      expect(now.angle).toBeLessThan(before.angle - 0.02)
      expect(now.ankle.z).toBeLessThan(before.ankle.z)
      expect(rig.pedals.accelerator).toBeCloseTo(PEDALS.accelerator.swing * throttle, 6)
      expect(rig.pedals.accelerator).toBeGreaterThan(swung)
      const touch = gap('accelerator', rig.pedals.accelerator, soles(RIGHT))
      expect(touch).toBeGreaterThan(0)
      expect(touch).toBeLessThan(0.012)
      ;[before, swung] = [now, rig.pedals.accelerator]
    }
    // On its heel, that has not moved, beside a left foot that never does.
    const back = (points: THREE.Vector3[]) => Math.max(...points.map((p) => p.z))
    expect(Math.abs(back(soles(RIGHT)) - back(heel))).toBeLessThan(0.008)
    expect(joints(rig, LEFT).foot.quaternion.angleTo(planted)).toBeLessThan(1e-6)
    press({ throttle: 0 })
    expect(read().angle).toBeCloseTo(idle.angle, 5)
  })

  test('it moves over to the brake, letting go of one pedal before it presses the other', () => {
    const { rig, press, soles } = drive()
    press({ throttle: 1, brake: 0.05 })
    const over = joints(rig, RIGHT).foot.position.x
    expect(rig.pedals.brake).toBe(0)
    let both = 0
    let least = Number.POSITIVE_INFINITY
    for (let i = 0; i < 20; i++) {
      press({ throttle: 0.4, brake: 0.6 }, 1)
      both = Math.max(both, Math.min(rig.pedals.accelerator, rig.pedals.brake))
      const right = soles(RIGHT)
      const [accelerator, brake] = [
        gap('accelerator', rig.pedals.accelerator, right),
        gap('brake', rig.pedals.brake, right),
      ]
      expect(Math.min(accelerator, brake)).toBeGreaterThan(-0.001)
      least = Math.min(...right.map((p) => p.x)) - Math.max(...soles(LEFT).map((p) => p.x))
      expect(least).toBeGreaterThan(0.004)
      expect(lowestOf(right)).toBeGreaterThan(ROADSTER_FLOOR - 0.001)
    }
    expect(both).toBe(0)
    expect(rig.pedals).toEqual({ accelerator: 0, brake: PEDALS.brake.swing * 0.6 })
    expect(joints(rig, RIGHT).foot.position.x).toBeLessThan(over - 0.05)
    expect(gap('brake', rig.pedals.brake, soles(RIGHT))).toBeLessThan(0.012)
    press({ throttle: 1, brake: 0 })
    expect(joints(rig, RIGHT).foot.position.x).toBeCloseTo(over, 5)
  })

  test('no sole goes through the floor or a pedal, on any slope', () => {
    const slopes = [
      new THREE.Euler(),
      new THREE.Euler(0.14, 2, 0.05),
      new THREE.Euler(-0.14, -1, 0),
    ]
    for (const slope of slopes) {
      const { rig, press, soles } = drive(slope)
      for (const [throttle, brake] of [
        [0, 0],
        [0.5, 0],
        [1, 0],
        [0, 0.5],
        [0, 1],
      ]) {
        press({ throttle, brake, steerAngle: 0.4 })
        const [right, left] = [soles(RIGHT), soles(LEFT)]
        for (const sole of [right, left]) {
          expect(lowestOf(sole)).toBeGreaterThan(ROADSTER_FLOOR - 0.001)
          expect(lowestOf(sole)).toBeLessThan(ROADSTER_FLOOR + 0.006)
        }
        expect(gap('accelerator', rig.pedals.accelerator, right)).toBeGreaterThan(0)
        expect(gap('brake', rig.pedals.brake, right)).toBeGreaterThan(0)
        expect(gap('rest', 0, left)).toBeGreaterThan(0)
      }
    }
  })

  test('without pedals to read, the load on the car tells; without either, the foot rests', () => {
    const { rig, press } = drive()
    press({})
    expect(rig.pedals).toEqual({ accelerator: 0, brake: 0 })
    press({ accelLoad: 0.5 })
    expect(rig.pedals.accelerator).toBeCloseTo(PEDALS.accelerator.swing / 2, 6)
    press({ accelLoad: -1 })
    expect(rig.pedals).toEqual({ accelerator: 0, brake: PEDALS.brake.swing })
  })

  test('the pedals are pressed for what the keys ask and for what the autopilot does', () => {
    const run = (state: object, input: object | null, accel = 0, on = createPedalSignals()) => {
      let last = { ...on.signals }
      for (let i = 0; i < 90; i++) {
        on.step({ state, input, accel, dt: DT } as Parameters<typeof on.step>[0])
        for (const key of ['throttle', 'brake'] as const)
          expect(Math.abs(on.signals[key] - last[key])).toBeLessThan(0.2)
        last = { ...on.signals }
      }
      return last
    }
    const manual = { speed: 10, phase: 'driving', gear: 'D' }
    const none = { throttle: false, brake: false, handbrake: false, boost: false }
    expect(run(manual, none)).toEqual({ throttle: 0, brake: 0 })
    expect(run(manual, { ...none, throttle: true })).toEqual({ throttle: 0.66, brake: 0 })
    expect(run(manual, { ...none, throttle: true, boost: true }).throttle).toBe(1)
    expect(run(manual, { ...none, brake: true })).toEqual({ throttle: 0, brake: 0.8 })
    expect(run(manual, { ...none, handbrake: true }).brake).toBe(1)
    expect(run({ ...manual, speed: 0 }, { ...none, brake: true }).brake).toBe(0)
    const auto = { ...manual, phase: 'auto-arriving' }
    const [cruise, gain, slow] = [run(auto, null), run(auto, null, 2), run(auto, null, -3)]
    expect(cruise.throttle).toBeGreaterThan(0.1)
    expect(gain.throttle).toBeGreaterThan(cruise.throttle)
    expect(slow.throttle).toBe(0)
    expect(slow.brake).toBeGreaterThan(0.5)
  })

  test("a car's own pedals are taken out of its interior, swing with the foot, and are put back", () => {
    const slab = (at: THREE.Vector3, x: number) =>
      new THREE.BoxGeometry(x, 0.1, 0.01).translate(...at)
    const parts = [
      new THREE.BoxGeometry(2, 0.02, 2).translate(0, -0.9, 0),
      slab(PEDALS.accelerator.face, 0.05),
      slab(PEDALS.brake.face, 0.08),
    ]
    const interior = new THREE.Mesh(mergeGeometries(parts), new THREE.MeshBasicMaterial())
    const car = new THREE.Group().add(interior)
    const source = interior.geometry
    const eye = new THREE.Matrix4().makeTranslation(EYE)
    car.position.copy(EYE)
    expect(openPedals(new THREE.Group(), eye)).toBeNull()
    // The car only casts its shadow until its cabin has loaded, which is when they are opened.
    applyShadowOnly(car)
    const pedals = openPedals(car, eye)!
    clearShadowOnly(car)
    expect(interior.geometry.index!.count).toBe(source.index!.count / 3)
    const accelerator = car.getObjectByName('driving-pedal-accelerator') as THREE.Mesh
    const ahead = () => {
      car.updateMatrixWorld(true)
      return new THREE.Box3().setFromObject(accelerator, true).min.z
    }
    pedals.press({ accelerator: 0, brake: 0 })
    expect(accelerator.layers.mask).toBe(new THREE.Layers().mask)
    const rest = ahead()
    pedals.press({ accelerator: PEDALS.accelerator.swing, brake: 0 })
    expect(ahead()).toBeLessThan(rest - 0.02)
    pedals.dispose()
    expect(interior.geometry).toBe(source)
    expect(car.getObjectByName('driving-pedal-accelerator')).toBeUndefined()
  })
})

describe('the feet of the walker', () => {
  const flat = 0.002

  test('are on the floor at every eye height, clear of each other and of the eye', () => {
    const { rig, state, update, walk } = setup()
    for (const eye of [1.65, 1.592, 1.2, 0.692]) {
      state.eyePos.y = state.groundY + eye
      for (const cameraPitch of [0, -1.5]) {
        update({ cameraPitch })
        walk(0.5, 0)
        expect(lowest(rig)).toBeGreaterThan(state.groundY - flat)
        expect(lowest(rig)).toBeLessThan(state.groundY + 0.01)
        const all = meshesOf(rig).flatMap(vertices)
        expect(Math.min(...all.map((p) => p.y))).toBeGreaterThan(state.groundY - flat)
        expect(Math.min(...all.map((p) => p.distanceTo(state.eyePos)))).toBeGreaterThan(0.08)
      }
      const x = (side: number) => joints(rig, side).foot.getWorldPosition(new THREE.Vector3()).x
      expect(x(0) - x(1)).toBeGreaterThan(0.12)
    }
  })

  test('go from tread to tread, up and down a stair, and never into one', () => {
    for (const [speed, way, yaw] of [
      [1.4, 1, 0],
      [3, 1, 2.2],
      [1.4, -1, -0.8],
      [3, -1, 0],
    ] as const) {
      const { rig, state, update } = setup()
      // Six steps of 17 by 28 cm between two floors, that rise the way the walker looks.
      const tread = (x: number, z: number) => {
        const far = -Math.sin(yaw) * x - Math.cos(yaw) * z
        const n = Math.min(6, Math.max(0, Math.floor(far / 0.28) + 1))
        return 1 + 0.17 * (way > 0 ? n : 6 - n)
      }
      let ground = way > 0 ? 1 : 2.02
      let [deepest, floating, longest] = [0, 0, 0]
      state.cameraYaw = yaw
      state.eyePos.set(Math.sin(yaw), ground + 1.592, Math.cos(yaw))
      for (let t = 0; t < 4 / speed; t += DT) {
        state.eyePos.x -= Math.sin(yaw) * speed * DT
        state.eyePos.z -= Math.cos(yaw) * speed * DT
        ground += (tread(state.eyePos.x, state.eyePos.z) - ground) * (1 - Math.exp(-12 * DT))
        state.eyePos.y = ground + 1.592
        state.stridePhase += speed * DT
        update({ speed, groundY: ground, floorAt: tread })
        const over = vertices(meshOf(rig, 'sole')).map((p) => p.y - tread(p.x, p.z))
        deepest = Math.min(deepest, ...over)
        floating = Math.min(...over) > 0.02 ? floating + 1 : 0
        longest = Math.max(longest, floating)
      }
      expect(deepest).toBeGreaterThan(-0.012)
      // At a walk one foot or the other is on a tread, but for the 50 ms of a step down.
      if (speed < 2) expect(longest).toBeLessThanOrEqual(3)
    }
  })
})
