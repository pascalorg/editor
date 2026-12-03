import { ElementNode, ElementTypeNode } from '@pascal-app/core'
import type { NodeRenderDefinition } from '../definition-contributions'
import { staticBatchable } from '../shared/node-batch/batchable'
import { renderPlainGeometry } from '../shared/render-plain-geometry'
import { buildPlainElementGeometry } from './plain-geometry'

export const elementRenderDefinition: NodeRenderDefinition<typeof ElementNode> & {
  kind: 'element'
} = {
  kind: 'element',
  extensions: { 'pascal:viewer': { family: 'other' } },
  schema: ElementNode,
  schemaVersion: 1,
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
    shape: { kind: 'recipe', recipeId: 'pascal:box', version: 1 },
  }),
  capabilities: { selectable: { hitVolume: 'mesh' }, batchable: staticBatchable, deletable: true },
  geometry: renderPlainGeometry(buildPlainElementGeometry),
  presentation: { label: 'Element', icon: { kind: 'iconify', name: 'lucide:box' } },
}
export const elementTypeRenderDefinition: NodeRenderDefinition<typeof ElementTypeNode> & {
  kind: 'element-type'
} = {
  kind: 'element-type',
  extensions: { 'pascal:viewer': { family: null } },
  rendersChildren: false,
  schema: ElementTypeNode,
  schemaVersion: 1,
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
    shape: { kind: 'none' },
  }),
  capabilities: {},
  presentation: { label: 'Element type', icon: { kind: 'iconify', name: 'lucide:box' } },
}
