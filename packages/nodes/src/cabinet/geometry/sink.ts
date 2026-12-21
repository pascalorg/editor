import {
  type Brush,
  createGeometryBrush,
  csgEvaluator,
  csgGeometry,
  prepareBrushForCSG,
  SUBTRACTION,
} from '@pascal-app/viewer/geometry'
import {
  BoxGeometry,
  CylinderGeometry,
  Group,
  RingGeometry,
  SphereGeometry,
  TorusGeometry,
} from 'three'
import {
  type GeometryMaterial as Material,
  GeometryMesh as Mesh,
} from '../../shared/geometry-draft'
import {
  BASIN_WALL,
  FAUCET_BASE_RADIUS,
  type SinkBowlSpec,
  sinkFaucetFootprint,
  sinkOpening,
} from '../appliance-layout'

export { FAUCET_SETBACK, type SinkBowlSpec, sinkBowls } from '../appliance-layout'

import { createWorldScaleBoxGeometry, refrigeratorDarkTrimMaterial, stampSlot } from './shared'

const BASIN_DEPTH = 0.19

/**
 * Subtract the sink bowl openings from a countertop mesh via three-bvh-csg.
 * `cutCenterX/Z` position the sink footprint in the countertop mesh's local
 * frame (the run countertop spans several modules, so the sink is off-center
 * there). Returns a replacement mesh; the caller swaps it into the group.
 */
export function cutSinkIntoCountertop(
  countertop: Mesh,
  bowls: SinkBowlSpec[],
  cutCenterX: number,
  cutCenterZ: number,
  countertopThickness: number,
): Mesh {
  const slotId = countertop.userData.slotId
  let result = createGeometryBrush(countertop.geometry)
  result.position.copy(countertop.position)
  prepareBrushForCSG(result)

  for (const bowl of bowls) {
    // Rim reveal: the opening is slightly smaller than the basin shell so
    // the undermount lip tucks under the countertop.
    const opening = sinkOpening(bowl)
    const cutter = createGeometryBrush(
      new BoxGeometry(opening.width, countertopThickness * 4, opening.depth),
    )
    cutter.position.set(cutCenterX + bowl.centerX, countertop.position.y, cutCenterZ)
    prepareBrushForCSG(cutter)
    const next = csgEvaluator.evaluate(result, cutter, SUBTRACTION) as Brush
    prepareBrushForCSG(next)
    cutter.geometry.dispose()
    if (result.geometry !== countertop.geometry) result.geometry.dispose()
    result = next
  }

  const mesh = new Mesh(csgGeometry(result), countertop.material)
  mesh.userData.slotId = slotId
  mesh.name = countertop.name
  // Brush geometry is baked in brush-local space with the brush transform
  // applied at evaluate time — position stays at the original mesh position.
  mesh.position.copy(countertop.position)
  mesh.castShadow = true
  mesh.receiveShadow = true
  return mesh
}

