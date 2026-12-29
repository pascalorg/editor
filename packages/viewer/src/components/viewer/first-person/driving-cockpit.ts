import * as THREE from 'three'
import { type DrivingState, SEAT_AHEAD, SEAT_LEFT, SEATED_EYE_HEIGHT } from './driving-physics'
import { FIRST_PERSON_YOKE } from './first-person-body'

const V = (x = 0, y = 0, z = 0) => new THREE.Vector3(x, y, z)

/** Two motors a fifth apart, their inverter's whine and the road, all following the speed. */
export function createEvAudio() {
  const Context = globalThis.AudioContext
  if (!Context) return { update() {}, resume() {}, latch() {}, hush() {}, dispose() {} }
  const ctx = new Context()
  const master = new GainNode(ctx, { gain: 0 })
  master.connect(ctx.destination)
  const noise = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate)
  const samples = noise.getChannelData(0)
  for (let i = 0; i < samples.length; i++) samples[i] = Math.random() * 2 - 1
  const voice = (type: OscillatorType, base: number, perMs: number) => {
    const osc = new OscillatorNode(ctx, { type, frequency: base })
    const gain = new GainNode(ctx, { gain: 0 })
    osc.connect(gain).connect(master)
    osc.start()
    return { gain: gain.gain, pitch: osc.frequency, base, perMs }
  }
  const voices = [voice('sine', 74, 11), voice('triangle', 111, 16.5), voice('sine', 520, 88)]
  const road = new AudioBufferSourceNode(ctx, { buffer: noise, loop: true })
  const tyres = new BiquadFilterNode(ctx, { type: 'lowpass', frequency: 260 })
  const roadGain = new GainNode(ctx, { gain: 0 })
  road.connect(tyres).connect(roadGain).connect(master)
  road.start()
  const glide = (param: AudioParam, value: number, time = 0.08) =>
    param.setTargetAtTime(value, ctx.currentTime, time)
  const tick = (delay: number, frequency: number, level: number) => {
    const at = ctx.currentTime + delay
    const source = new AudioBufferSourceNode(ctx, { buffer: noise })
    const band = new BiquadFilterNode(ctx, { type: 'bandpass', frequency, Q: 2.5 })
    const gain = new GainNode(ctx, { gain: level })
    gain.gain.setValueAtTime(level, at)
    gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.09)
    source.connect(band).connect(gain).connect(ctx.destination)
    source.start(at, 0, 0.1)
  }
  return {
    update(speed: number, load: number, on: boolean) {
      const pace = Math.abs(speed)
      glide(master.gain, on ? 0.16 : 0, on ? 0.15 : 0.12)
      for (const { pitch, base, perMs } of voices) glide(pitch, base + perMs * pace)
      const push = 0.35 + 0.65 * load
      glide(voices[0]!.gain, 0.28 + 0.3 * push * Math.min(1, pace / 6))
      glide(voices[1]!.gain, 0.2 * push * Math.min(1, pace / 4))
      glide(voices[2]!.gain, 0.05 * push * Math.min(1, pace / 9))
      glide(roadGain.gain, 0.5 * Math.min(1, pace / 26))
    },
    resume: () => void ctx.resume().catch(() => {}),
    hush: () => glide(master.gain, 0, 0.03),
    /** The latch lets go, then the door meets its stop. */
    latch() {
      tick(0, 2600, 0.35)
      tick(0.045, 1500, 0.25)
      tick(0.38, 170, 0.6)
    },
    dispose() {
      glide(master.gain, 0, 0.04)
      setTimeout(() => void ctx.close().catch(() => {}), 250)
    },
  }
}

/** Curves a plane around the driver, its edges `radius` away like its middle. */
function bend(geometry: THREE.BufferGeometry, radius: number) {
  const at = geometry.getAttribute('position')
  for (let i = 0; i < at.count; i++) {
    const angle = at.getX(i) / radius
    at.setXYZ(i, radius * Math.sin(angle), at.getY(i), radius * (1 - Math.cos(angle)))
  }
  geometry.computeVertexNormals()
  return geometry
}

