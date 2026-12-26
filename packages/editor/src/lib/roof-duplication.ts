'use client'

import {
  type AnyNode,
  type AnyNodeId,
  cloneNodesInto,
  collectionIdsOf,
  collectSubtree,
  hasNativeTrait,
  isNativeRoofSegment,
  nodeRegistry,
  type RoofNode,
  type RoofSegmentNode,
  useScene,
} from '@pascal-app/core'
import { parseStoredNode } from '@pascal-app/core/scene-migrations'
import { useViewer } from '@pascal-app/viewer'
import useEditor from '../store/use-editor'
import { putAway } from './in-hand'

type DuplicateRoofMode = 'select' | 'move'

type DuplicateRoofOptions = {
  mode?: DuplicateRoofMode
  offset?: [number, number, number]
  parentId?: AnyNodeId
}

type DuplicateRoofResult = {
  roof: RoofNode
  segmentIds: RoofSegmentNode['id'][]
}

function stripDuplicateFlags(metadata: unknown) {
  if (typeof metadata !== 'object' || metadata === null || Array.isArray(metadata)) {
    return metadata
  }

  const nextMeta = { ...(metadata as Record<string, unknown>) }
  delete nextMeta.isNew
  delete nextMeta.isTransient
  return nextMeta
}

function buildDuplicateMetadata(metadata: unknown) {
  const cleaned = stripDuplicateFlags(metadata)
  if (typeof cleaned !== 'object' || cleaned === null || Array.isArray(cleaned)) {
    return { isNew: true }
  }

  return {
    ...cleaned,
    isNew: true,
  }
}

export function duplicateRoofSubtree(
  sourceRoofId: AnyNodeId,
  options: DuplicateRoofOptions = {},
): DuplicateRoofResult {
  putAway()
  const { mode = 'move', offset = [1, 0, 1], parentId: explicitParentId } = options

  const scene = useScene.getState()
  const sourceRoof = scene.nodes[sourceRoofId]

  if (!hasNativeTrait(sourceRoof, 'canopy')) {
    throw new Error(`Node "${sourceRoofId}" is not a roof`)
  }

  const parentId = explicitParentId ?? (sourceRoof.parentId as AnyNodeId | null)
  if (!parentId) {
    throw new Error(`Roof "${sourceRoofId}" is missing a parent level`)
  }

  const subtree = collectSubtree(scene.nodes, sourceRoof.id)!
  const clones = cloneNodesInto(
    [subtree.root, ...subtree.descendants],
    {
      rootId: sourceRoof.id,
      parentId,
      position: [
        sourceRoof.position[0] + offset[0],
        sourceRoof.position[1] + offset[1],
        sourceRoof.position[2] + offset[2],
      ],
    },
    (id) => scene.nodes[id],
  )
  const sources = new Map([...clones.idMap].map(([source, copy]) => [copy, source]))
  const byId = new Map(clones.nodes.map((copy) => [copy.id, copy]))
  const get = (id: string) => byId.get(id) ?? scene.nodes[id]
  const roofClone = parseStoredNode(clones.nodes[0]!, get) as RoofNode
  const segmentIds: RoofSegmentNode['id'][] = []
  scene.createNodes(
    clones.nodes.map((copy) => {
      const node = (parseStoredNode(copy, get) ??
        nodeRegistry.forNode(copy)?.schema.parse(copy) ??
        copy) as AnyNode
      if (isNativeRoofSegment(node) && node.parentId === roofClone.id) segmentIds.push(node.id)
      if (node.id === roofClone.id || node.parentId === roofClone.id)
        node.metadata = buildDuplicateMetadata(node.metadata)
      return {
        node,
        parentId: node.parentId as AnyNodeId,
        collectionIds: collectionIdsOf(scene.collections, sources.get(node.id)!),
      }
    }),
  )

  const nextScene = useScene.getState()
  const createdRoof = nextScene.nodes[roofClone.id as AnyNodeId]
  if (!hasNativeTrait(createdRoof, 'canopy')) {
    throw new Error(`Duplicated roof "${roofClone.id}" was not created`)
  }

  const createdParent = nextScene.nodes[parentId]
  const parentChildIds =
    createdParent && 'children' in createdParent && Array.isArray(createdParent.children)
      ? (createdParent.children as AnyNodeId[])
      : null
  if (!(createdParent && parentChildIds?.includes(createdRoof.id as AnyNodeId))) {
    throw new Error(`Duplicated roof "${createdRoof.id}" was not linked to parent "${parentId}"`)
  }

  const createdChildIds = (createdRoof.children ?? []) as AnyNodeId[]
  const missingChildId = roofClone.children.find(
    (childId) => !createdChildIds.includes(childId as AnyNodeId),
  )
  if (missingChildId) {
    throw new Error(
      `Duplicated roof "${createdRoof.id}" is missing cloned child "${missingChildId}"`,
    )
  }

  const invalidSegment = segmentIds.find((segmentId) => {
    const segment = nextScene.nodes[segmentId as AnyNodeId]
    return !isNativeRoofSegment(segment) || segment.parentId !== createdRoof.id
  })
  if (invalidSegment) {
    throw new Error(
      `Duplicated roof segment "${invalidSegment}" was not linked to roof "${createdRoof.id}"`,
    )
  }

  const setSelection = useViewer.getState().setSelection
  if (mode === 'select') {
    setSelection({ selectedIds: [createdRoof.id] })
  } else {
    useEditor.getState().setMovingNode(createdRoof)
    setSelection({ selectedIds: [] })
  }

  return {
    roof: createdRoof,
    segmentIds,
  }
}

export function clearRoofDuplicateMetadata(
  roofId: AnyNodeId,
  updates: Partial<Pick<RoofNode, 'position' | 'rotation' | 'metadata' | 'visible'>> = {},
) {
  const scene = useScene.getState()
  const roofNode = scene.nodes[roofId]
  if (!hasNativeTrait(roofNode, 'canopy')) {
    return
  }

  const nodeUpdates: { id: AnyNodeId; data: Record<string, unknown> }[] = [
    {
      id: roofId,
      data: {
        ...updates,
        metadata:
          updates.metadata !== undefined
            ? stripDuplicateFlags(updates.metadata)
            : stripDuplicateFlags(roofNode.metadata),
      },
    },
  ]

  for (const childId of roofNode.children ?? []) {
    const childNode = scene.nodes[childId as AnyNodeId]
    if (!childNode) {
      continue
    }

    nodeUpdates.push({
      id: childNode.id as AnyNodeId,
      data: {
        metadata: stripDuplicateFlags(childNode.metadata),
      },
    })
  }

  scene.updateNodes(nodeUpdates as { id: AnyNodeId; data: Partial<RoofNode | RoofSegmentNode> }[])
}
