import { z } from 'zod'
import { BaseNode, nodeType, objectId } from '../base'
import {
  TREE_BARKS,
  TREE_DEFAULT_BRANCH_DENSITY,
  TREE_FORMS,
  TREE_LEAF_SCALE,
  TREE_LIMITS,
  TREE_SEASONS,
  TREE_TRUNK_THICKNESS,
  TREE_WEATHERS,
} from './tree-limits'

export {
  TREE_BARKS,
  TREE_FORMS,
  TREE_LEAF_SCALE,
  TREE_LIMITS,
  TREE_SEASONS,
  TREE_TRUNK_THICKNESS,
  TREE_WEATHERS,
}

const coordinate = z
  .number()
  .finite()
  .min(-TREE_LIMITS.maxCoordinate)
  .max(TREE_LIMITS.maxCoordinate)

export const TreeNode = BaseNode.extend({
  id: objectId('tree'),
  type: nodeType('tree'),
  position: z.tuple([coordinate, z.literal(0), coordinate]).default([0, 0, 0]),
  form: z.enum(TREE_FORMS).default('round'),
  heightM: z.number().finite().min(TREE_LIMITS.minHeight).max(TREE_LIMITS.maxHeight).default(8),
  spreadM: z.number().finite().min(TREE_LIMITS.minSpread).max(TREE_LIMITS.maxSpread).optional(),
  foliage: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .default('#609343'),
  density: z.number().finite().min(0).max(1).default(0.85),
  branchDensity: z.number().finite().min(0).max(1).default(TREE_DEFAULT_BRANCH_DENSITY),
  leafScale: z
    .number()
    .finite()
    .min(TREE_LEAF_SCALE.min)
    .max(TREE_LEAF_SCALE.max)
    .default(TREE_LEAF_SCALE.default),
  trunkThickness: z
    .number()
    .finite()
    .min(TREE_TRUNK_THICKNESS.min)
    .max(TREE_TRUNK_THICKNESS.max)
    .default(TREE_TRUNK_THICKNESS.default),
  bark: z.enum(TREE_BARKS).default('pear'),
  season: z.enum(TREE_SEASONS).default('summer'),
  weather: z.enum(TREE_WEATHERS).default('none'),
  seed: z.number().int().min(-2147483648).max(2147483647).default(1),
  gen: z.literal(1).default(1),
}).describe(
  'A seeded procedural tree owned by a Site. Position is a Site XZ ground anchor with stored Y zero; ground supplies elevation. Height and crown width are metres. Omitted spreadM follows form and height. Foliage is a six-digit hex colour; density zero is bare winter wood. Branch density scales how many limbs and twigs grow; 0.5 is the natural habit. Leaf scale multiplies leaf size; 1 is natural. Trunk thickness multiplies trunk and branch thickness together; 1 is natural. Bark picks the trunk material; pear, the default, is the original bark. Season spring, summer, autumn or winter turns the leaves: fresh in spring, autumn colours, bare deciduous wood in winter; conifers, palms, cypresses, umbrella pines and olives keep their leaves. Weather none, rain or snow wets the tree or lays snow on what faces the sky, in any season. Gen pins the branching rule.',
)

export type TreeNode = z.infer<typeof TreeNode>
