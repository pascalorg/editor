import type { WindowNode } from '@pascal-app/core'
import {
  type BufferGeometry,
  Group,
  MathUtils,
  Mesh,
  MeshBasicMaterial,
  type Object3D,
} from 'three'
import { roundedBox, tube } from '../../lib/hardware-geometry'
import {
  capSweepEnds,
  ellipseContour,
  ringProfile,
  SurfaceBuilder,
  sweepContour,
} from '../door/elliptical-sweep'
import type { circularSashMotion } from './window-pose'

type Motion = NonNullable<ReturnType<typeof circularSashMotion>>
type Fill = (parent: Object3D, rx: number, ry: number, rail: number, depth: number) => void

/** Clear space between the sash and the ring it closes in, metres. */
const SASH_GAP = 0.004
const STOP_WIDTH = 0.012
const STOP_DEPTH = 0.02
/** Hinges stand this far above and below the middle, as an angle round the sash. */
const HINGE_ANGLE = MathUtils.degToRad(38)
/** Sash radius from which its hardware is full size. */
const FULL_HARDWARE_RADIUS = 0.35

// The recipe's merge names every part by its slot, so one placeholder draws them all.
const placeholder = new MeshBasicMaterial()

function addPart(
  parent: Object3D,
  slotId: 'frame' | 'hardware',
  geometry: BufferGeometry,
  x = 0,
  y = 0,
  z = 0,
) {
  const part = new Mesh(geometry, placeholder)
  part.userData.slotId = slotId
  part.position.set(x, y, z)
  parent.add(part)
  return part
}

function addGroup(parent: Object3D, name: string, x = 0, y = 0, z = 0) {
  const group = new Group()
  group.name = name
  group.position.set(x, y, z)
  parent.add(group)
  return group
}

/**
 * The thickest sash whose edges stay inside the ring all the way open. Turning carries a corner of
 * its section past the outline by depth² / 2d, `d` its distance from the hinges, or by depth² / 8y
 * on pins; a fifth is kept back for the ring's straight facets.
 */
function sashDepthLimit(hinged: boolean, rx: number, ry: number) {
  let square = 8 * SASH_GAP * ry * ry * Math.min(1 / rx, 1 / ry)
  if (hinged) {
    square = Number.POSITIVE_INFINITY
    for (let i = 0; i < 32; i++) {
      const c = Math.cos((i * Math.PI) / 64)
      const gap = SASH_GAP * (c * c + ((1 - c * c) * rx) / ry)
      square = Math.min(square, (2 * rx * (Math.cos(HINGE_ANGLE) + c) * gap) / c)
    }
  }
  return Math.min(Math.sqrt(0.8 * square), 0.3 * Math.min(rx, ry))
}

/** A bead inside the ring that the closed sash rests on, over one arc of the round. */
function addStop(
  root: Object3D,
  rx: number,
  ry: number,
  arc: [number, number],
  from: number,
  to: number,
) {
  const surface = new SurfaceBuilder()
  const contour = ellipseContour(rx, ry, ...arc)
  const profile = ringProfile(STOP_WIDTH, Math.min(from, to), Math.max(from, to))
  sweepContour(surface, contour, profile)
  capSweepEnds(surface, contour, profile)
  addPart(root, 'frame', surface.build()).name = 'window-circular-stop'
}

/** How far out along one half-axis a part `reach` long each way across it stays off the beads. */
function insideStop(out: number, along: number, reach: number) {
  return (
    (out - STOP_WIDTH) * Math.sqrt(Math.max(0, 1 - (reach / (along - STOP_WIDTH)) ** 2)) - 0.001
  )
}

/** A lever on its plate on the room face of the sash, `turned` to lie along a level rail. */
function addHandle(
  sash: Object3D,
  x: number,
  y: number,
  z: number,
  room: number,
  turned: boolean,
  scale: number,
) {
  const handle = addGroup(sash, 'window-handle', x, y, z)
  handle.scale.setScalar(scale)
  if (room < 0) handle.rotation.y = Math.PI
  if (turned) handle.rotation.z = Math.PI / 2
  addPart(handle, 'hardware', roundedBox(0.028, 0.12, 0.006, 0.003), 0, 0, 0.003)
  addPart(handle, 'hardware', tube(0.006, 0.028), 0, 0, 0.02).rotation.x = Math.PI / 2
  addPart(handle, 'hardware', tube(0.006, 0.09), 0, -0.045, 0.034)
}

/**
 * The moving half of a round window, closed inside a ring whose clear half-axes are `clearX` ×
 * `clearY`. On side hinges the sash hangs flush with the face it opens from, its hinges in that
 * plane, as a round door does: set back in the reveal, the round would swing its shoulders into the
 * ring. On pins it turns in the middle of the wall, between beads that change face at the pins.
 */
