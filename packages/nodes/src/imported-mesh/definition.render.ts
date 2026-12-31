import { storedPlacementFrame } from '@pascal-app/core'
import { FAMILY_VERSIONS } from '@pascal-app/core/scene-migrations'
import type { NodeRenderDefinition } from '../definition-contributions'
import { staticBatchable } from '../shared/node-batch/batchable'
import { buildImportedMeshFloorplan } from './floorplan'
import { buildImportedMeshGeometry } from './geometry'
import { buildPlainImportedMeshGeometry } from './plain-geometry'
import { ImportedMeshNode } from './schema'

const primitiveKeyIds = new WeakMap<ImportedMeshNode['primitives'], number>()
let nextPrimitiveKeyId = 0

function importedMeshGeometryKey(node: ImportedMeshNode): string {
  let id = primitiveKeyIds.get(node.primitives)
  if (id === undefined) {
    id = ++nextPrimitiveKeyId
    primitiveKeyIds.set(node.primitives, id)
  }
  return String(id)
}

export const importedMeshRenderDefinition: NodeRenderDefinition<typeof ImportedMeshNode> & {
  kind: 'imported-mesh'
} = {
  kind: 'imported-mesh',
  extensions: { 'pascal:viewer': { family: 'other' } },
  schemaVersion: FAMILY_VERSIONS['imported-mesh'],
  schema: ImportedMeshNode,
  frame: storedPlacementFrame,
  category: 'structure',
  defaults: () => ({
    object: 'node',
    parentId: null,
    visible: true,
    metadata: {},
    position: [0, 0, 0],
    rotation: [0, 0, 0],
    primitives: [],
  }),
  capabilities: {
    batchable: staticBatchable,
    selectable: { hitVolume: 'bbox' },
    deletable: true,
    presettable: false,
  },
  geometry: buildImportedMeshGeometry,
  geometryKey: importedMeshGeometryKey,
  compiledGeometry: {
    pure: true,
    dependencies: () => ({}),
    build: (input) => {
      const shape = buildPlainImportedMeshGeometry({ ...input, deps: {} })
      // The import's one group is the static identity root. Its triangles can be
      // packed by material without reserving a separate transform for every part.
      return {
        ...shape,
        groups: undefined,
        parts: shape.parts.map((part) => ({ ...part, parentId: undefined })),
      }
    },
  },
  floorplan: buildImportedMeshFloorplan,
  presentation: {
    label: 'Imported mesh',
    description: 'Geometry preserved from an imported model when no native Pascal shape exists.',
    icon: { kind: 'url', src: '/icons/item.webp' },
    hidden: true,
  },
  mcp: {
    description: 'Imported triangle geometry with source identity and properties in metadata.',
  },
}