function addBasinShell(
  group: Group,
  bowl: SinkBowlSpec,
  centerX: number,
  centerZ: number,
  rimY: number,
  name: string,
  applianceMaterial: Material,
) {
  const x = centerX + bowl.centerX
  const bottomY = rimY - BASIN_DEPTH
  const innerWidth = bowl.width - BASIN_WALL * 2
  const innerDepth = bowl.depth - BASIN_WALL * 2

  const walls: Array<{
    size: [number, number, number]
    position: [number, number, number]
    suffix: string
  }> = [
    {
      size: [bowl.width, BASIN_WALL, bowl.depth],
      position: [x, bottomY + BASIN_WALL / 2, centerZ],
      suffix: 'bottom',
    },
    {
      size: [BASIN_WALL, BASIN_DEPTH, bowl.depth],
      position: [x - bowl.width / 2 + BASIN_WALL / 2, rimY - BASIN_DEPTH / 2, centerZ],
      suffix: 'left',
    },
    {
      size: [BASIN_WALL, BASIN_DEPTH, bowl.depth],
      position: [x + bowl.width / 2 - BASIN_WALL / 2, rimY - BASIN_DEPTH / 2, centerZ],
      suffix: 'right',
    },
    {
      size: [innerWidth, BASIN_DEPTH, BASIN_WALL],
      position: [x, rimY - BASIN_DEPTH / 2, centerZ - bowl.depth / 2 + BASIN_WALL / 2],
      suffix: 'back',
    },
    {
      size: [innerWidth, BASIN_DEPTH, BASIN_WALL],
      position: [x, rimY - BASIN_DEPTH / 2, centerZ + bowl.depth / 2 - BASIN_WALL / 2],
      suffix: 'front',
    },
  ]
  for (const wall of walls) {
    const geometry = createWorldScaleBoxGeometry(...wall.size)
    const positions = geometry.getAttribute('position')
    const taper = Math.min(0.025, innerWidth * 0.12, innerDepth * 0.12)
    // Keep the countertop opening fixed; pressed steel bowls narrow toward the drain.
    for (let i = 0; i < positions.count; i++) {
      const y = positions.getY(i) + wall.position[1]
      const inset = taper * Math.min(1, Math.max(0, (rimY - y) / BASIN_DEPTH))
      const px = positions.getX(i) + wall.position[0] - x
      const pz = positions.getZ(i) + wall.position[2] - centerZ
      positions.setX(i, px * (1 - (2 * inset) / bowl.width) + x - wall.position[0])
      positions.setZ(i, pz * (1 - (2 * inset) / bowl.depth) + centerZ - wall.position[2])
    }
    geometry.computeVertexNormals()
    const mesh = stampSlot(new Mesh(geometry, applianceMaterial), 'appliance')
    mesh.name = `${name}-basin-${wall.suffix}`
    mesh.position.set(...wall.position)
    mesh.castShadow = true
    mesh.receiveShadow = true
    group.add(mesh)
  }

  const drain = stampSlot(
    new Mesh(new CylinderGeometry(0.024, 0.024, 0.004, 24), applianceMaterial),
    'appliance',
  )
  drain.name = `${name}-drain`
  drain.position.set(x, bottomY + BASIN_WALL + 0.002, centerZ)
  group.add(drain)

  const drainRecess = stampSlot(
    new Mesh(new RingGeometry(0.009, 0.019, 20), refrigeratorDarkTrimMaterial),
    'appliance',
  )
  drainRecess.name = `${name}-drain-recess`
  drainRecess.rotation.x = -Math.PI / 2
  drainRecess.position.set(x, bottomY + BASIN_WALL + 0.0042, centerZ)
  group.add(drainRecess)

  const trap = stampSlot(
    new Mesh(
      new CylinderGeometry(0.02, 0.02, Math.max(0.05, BASIN_DEPTH * 0.7), 16),
      applianceMaterial,
    ),
    'appliance',
  )
  trap.name = `${name}-drain-pipe`
  trap.position.set(x, bottomY - Math.max(0.05, BASIN_DEPTH * 0.7) / 2, centerZ)
  group.add(trap)
}

// Proportions from Kohler Simplice / Moen Align / Delta Essa spec sheets:
// Ø52mm body ~95mm tall, straight riser to ~305mm, ~105mm-radius arc peaking
// near 400mm, spray-head outlet ~240mm above deck, ~210mm reach. Handle is a
// Grohe Minta-style horizontal pin lever off the side of the body.
const FAUCET_BODY_RADIUS = 0.026
const FAUCET_BODY_HEIGHT = 0.095
const FAUCET_TUBE_RADIUS = 0.0125
const FAUCET_ARC_RADIUS = 0.105
const FAUCET_RISER_TOP = 0.305

