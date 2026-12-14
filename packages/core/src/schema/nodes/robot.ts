import dedent from 'dedent'
import { z } from 'zod'
import { AssetUrl } from '../asset-url'
import { BaseNode, nodeType, objectId } from '../base'
import { SurfaceBinding } from '../intent'

/**
 * Where a robot's description (what draws and articulates it) comes from, referenced the way an
 * item references its catalog asset. Core never resolves it: the robot kind's resolver and the
 * host do.
 */
export const RobotDescriptionRef = z.object({
  /**
   * The catalog that issued it. `pascal`: a description the robot kind ships (resolved with no
   * network). Any other value names a catalog the host resolves, or `file` for a file a person
   * brought.
   */
  source: z.string().min(1),
  /** Its entry in that catalog. */
  id: z.string().min(1),
  /** URDF today; room for other description formats later. */
  format: z.literal('urdf').default('urdf'),
  /** The URDF file, when the reference carries it. */
  url: AssetUrl.optional(),
  /** ROS package roots: `package://<name>/…` resolves under `packages[name]`. */
  packages: z.record(z.string().min(1), AssetUrl).optional(),
})

export type RobotDescriptionRef = z.infer<typeof RobotDescriptionRef>

export const RobotNode = BaseNode.extend({
  id: objectId('robot'),
  surfaceBinding: SurfaceBinding.optional(),
  surfaceRotation: z.number().finite().optional(),
  type: nodeType('robot'),
  /** Level-local metres. Y is the height above the floor under it (0 = standing). */
  position: z.tuple([z.number(), z.number(), z.number()]).default([0, 0, 0]),
  /** Yaw about +Y, radians: a positive yaw turns +X toward −Z. */
  rotation: z.number().default(0),
  /** What the robot is: a namespaced id (`maker:model`). */
  embodiment: z.string().min(1).default('pascal:sample-arm'),
  /** What draws and articulates it. */
  description: RobotDescriptionRef.default({ source: 'pascal', id: 'sample-arm', format: 'urdf' }),
  /**
   * The authored rest or docking pose: URDF joint name → radians (revolute, continuous) or metres
   * (prismatic). Absent joints rest at 0.
   */
  jointValues: z.record(z.string(), z.number()).default({}),
  // Persisted slab-support host — see ItemNode.supportSlabId for the rules.
  supportSlabId: z.string().optional(),
}).describe(dedent`
  Robot: a robot standing in the building, as a person placed it. Stores only what is authored:
  - position: level-local metres; Y is its height above the floor under it (0 stands on it; a drone
    parks higher and keeps that height when moved)
  - rotation: yaw about +Y in radians
  - embodiment: what the robot is, a namespaced id (maker:model)
  - description: the catalog reference that draws and articulates it ({ source, id, format: 'urdf',
    url?, packages? }); source 'pascal' is shipped with the editor, any other source is resolved by
    the host
  - jointValues: its rest pose, URDF joint name → radians (revolute, continuous) or metres
    (prismatic); joints not listed rest at 0
  Live state (joint state over time, velocities, telemetry, battery, task) is never stored.
`)

export type RobotNode = z.infer<typeof RobotNode>