export function addCircularSash(
  root: Object3D,
  node: WindowNode & { frameDepth: number },
  clearX: number,
  clearY: number,
  sashDepth: number,
  motion: Motion,
  exterior: number,
  fill: Fill,
) {
  const rx = clearX - SASH_GAP
  const ry = clearY - SASH_GAP
  const radius = Math.min(rx, ry)
  if (radius < 0.03) return
  const { hinge, face } = motion
  const depth = Math.min(sashDepth, sashDepthLimit(hinge !== 0, rx, ry))
  const rail = Math.min(Math.max(node.frameThickness * 0.72, 0.032), radius * 0.4)
  const scale = Math.min(1, radius / FULL_HARDWARE_RADIUS)
  const half = node.frameDepth / 2

  const pivotX = hinge * rx * Math.cos(HINGE_ANGLE)
  const pivotZ = hinge ? face * half : 0
  const centerZ = hinge ? (-face * depth) / 2 : 0
  const sash = addGroup(root, motion.name, pivotX, 0, pivotZ)
  // The sash's own parts are drawn about its middle, whatever it turns on.
  const body = addGroup(sash, '', -pivotX, 0, centerZ)
  fill(body, rx, ry, rail, depth)

  const room = -exterior
  if (node.windowHandle !== false) {
    // On pins the lever is on the edge that is pushed out.
    const [out, along] = hinge ? [clearX, clearY] : [clearY, clearX]
    // Its foot dips towards the bead it lifts out of, over the first few degrees.
    const [thick, swing] = hinge ? [depth, rx + Math.abs(pivotX)] : [depth / 2, ry]
    const dip = ((thick + STOP_DEPTH) * STOP_DEPTH) / swing
    const at = Math.min(
      out - SASH_GAP - rail / 2,
      // The plate, then the lever's tip.
      insideStop(out, along, 0.06 * scale) - 0.014 * scale - dip,
      insideStop(out, along, 0.09 * scale) - 0.006 * scale - dip,
    )
    const side = hinge ? -hinge : -face * exterior
    const x = hinge ? side * at : 0
    const y = hinge ? 0 : side * at
    addHandle(body, x, y, (room * depth) / 2, room, !hinge, scale)
  }
  const stopDepth = Math.min(STOP_DEPTH, hinge ? 2 * half - depth : half - depth / 2)
  if (hinge) {
    addHinges(root, sash, pivotX, ry * Math.sin(HINGE_ANGLE), pivotZ, motion, scale)
    if (stopDepth < 0.004) return
    // Left open beside the hinges, where the sash turns back into the ring.
    const clear = HINGE_ANGLE + MathUtils.degToRad(4)
    const middle = hinge > 0 ? Math.PI : 0
    const back = pivotZ - face * (depth + 0.001)
    addStop(
      root,
      clearX,
      clearY,
      [middle - Math.PI + clear, middle + Math.PI - clear],
      back,
      back - face * stopDepth,
    )
    return
  }
  addPins(root, body, rx, rail, depth, scale)
  if (stopDepth < 0.004) return
  // The top goes in and the bottom out, so each half rests on the side it does not leave by.
  const clear = Math.asin(Math.min(0.6, (depth / 2 + 0.02) / ry))
  const rest = depth / 2 + 0.001
  addStop(root, clearX, clearY, [clear, Math.PI - clear], face * rest, face * (rest + stopDepth))
  addStop(
    root,
    clearX,
    clearY,
    [Math.PI + clear, 2 * Math.PI - clear],
    -face * rest,
    -face * (rest + stopDepth),
  )
}

/** Two butt hinges on the face: a flap and a knuckle on the sash, the rest on the ring. */
function addHinges(
  root: Object3D,
  sash: Object3D,
  x: number,
  reach: number,
  z: number,
  { hinge, face }: Motion,
  scale: number,
) {
  const flap = 0.004
  const moving = addGroup(sash, 'window-hinge')
  const fixed = addGroup(root, 'window-hinge', x, 0, z)
  for (const end of [-1, 1]) {
    const y = end * reach
    const lift = face * 0.001
    addPart(
      moving,
      'hardware',
      roundedBox(0.034 * scale, 0.05 * scale, flap),
      -hinge * 0.017 * scale,
      y,
      lift,
    )
    addPart(moving, 'hardware', tube(0.006 * scale, 0.026 * scale), 0, y, lift)
    addPart(
      fixed,
      'hardware',
      roundedBox(0.024 * scale, 0.05 * scale, flap),
      hinge * 0.012 * scale,
      y,
      lift,
    )
    for (const side of [-1, 1])
      addPart(
        fixed,
        'hardware',
        tube(0.006 * scale, 0.016 * scale),
        0,
        y + side * 0.0215 * scale,
        lift,
      )
  }
}

/** The pins at the equator: a disc on the ring each side, a pin into the sash and its face plates. */
function addPins(
  root: Object3D,
  body: Object3D,
  rx: number,
  rail: number,
  depth: number,
  scale: number,
) {
  const fixed = addGroup(root, 'window-hinge')
  const moving = addGroup(body, 'window-hinge')
  for (const side of [-1, 1]) {
    // The disc fills the gap but for half a millimetre, and shows round the sash's edge.
    addPart(
      fixed,
      'hardware',
      tube(depth / 2 + 0.012, SASH_GAP - 0.001),
      side * (rx + SASH_GAP / 2),
      0,
      0,
    ).rotation.z = Math.PI / 2
    addPart(fixed, 'hardware', tube(0.007 * scale, 0.02), side * rx, 0, 0).rotation.z = Math.PI / 2
    for (const front of [-1, 1])
      addPart(
        moving,
        'hardware',
        roundedBox(rail * 0.7, 0.05 * scale, 0.004),
        side * (rx - rail / 2 - 0.002),
        0,
        front * (depth / 2 + 0.001),
      )
  }
}
