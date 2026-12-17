import { afterEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  DormerNode,
  RoofSegmentNode,
  useLiveNodeOverrides,
  useScene,
  WindowNode,
} from '@pascal-app/core'
import { Euler, Matrix4, Quaternion, Vector3 } from 'three'
import { documentFrameMatrix, handleDragFrame } from './handle-frame'

const original = useScene.getState()
afterEach(() => {
  useLiveNodeOverrides.getState().clearAll()
  useScene.setState(original)
})
const matrix = (position: number[], yaw: number) =>
  new Matrix4().compose(
    new Vector3(...position),
    new Quaternion().setFromEuler(new Euler(0, yaw, 0)),
    new Vector3(1, 1, 1),
  )

test('a dormer side-face handle resolves its exact document frame without any rendered object', () => {
  const segment = RoofSegmentNode.parse({ position: [4, 2, -3], rotation: 0.3 })
  const dormer = DormerNode.parse({
    parentId: segment.id,
    position: [1, 3, 2],
    rotation: -0.2,
    width: 4,
    depth: 3,
  })
  const window = WindowNode.parse({
    parentId: dormer.id,
    dormerId: dormer.id,
    dormerFace: 'right',
    position: [0.4, 1.2, 0.1],
    rotation: [0, Math.PI, 0],
  })
  useScene.setState({
    nodes: Object.fromEntries([segment, dormer, window].map((node) => [node.id, node])) as Record<
      AnyNodeId,
      AnyNode
    >,
  })
  const expected = matrix(segment.position, segment.rotation)
    .multiply(matrix(dormer.position, dormer.rotation))
    .multiply(matrix([2, 0, 0], Math.PI / 2))
    .multiply(matrix(window.position, Math.PI))
  const actual = handleDragFrame(window.id).matrixWorld
  actual.elements.forEach((value, i) => {
    expect(value).toBeCloseTo(expected.elements[i]!, 10)
  })
  // Changing the host's transient width moves the face while authored dimensions stay unchanged.
  useLiveNodeOverrides.getState().set(dormer.id, { width: 6 })
  const preview = matrix(segment.position, segment.rotation)
    .multiply(matrix(dormer.position, dormer.rotation))
    .multiply(matrix([3, 0, 0], Math.PI / 2))
    .multiply(matrix(window.position, Math.PI))
  documentFrameMatrix(window.id).elements.forEach((value, i) => {
    expect(value).toBeCloseTo(preview.elements[i]!, 10)
  })
  expect((useScene.getState().nodes[dormer.id] as typeof dormer).width).toBe(4)
})
