import { storedPlacementFrame } from '@pascal-app/core'
import { FAMILY_VERSIONS } from '@pascal-app/core/scene-migrations'
import type { NodeRenderDefinition } from '../definition-contributions'
import { robotBatchable } from '../shared/node-batch/batchable'
import { robotFootprint } from './extent'
import { buildRobotFloorplan } from './floorplan'
import { RobotNode } from './schema'
import { robotPlacement } from './stored-placement'

export const robotRenderDefinition: NodeRenderDefinition<typeof RobotNode> & { kind: 'robot' } = {
  kind: 'robot',
  extensions: { 'pascal:viewer': { family: 'items' } },
  schemaVersion: FAMILY_VERSIONS['robot'],
  schema: RobotNode,
  frame: storedPlacementFrame,
  category: 'furnish',
  defaults: () => ({
    object: 'node',
    parentId: null,
    visible: true,
    metadata: {},
    position: [0, 0, 0],
    rotation: 0,
    embodiment: 'pascal:sample-arm',
    description: { source: 'pascal', id: 'sample-arm', format: 'urdf' },
    jointValues: {},
  }),
  capabilities: {
    movable: {
      axes: ['x', 'z'],
      gridSnap: true,
      // Moving keeps the robot's height above the floor (a parked drone stays parked), whatever
      // surface the pointer crosses: the height is edited in the inspector.
      resolvePosition: ({ node, position }) => [
        position[0],
        robotPlacement(node as RobotNode).position[1],
        position[2],
      ],
    },
    rotatable: {
      axes: ['y'],
      snapAngles: [0, Math.PI / 4, Math.PI / 2, (3 * Math.PI) / 4, Math.PI],
    },
    deletable: true,
    selectable: { hitVolume: 'bbox' },
    // Lifted by the slab under it like other floor-placed kinds; its stored Y stays its height
    // above that floor.
    floorPlaced: { footprint: (node) => robotFootprint(node as RobotNode) },
    batchable: robotBatchable,
  },
  rendersChildren: false,
  renderer: {
    kind: 'parametric',
    module: () => import('./renderer'),
  },
  floorplan: buildRobotFloorplan,
  presentation: {
    label: 'Robot',
    description: 'A robot standing in the building: what it is, where it stands and its rest pose.',
    icon: { kind: 'url', src: '/icons/robot.svg' },
    paletteSection: 'structure',
    paletteOrder: 95,
  },
  mcp: {
    description:
      "A robot placed in the building, as authored. position: level-local metres; Y is its height above the floor under it (0 stands on it; a drone parks higher). rotation: yaw about +Y in radians (positive turns +X toward −Z); the robot's forward is its frame's +X. embodiment: what it is, a namespaced id 'maker:model'. description: the catalog reference that draws and articulates it, { source, id, format: 'urdf', url?, packages? }; source 'pascal' with id 'sample-arm' is the shipped sample arm, any other source is resolved by the host, url is the URDF file and packages maps ROS package names to their roots. jointValues: the rest pose, URDF joint name → radians (revolute, continuous) or metres (prismatic); unlisted joints rest at 0, revolute and prismatic values are held within the joint limits. Live state (joint state over time, velocities, telemetry, battery, task) is never stored on the node.",
  },
}
