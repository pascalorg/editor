import {
  type AnyNode,
  BuildingNode,
  elementBaseKind,
  emitter,
  LevelNode,
  nodeRegistry,
  SiteNode,
  sceneRegistry,
  useScene,
} from '@pascal-app/core'
import type { ReactNode } from 'react'
import {
  BoxGeometry,
  Group,
  Mesh,
  MeshBasicMaterial,
  type Object3D,
  PerspectiveCamera,
  type Vector3Tuple,
} from 'three'
import {
  createWalkthroughInput,
  LiveWalkthroughController,
  type LiveWalkthroughControllerProps,
  useViewer,
} from '../../../index'
import type { ViewerContribution } from '../../../lib/viewer-contribution'
import { frames, render, settle } from './walkthrough-controller.fixture'

export function box(size: Vector3Tuple, at: Vector3Tuple = [0, 0, 0]) {
  const mesh = new Mesh(new BoxGeometry(...size), new MeshBasicMaterial())
  mesh.position.set(...at)
  return mesh
}

/** Registers a structure kind of the plugin that is not loaded here; the harness takes it back. */
export function registerStructure(
  kind: AnyNode['type'],
  schema?: unknown,
  viewer?: ViewerContribution,
) {
  nodeRegistry._register({
    kind,
    elementBase: Boolean(elementBaseKind(kind)),
    schemaVersion: elementBaseKind(kind)?.version ?? 1,
    schema,
    category: 'structure',
    defaults: () => ({}),
    capabilities: {},
    extensions: { 'pascal:viewer': viewer },
  } as never)
}

/** Registers the object that stands for a node, as its renderer does when it mounts. */
export function registerObject({ id, type }: AnyNode, object: Object3D = new Group()) {
  sceneRegistry.nodes.set(id, object)
  sceneRegistry.byType[type]!.add(id)
  return object
}

export function setNodes(nodes: AnyNode[]) {
  useScene.setState({
    nodes: Object.fromEntries(nodes.map((node) => [node.id, node])),
    rootNodeIds: [nodes[0]!.id],
  })
}

/** A walk from the origin, in the scene that `seedScene` puts there. */
export async function mountLiveWalk(
  seedScene: () => void,
  systems?: ReactNode,
  { touch = true, ...props }: LiveWalkthroughControllerProps & { touch?: boolean } = {},
) {
  if (touch) useViewer.getState().setWalkthroughInputMode('touch')
  useViewer.getState().setWalkthroughMode(true)
  const camera = new PerspectiveCamera(47)
  camera.position.set(0, 1.65, 0)
  seedScene()
  await render(
    <>
      {systems}
      <LiveWalkthroughController {...props} />
    </>,
    camera,
  )
  await settle(8)
  return camera
}

/** Walks at z = `toward` from the origin, in the lane at x. Returns how far the walker came. */
export async function walkLane(camera: PerspectiveCamera, x: number, toward = -2) {
  emitter.emit('camera-controls:apply-pose', {
    position: [x, 1.65, 0],
    target: [x, 1.65, toward],
    projection: 'perspective',
  })
  await frames(4)
  createWalkthroughInput().setMove(0, 1)
  await frames(90)
  createWalkthroughInput().setMove(0, 0)
  return camera.position.z
}

export const BUILDING = 'building_storey'
export const LEVEL = 'level_storey'

/** Puts `children` in the scene, in one building on one level. Returns what replaces them later. */
export function setStorey(children: AnyNode[]) {
  const childIds = (parentId: string) =>
    children.filter((node) => node.parentId === parentId).map((node) => node.id)
  const site = SiteNode.parse({ id: 'site_storey', children: [BUILDING] })
  const level = LevelNode.parse({ id: LEVEL, parentId: BUILDING, height: 3 })
  level.children = childIds(LEVEL) as never
  const building = BuildingNode.parse({
    id: BUILDING,
    parentId: site.id,
    children: [LEVEL, ...childIds(BUILDING)],
  })
  const frame = [site, building, level]
  const place = (nodes: AnyNode[]) => setNodes([...frame, ...nodes])
  place(children)
  for (const node of frame) registerObject(node)
  return place
}