function addFaucetHandle(
  group: Group,
  x: number,
  y: number,
  z: number,
  name: string,
  applianceMaterial: Material,
) {
  const handle = new Group()
  handle.name = `${name}-faucet-handle`
  handle.position.set(x, y, z)

  const barrelRadius = 0.021
  const barrelLength = 0.064
  const rootInset = 0.022

  const saddle = stampSlot(
    new Mesh(new SphereGeometry(barrelRadius * 1.08, 12, 8), applianceMaterial),
    'appliance',
  )
  saddle.name = `${name}-faucet-handle-saddle`
  saddle.scale.set(0.62, 1.05, 1.05)
  saddle.position.set(-0.003, 0, 0)
  saddle.castShadow = true
  handle.add(saddle)

  const barrel = stampSlot(
    new Mesh(
      new CylinderGeometry(barrelRadius, barrelRadius, barrelLength + rootInset, 16),
      applianceMaterial,
    ),
    'appliance',
  )
  barrel.name = `${name}-faucet-handle-barrel`
  barrel.rotation.z = Math.PI / 2
  barrel.position.set((barrelLength - rootInset) / 2, 0, 0)
  barrel.castShadow = true
  handle.add(barrel)

  const endCapThickness = 0.007
  const endCap = stampSlot(
    new Mesh(
      new CylinderGeometry(barrelRadius * 1.03, barrelRadius * 1.03, endCapThickness, 16),
      applianceMaterial,
    ),
    'appliance',
  )
  endCap.name = `${name}-faucet-handle-cap`
  endCap.rotation.z = Math.PI / 2
  endCap.position.set(barrelLength + endCapThickness * 0.35, 0, 0)
  endCap.castShadow = true
  handle.add(endCap)

  const pinRadius = 0.0042
  const pinHeight = 0.072
  const pinX = barrelLength - 0.012
  const pin = stampSlot(
    new Mesh(new CylinderGeometry(pinRadius, pinRadius, pinHeight, 14), applianceMaterial),
    'appliance',
  )
  pin.name = `${name}-faucet-handle-pin`
  pin.position.set(pinX, barrelRadius + pinHeight / 2 - 0.001, 0)
  pin.castShadow = true
  handle.add(pin)

  const pinCapHeight = 0.003
  const pinCap = stampSlot(
    new Mesh(new CylinderGeometry(pinRadius, pinRadius, pinCapHeight, 14), applianceMaterial),
    'appliance',
  )
  pinCap.name = `${name}-faucet-handle-pin-tip`
  pinCap.position.set(pinX, barrelRadius + pinHeight + pinCapHeight / 2 - 0.001, 0)
  pinCap.castShadow = true
  handle.add(pinCap)

  group.add(handle)
}

