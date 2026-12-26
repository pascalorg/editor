import type { ElementLike } from '@pascal-app/core'
import {
  ClassElementNode,
  ELEMENT_CLASSES,
  ElementNode,
  ElementTypeNode,
  FREE_ELEMENT_CLASSES,
  isGeneralElement,
} from '@pascal-app/core'
import { elementFrame } from '@pascal-app/core/procedural-items'
import { FAMILY_VERSIONS } from '@pascal-app/core/scene-migrations'
import type { NodeRenderDefinition } from '../definition-contributions'
import { createGeometryWorker } from '../shared/geometry-worker'
import { staticBatchable } from '../shared/node-batch/batchable'
import { resolveRecipeDependencies } from '../shared/recipe-dependencies'
import { renderPlainGeometry } from '../shared/render-plain-geometry'
import { elementClassAt } from './capabilities'
import { elementCuts } from './cuts'
import { buildElementFloorplan } from './floorplan'
import type { ElementGeometryDeps } from './plain-geometry'
import { buildPlainElementGeometry } from './plain-geometry'

/** The element's level when it is contained directly in one, else undefined. */
const levelParentOf = (node: ElementLike) =>
  node.containedIn?.startsWith('level_') ? node.containedIn : undefined

const CLASS_LABELS = Object.fromEntries(
  Object.entries(ELEMENT_CLASSES).map(([bimClass, { label }]) => [bimClass, label]),
)

export const elementRenderDefinition: NodeRenderDefinition<
  typeof ElementNode | typeof ClassElementNode
> & {
  kind: 'element'
} = {
  kind: 'element',
  intent: { top: true, base: true, plan: true },
  frame: elementFrame,
  extensions: { 'pascal:viewer': { family: 'other' } },
  schema: ElementNode,
  classKinds: { kinds: FREE_ELEMENT_CLASSES, schema: ClassElementNode },
  schemaVersion: FAMILY_VERSIONS['element'],
  category: 'structure',
  defaults: () => ({
    object: 'node',
    parentId: null,
    visible: true,
    metadata: {},
    slots: {},
    params: {},
    children: [],
    containedIn: null,
    position: [0, 0, 0],
    rotation: [0, 0, 0],
    bimClass: 'building-element-proxy',
    shapeSource: { kind: 'recipe', recipeId: 'pascal:box', version: 1 },
  }),
  capabilities: {
    cuts: elementCuts,
    selectable: { hitVolume: 'mesh' },
    batchable: staticBatchable,
    deletable: true,
    movable: {
      axes: ['x', 'z'],
      gridSnap: true,
      // The generic mover writes level-plan coordinates. Only an element whose parent is its
      // level stores them; hosted ([u, v, offset]) and assembly-relative poses stay put.
      override: ({ node }) =>
        isGeneralElement(node) && node.parentId !== levelParentOf(node) ? { axes: [] } : null,
    },
  },
  floorplan: buildElementFloorplan,
  compiledGeometry: {
    pure: true,
    createWorker: createGeometryWorker,
    build: (input) =>
      buildPlainElementGeometry({ ...input, deps: input.deps as ElementGeometryDeps }),
    dependencies: resolveRecipeDependencies,
  },
  geometry: renderPlainGeometry((input) =>
    buildPlainElementGeometry({ ...input, node: input.node as ElementLike }),
  ),
  presentation: {
    label: 'Element',
    icon: { kind: 'iconify', name: 'lucide:box' },
    classes: {
      labels: CLASS_LABELS,
      of: (node, subId, get) => elementClassAt(node as ElementLike, subId, get),
    },
  },
}
export const elementTypeRenderDefinition: NodeRenderDefinition<typeof ElementTypeNode> & {
  kind: 'element-type'
} = {
  kind: 'element-type',
  frame: () => null,
  extensions: { 'pascal:viewer': { family: null } },
  rendersChildren: false,
  schema: ElementTypeNode,
  schemaVersion: FAMILY_VERSIONS['element-type'],
  category: 'structure',
  dirtyTracking: false,
  defaults: () => ({
    object: 'node',
    parentId: null,
    visible: true,
    metadata: {},
    slots: {},
    params: {},
    paramSchema: [],
    bimClass: 'building-element-proxy',
    shapeSource: { kind: 'none' },
  }),
  capabilities: {},
  presentation: { label: 'Element type', icon: { kind: 'iconify', name: 'lucide:box' } },
}
