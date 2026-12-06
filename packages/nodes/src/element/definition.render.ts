import { ELEMENT_CLASSES, ElementNode, ElementTypeNode } from '@pascal-app/core'
import { elementFrame } from '@pascal-app/core/procedural-items'
import { FAMILY_VERSIONS } from '@pascal-app/core/scene-migrations'
import type { NodeRenderDefinition } from '../definition-contributions'
import { createGeometryWorker } from '../shared/geometry-worker'
import { staticBatchable } from '../shared/node-batch/batchable'
import { resolveRecipeDependencies } from '../shared/recipe-dependencies'
import { renderPlainGeometry } from '../shared/render-plain-geometry'
import { elementClassAt } from './capabilities'
import { buildElementFloorplan } from './floorplan'
import type { ElementGeometryDeps } from './plain-geometry'
import { buildPlainElementGeometry } from './plain-geometry'

/** The element's level when it is contained directly in one, else undefined. */
const levelParentOf = (node: ElementNode) =>
  node.containedIn?.startsWith('level_') ? node.containedIn : undefined

const CLASS_LABELS = Object.fromEntries(
  Object.entries(ELEMENT_CLASSES).map(([bimClass, { label }]) => [bimClass, label]),
)

export const elementRenderDefinition: NodeRenderDefinition<typeof ElementNode> & {
  kind: 'element'
} = {
  kind: 'element',
  frame: elementFrame,
  extensions: { 'pascal:viewer': { family: 'other' } },
  schema: ElementNode,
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
    selectable: { hitVolume: 'mesh' },
    batchable: staticBatchable,
    deletable: true,
    movable: {
      axes: ['x', 'z'],
      gridSnap: true,
      // The generic mover writes level-plan coordinates. Only an element whose parent is its
      // level stores them; hosted ([u, v, offset]) and assembly-relative poses stay put.
      override: ({ node }) =>
        node.type === 'element' && node.parentId !== levelParentOf(node) ? { axes: [] } : null,
    },
  },
  floorplan: buildElementFloorplan,
  compiledGeometry: {
    createWorker: createGeometryWorker,
    build: (input) =>
      buildPlainElementGeometry({ ...input, deps: input.deps as ElementGeometryDeps }),
    dependencies: resolveRecipeDependencies,
  },
  geometry: renderPlainGeometry((input) =>
    buildPlainElementGeometry({ ...input, node: input.node as ElementNode }),
  ),
  presentation: {
    label: 'Element',
    icon: { kind: 'iconify', name: 'lucide:box' },
    classes: {
      labels: CLASS_LABELS,
      of: (node, subId, get) => elementClassAt(node as ElementNode, subId, get),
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
