import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeDefinition,
  BoxVentNode,
  CupolaNode,
  DownspoutNode,
  EyebrowVentNode,
  GutterNode,
  nodeRegistry,
  RidgeVentNode,
  RoofNode,
  RoofSegmentNode,
  registerNode,
  SkylightNode,
  SolarPanelNode,
  TurbineVentNode,
  worldPose,
} from '@pascal-app/core'
import { getRoofOuterSurfaceFrameAtPoint } from '@pascal-app/viewer/geometry'
import { Matrix4, Quaternion, Vector3 } from 'three'
import { boxVentDefinition } from '../box-vent/definition'
import { cupolaDefinition } from '../cupola/definition'
import { downspoutDefinition } from '../downspout/definition'
import { downspoutSegmentLocalPose } from '../downspout/plain-geometry'
import { eyebrowVentDefinition } from '../eyebrow-vent/definition'
import { gutterDefinition } from '../gutter/definition'
import { resolveGutterOutletById } from '../gutter/outlet-lookup'
import { gutterSegmentLocalPose } from '../gutter/plain-geometry'
import { ridgeVentDefinition } from '../ridge-vent/definition'
import { ridgeVentSegmentLocalPose } from '../ridge-vent/plain-geometry'
import { slopeSeatedSegmentLocalPose } from '../shared/roof-accessory-plain'
import { surfaceQuatFromNormal } from '../shared/roof-surface'
import { skylightDefinition } from '../skylight/definition'
import { solarPanelDefinition } from '../solar-panel/definition'
import { solarPanelSegmentLocalPose } from '../solar-panel/plain-geometry'
import { turbineVentDefinition } from '../turbine-vent/definition'

// Each roof-hosted kind's document frame against what its renderer mounts:
// <group position={segment.position} rotation-y={segment.rotation}>
//   <group position={pose.position} quaternion|rotation-y={pose…}>  (the registered object)
// under the roof's own group. The document pose must equal that object's world matrix.

const yAxis = new Vector3(0, 1, 0)
let restore = () => {}
beforeEach(() => {
  restore = nodeRegistry._snapshot()
  for (const definition of [
    boxVentDefinition,
    eyebrowVentDefinition,
    turbineVentDefinition,
    cupolaDefinition,
    ridgeVentDefinition,
    solarPanelDefinition,
    skylightDefinition,
    gutterDefinition,
    downspoutDefinition,
  ])
    registerNode(definition as AnyNodeDefinition)
})
afterEach(() => restore())

const roof = RoofNode.parse({ position: [4, 0, -2], rotation: 0.4 })
const segment = RoofSegmentNode.parse({
  parentId: roof.id,
  position: [1, 0, 0.5],
  rotation: 0.3,
  roofType: 'gable',
  pitch: 35,
  width: 6,
  depth: 5,
})

const segmentGroup = () =>
  new Matrix4()
    .makeRotationY(roof.rotation)
    .setPosition(...roof.position)
    .multiply(new Matrix4().makeRotationY(segment.rotation).setPosition(...segment.position))

function expectPose(node: AnyNode, extra: AnyNode[], rendered: Matrix4) {
  const nodes = Object.fromEntries([roof, segment, node, ...extra].map((n) => [n.id, n]))
  const pose = worldPose(node.id, nodes)!
  const world = segmentGroup().multiply(rendered)
  const e = world.elements
  for (const [i, column] of [0, 4, 8].entries())
    for (let k = 0; k < 3; k++) expect(pose.axes[i]![k]!).toBeCloseTo(e[column + k]!, 6)
  for (let k = 0; k < 3; k++) expect(pose.position[k]!).toBeCloseTo(e[12 + k]!, 6)
}

const on = { parentId: segment.id, roofSegmentId: segment.id }
const at = { position: [0.8, 0.1, 1.2] as [number, number, number], rotation: 0.5 }

test.each([
  ['box-vent', BoxVentNode],
  ['eyebrow-vent', EyebrowVentNode],
  ['turbine-vent', TurbineVentNode],
  ['cupola', CupolaNode],
] as const)('%s: seated on the slope, then yawed', (_kind, schema) => {
  const node = schema.parse({ ...on, ...at }) as AnyNode
  const pose = slopeSeatedSegmentLocalPose(at.position, at.rotation, segment)
  expectPose(node, [], pose.matrix)
})

test('ridge vent: on the ridge line, lifted', () => {
  const node = RidgeVentNode.parse({ ...on, position: [0.5, 0, 0.3] })
  const pose = ridgeVentSegmentLocalPose(node, segment)
  expectPose(node, [], pose.matrix)
})

test('solar panel: on the outer surface, tilted to it', () => {
  const node = SolarPanelNode.parse({ ...on, ...at, rotation: 0.2 })
  expectPose(node, [], solarPanelSegmentLocalPose(node, segment).matrix)
})

test('skylight: on the outer surface (deck and shingles), tilted, then yawed', () => {
  const node = SkylightNode.parse({ ...on, position: [0.4, 0, 1], rotation: 0.25 })
  const surface = getRoofOuterSurfaceFrameAtPoint(segment, 0.4, 1)
  const quaternion = surfaceQuatFromNormal(surface.normal, new Quaternion()).multiply(
    new Quaternion().setFromAxisAngle(yAxis, 0.25),
  )
  const rendered = new Matrix4().compose(
    new Vector3(0.4, surface.point.y, 1),
    quaternion,
    new Vector3(1, 1, 1),
  )
  expectPose(node, [], rendered)
})

test('gutter on the eave, and its downspout at the gutter outlet', () => {
  const gutter = GutterNode.parse({
    ...on,
    position: [0, 0, 2.5],
    rotation: 0.1,
    outlets: [{ id: 'outlet_a', offset: 0.5, diameter: 0.07 }],
  })
  expectPose(gutter, [], gutterSegmentLocalPose(gutter, segment).matrix)
  const downspout = DownspoutNode.parse({ ...on, gutterId: gutter.id, outletId: 'outlet_a' })
  const outlet = resolveGutterOutletById(gutter, 'outlet_a')!
  expect(outlet).not.toBeNull()
  expectPose(downspout, [gutter], downspoutSegmentLocalPose(gutter, segment, outlet).matrix)
})