function addFaucet(
  group: Group,
  x: number,
  z: number,
  rimY: number,
  name: string,
  applianceMaterial: Material,
) {
  const bodyTopY = rimY + FAUCET_BODY_HEIGHT
  const riserTopY = rimY + FAUCET_RISER_TOP
  const reach = FAUCET_ARC_RADIUS * 2

  // Round base flare where the body meets the countertop.
  const flare = stampSlot(
    new Mesh(
      new CylinderGeometry(FAUCET_BODY_RADIUS + 0.002, FAUCET_BASE_RADIUS, 0.008, 16),
      applianceMaterial,
    ),
    'appliance',
  )
  flare.name = `${name}-faucet-escutcheon`
  flare.position.set(x, rimY + 0.004, z)
  flare.castShadow = true
  group.add(flare)

  // Mixer body: straight Ø52mm column; riser, spout, and handle grow from it.
  const body = stampSlot(
    new Mesh(
      new CylinderGeometry(FAUCET_BODY_RADIUS, FAUCET_BODY_RADIUS, FAUCET_BODY_HEIGHT, 16),
      applianceMaterial,
    ),
    'appliance',
  )
  body.name = `${name}-faucet-base`
  body.position.set(x, rimY + FAUCET_BODY_HEIGHT / 2, z)
  body.castShadow = true
  group.add(body)

  // Domed shoulder capping the body.
  const shoulder = stampSlot(
    new Mesh(new SphereGeometry(FAUCET_BODY_RADIUS, 12, 8), applianceMaterial),
    'appliance',
  )
  shoulder.name = `${name}-faucet-shoulder`
  shoulder.scale.y = 0.5
  shoulder.position.set(x, bodyTopY, z)
  shoulder.castShadow = true
  group.add(shoulder)

  // Taper collar easing the Ø52 body into the Ø25 spout tube.
  const collarHeight = 0.022
  const collar = stampSlot(
    new Mesh(
      new CylinderGeometry(FAUCET_TUBE_RADIUS, FAUCET_BODY_RADIUS * 0.62, collarHeight, 20),
      applianceMaterial,
    ),
    'appliance',
  )
  collar.name = `${name}-faucet-collar`
  collar.position.set(x, bodyTopY + collarHeight / 2, z)
  collar.castShadow = true
  group.add(collar)

  // Straight riser from the collar up to where the arc begins (~55% of height).
  const riserLength = riserTopY - (bodyTopY + collarHeight) + 0.002
  const riser = stampSlot(
    new Mesh(
      new CylinderGeometry(FAUCET_TUBE_RADIUS, FAUCET_TUBE_RADIUS, riserLength, 18),
      applianceMaterial,
    ),
    'appliance',
  )
  riser.name = `${name}-faucet-riser`
  riser.position.set(x, bodyTopY + collarHeight + riserLength / 2 - 0.001, z)
  riser.castShadow = true
  group.add(riser)

  // Gooseneck: half-torus from the riser top over the apex (~400mm above
  // deck) and back down toward the bowl (+Z).
  const gooseneck = stampSlot(
    new Mesh(
      new TorusGeometry(FAUCET_ARC_RADIUS, FAUCET_TUBE_RADIUS, 8, 20, Math.PI),
      applianceMaterial,
    ),
    'appliance',
  )
  gooseneck.name = `${name}-faucet-gooseneck`
  gooseneck.rotation.y = Math.PI / 2
  gooseneck.position.set(x, riserTopY, z + FAUCET_ARC_RADIUS)
  gooseneck.castShadow = true
  group.add(gooseneck)

  // Down-leg: short tube, dark dock seam, then the conical pull-down spray
  // head. Outlet lands ~240mm above the deck per spec.
  const spoutZ = z + reach
  const downTubeLength = 0.02
  const downTube = stampSlot(
    new Mesh(
      new CylinderGeometry(FAUCET_TUBE_RADIUS, FAUCET_TUBE_RADIUS, downTubeLength, 18),
      applianceMaterial,
    ),
    'appliance',
  )
  downTube.name = `${name}-faucet-spout`
  downTube.position.set(x, riserTopY - downTubeLength / 2, spoutZ)
  downTube.castShadow = true
  group.add(downTube)

  const seamHeight = 0.005
  const seam = stampSlot(
    new Mesh(
      new CylinderGeometry(
        FAUCET_TUBE_RADIUS + 0.0008,
        FAUCET_TUBE_RADIUS + 0.0008,
        seamHeight,
        18,
      ),
      applianceMaterial,
    ),
    'appliance',
  )
  seam.name = `${name}-faucet-spray-seam`
  seam.position.set(x, riserTopY - downTubeLength - seamHeight / 2, spoutZ)
  group.add(seam)

  const headLength = 0.032
  const headTopY = riserTopY - downTubeLength - seamHeight
  const sprayHead = stampSlot(
    new Mesh(
      new CylinderGeometry(FAUCET_TUBE_RADIUS + 0.0005, 0.019, headLength, 20),
      applianceMaterial,
    ),
    'appliance',
  )
  sprayHead.name = `${name}-faucet-spray-head`
  sprayHead.position.set(x, headTopY - headLength / 2, spoutZ)
  sprayHead.castShadow = true
  group.add(sprayHead)

  const faceHeight = 0.008
  const sprayFace = stampSlot(
    new Mesh(new CylinderGeometry(0.019, 0.018, faceHeight, 20), applianceMaterial),
    'appliance',
  )
  sprayFace.name = `${name}-faucet-aerator`
  sprayFace.position.set(x, headTopY - headLength - faceHeight / 2, spoutZ)
  group.add(sprayFace)

  addFaucetHandle(
    group,
    x + FAUCET_BODY_RADIUS - 0.016,
    rimY + FAUCET_BODY_HEIGHT * 0.76,
    z,
    name,
    applianceMaterial,
  )
}

/**
 * Undermount sink: basin shells + faucet, positioned under a countertop
 * opening the caller has already cut via {@link cutSinkIntoCountertop}.
 * `rimY` is the underside of the countertop (= carcass top);
 * `countertopThickness` is the effective slab thickness above the rim (the
 * parent run's when the module doesn't own its countertop).
 */
export function addSinkCompartment(
  group: Group,
  bowls: SinkBowlSpec[],
  centerX: number,
  centerZ: number,
  rimY: number,
  countertopThickness: number,
  index: number,
  applianceMaterial: Material,
) {
  const name = `cabinet-sink-${index}`
  for (const [bowlIndex, bowl] of bowls.entries()) {
    addBasinShell(group, bowl, centerX, centerZ, rimY, `${name}-${bowlIndex}`, applianceMaterial)
  }

  const faucet = sinkFaucetFootprint(bowls)
  const faucetX = centerX + faucet.x
  const faucetZ = centerZ + faucet.z
  addFaucet(group, faucetX, faucetZ, rimY + countertopThickness, name, applianceMaterial)
}