/** What the driver sees of the car, in its frame: metres, on the ground, -Z ahead. */
export function createCockpit() {
  const root = new THREE.Group()
  root.name = 'driving-cockpit'
  // Stands in for the cabin of a car that has none.
  const shell = new THREE.Group()
  root.add(shell)
  const physical = (options: THREE.MeshPhysicalMaterialParameters) =>
    new THREE.MeshPhysicalMaterial(options)
  const carbon = physical({ color: 0x15171b, metalness: 0.35, roughness: 0.4, clearcoat: 0.8 })
  const titanium = physical({ color: 0xa3a6aa, metalness: 0.95, roughness: 0.28 })
  const hide = physical({ color: 0x1f1c1a, roughness: 0.85 })
  const paint = physical({ color: 0x2a2e35, metalness: 0.7, roughness: 0.34, clearcoat: 1 })
  const glass = physical({ color: 0x030405, roughness: 0.06, clearcoat: 1 })
  const add = (geometry: THREE.BufferGeometry, material: THREE.Material, at = V(), to = shell) => {
    const mesh = new THREE.Mesh(geometry, material)
    mesh.position.copy(at)
    mesh.receiveShadow = material !== paint
    mesh.raycast = () => {}
    to.add(mesh)
    return mesh
  }
  const box = (x: number, y: number, z: number) => new THREE.BoxGeometry(x, y, z)
  const tube = (radius: number, closed: boolean, ...points: number[][]) => {
    const curve = new THREE.CatmullRomCurve3(
      points.map(([x, y, z]) => V(x, y, z)),
      closed,
    )
    return new THREE.TubeGeometry(curve, points.length * 8, radius, 12, closed)
  }

  // Dash: its profile runs forward from the lip, over the top, to the foot of the windshield.
  const profile = new THREE.Shape().moveTo(0.76, 0.58)
  profile.quadraticCurveTo(0.69, 0.735, 0.8, 0.75).lineTo(1.16, 0.75)
  profile.lineTo(1.2, 0.46).lineTo(0.9, 0.46)
  const dash = new THREE.ExtrudeGeometry(profile, {
    depth: 1.44,
    bevelEnabled: false,
    curveSegments: 48,
  })
  add(dash.rotateY(Math.PI / 2), hide, V(-0.72))
  add(box(1.4, 0.01, 0.012), titanium, V(0, 0.67, -0.724))
  add(box(1.46, 0.62, 0.03), hide, V(0, 0.42, -1.22))
  add(box(1.54, 0.03, 2.4), hide, V(0, 0.1, -0.05))
  add(box(0.2, 0.22, 1.2), carbon, V(0.02, 0.3, -0.1))

  for (const side of [-1, 1]) {
    add(box(0.06, 0.62, 1.9), hide, V(side * 0.78, 0.43, -0.05))
    add(box(0.06, 0.54, 0.4), hide, V(side * 0.76, 0.36, -1.1))
    add(box(0.062, 0.012, 1.9), titanium, V(side * 0.78, 0.746, -0.05))
    const pillar = [
      [side * 0.73, 0.74, -0.99],
      [side * 0.65, 0.95, -0.62],
      [side * 0.57, 1.13, -0.26],
    ]
    add(tube(0.017, false, ...pillar, [side * 0.56, 1.18, 0.2], [side * 0.56, 1.16, 0.8]), carbon)
  }
  add(tube(0.013, false, [-0.57, 1.13, -0.26], [0, 1.15, -0.42], [0.57, 1.13, -0.26]), carbon)

  // Hood, falling away between its two fenders.
  const hood = new THREE.PlaneGeometry(1.7, 1.25, 40, 24).rotateX(-Math.PI / 2)
  const at = hood.getAttribute('position')
  for (let i = 0; i < at.count; i++) {
    const [x, ahead] = [at.getX(i), 0.5 - at.getZ(i) / 1.25]
    const fender = 0.035 * Math.exp(-(((Math.abs(x) - 0.62) / 0.13) ** 2))
    const edge = 0.2 * Math.max(0, Math.abs(x) - 0.68)
    at.setY(i, 0.7 - 0.17 * ahead ** 1.7 + fender * (1 - 0.5 * ahead) - edge)
  }
  hood.computeVertexNormals()
  add(hood, paint, V(0, 0, -1.79))

  // The speed strip: a curved pane that seems to float on the dash, lit from inside.
  const canvas = Object.assign(document.createElement('canvas'), { width: 1024, height: 152 })
  const pen = canvas.getContext('2d')
  const texture = new THREE.CanvasTexture(canvas)
  texture.colorSpace = THREE.SRGBColorSpace
  const glow = new THREE.MeshBasicMaterial({ map: texture, transparent: true, toneMapped: false })
  glow.blending = THREE.AdditiveBlending
  glow.color.setScalar(1.6)
  const strip = V(-SEAT_LEFT, 0.806, -0.86)
  const pane = add(bend(new THREE.PlaneGeometry(0.54, 0.09, 48, 1), 0.62), glass, strip)
  const lit = add(bend(new THREE.PlaneGeometry(0.5, 0.0742, 48, 1), 0.62), glow, strip)
  lit.position.z += 0.003
  for (const mesh of [pane, lit]) mesh.rotation.x = -0.18
  add(box(0.2, 0.02, 0.04), titanium, V(strip.x, 0.755, -0.862))

  let shown = ''
  function draw(state: DrivingState, load: number) {
    const [speed, power] = [Math.round(Math.abs(state.speed) * 3.6), Math.round(load * 20) / 20]
    const text = state.phase === 'auto-arriving' ? 'AUTO' : 'km/h'
    const key = [speed, power, state.gear, text].join()
    if (key === shown || !pen) return
    shown = key
    pen.clearRect(0, 0, 1024, 152)
    pen.fillStyle = '#e9f7ff'
    pen.textAlign = 'center'
    pen.font = '300 118px system-ui, sans-serif'
    pen.fillText(String(speed), 512, 104)
    pen.font = '500 30px system-ui, sans-serif'
    pen.fillText(text, 680, 100)
    for (const [i, gear] of ['P', 'R', 'D'].entries()) {
      pen.fillStyle = gear === state.gear ? '#7fe3ff' : '#33424c'
      pen.fillText(gear, 300 + i * 38, 100)
    }
    pen.fillStyle = '#1c2a33'
    pen.fillRect(40, 130, 944, 6)
    // Power grows to the right of the middle, regeneration to its left.
    pen.fillStyle = power < 0 ? '#6dffb0' : '#7fe3ff'
    pen.fillRect(512 + Math.min(0, power) * 472, 128, Math.abs(power) * 472, 10)
    texture.needsUpdate = true
  }

  const [offsetX, offsetY, offsetZ] = FIRST_PERSON_YOKE.offset
  const column = new THREE.Group()
  column.position.set(offsetX - SEAT_LEFT, offsetY, offsetZ - SEAT_AHEAD)
  column.position.y += SEATED_EYE_HEIGHT
  column.rotation.x = -FIRST_PERSON_YOKE.tilt
  const yoke = new THREE.Group()
  shell.add(column.add(yoke))
  const grip = FIRST_PERSON_YOKE.gripX
  // Two horns with a low saddle between them, so that the rim stays under the speed strip.
  const half = [
    [0, 0.04, 0],
    [0.08, 0.05, 0],
    [grip - 0.035, 0.078, 0],
    [grip - 0.006, 0.055, 0],
  ]
  half.push([grip, 0, 0], [grip - 0.01, -0.062, 0], [0.11, -0.092, 0], [0, -0.098, 0])
  const mirrored = half
    .slice(1, -1)
    .reverse()
    .map(([x, y]) => [-x!, y!, 0])
  add(tube(0.0145, true, ...half, ...mirrored), hide, V(), yoke)
  const shield = new THREE.Shape().moveTo(-0.055, 0.02).quadraticCurveTo(0, 0.03, 0.055, 0.02)
  shield.quadraticCurveTo(0.06, -0.03, 0.026, -0.055).lineTo(-0.026, -0.055)
  shield.quadraticCurveTo(-0.06, -0.03, -0.055, 0.02)
  const bevel = { bevelSize: 0.008, bevelThickness: 0.008, bevelSegments: 6, curveSegments: 24 }
  add(new THREE.ExtrudeGeometry(shield, { depth: 0.008, ...bevel }), carbon, V(0, 0, -0.004), yoke)
  add(new THREE.TorusGeometry(0.011, 0.0014, 10, 40), titanium, V(0, -0.012, 0.0125), yoke)
  add(box(0.31, 0.02, 0.009), titanium, V(0, -0.004, -0.006), yoke)
  add(box(0.02, 0.09, 0.009), titanium, V(0, -0.052, -0.006), yoke)
  add(
    new THREE.CylinderGeometry(0.028, 0.036, 0.24, 20).rotateX(Math.PI / 2),
    carbon,
    V(0, 0, -0.13),
    column,
  )

  /** Gives the hood the colour of the car's body, unless that is painted by a texture. */
  function paintLike(car: THREE.Object3D) {
    car.traverse((object) => {
      const { material, userData } = object as THREE.Mesh
      for (const each of [material ?? []].flat() as THREE.MeshStandardMaterial[]) {
        const named = /body|paint/i.test(`${each.name} ${userData.slotId}`)
        if (named && each.color && !each.map) paint.color.copy(each.color)
      }
    })
  }

  function dispose() {
    root.removeFromParent()
    root.traverse((object) => (object as Partial<THREE.Mesh>).geometry?.dispose())
    for (const item of [carbon, titanium, hide, paint, glass, glow, texture]) item.dispose()
  }
  return { root, shell, yoke, draw, paintLike, dispose }
}
