import { ZodError } from 'zod'
import {
  normalizeScene,
  parseStoredNode,
  SceneUpgradeError,
  type SceneVersionFields,
  type StoredScene,
} from '../ingress/normalize-scene'
import { HIDDEN_SITE_NOTE } from '../lib/node-visibility'
import { nodeRegistry } from '../registry'
import type { Collection } from '../schema/collections'
import { isNativeDoor, isNativeWall, isNativeWindow } from '../schema/element-base-kinds'
import { SceneMaterial } from '../schema/scene-material'
import { ANY_NODE_KINDS, AnyNode, type AnyNodeType } from '../schema/types'
import { DEFAULT_LEVEL_HEIGHT } from '../services/level-height'
import { getStoredLevelHeight } from '../services/storey'
import { getWallChordFractionAt } from '../systems/wall/wall-curve'
import { resolveWallEffectiveHeight } from '../systems/wall/wall-top'
import { checkOpeningWithinWall, formatOpeningBoundsIssue } from './opening-bounds'

export type ValidationSeverity = 'error' | 'warning'

export type ValidationIssue = {
  severity: ValidationSeverity
  code: string
  message: string
  nodeId?: string
}

export type BuildStats = {
  total: number
  byType: Partial<Record<AnyNodeType, number>>
  /** Kinds outside the static schema union but registered at runtime (plugins). */
  pluginTypes: Record<string, number>
  unknownTypes: Record<string, number>
  floorAreaM2: number
}

export type ParsedBuildJson = SceneVersionFields & {
  nodes: Record<string, unknown>
  rootNodeIds: string[]
  installedPlugins?: string[]
  /** Scene materials referenced by node `slots` (`scene:<id>`). */
  materials?: Record<string, SceneMaterial>
  /** Item collections; member nodes carry the matching `collectionIds`. */
  collections?: Record<string, Collection>
  /** The project the file was saved from, where its scripted nodes' artifacts live. */
  projectId?: string
}

export type SchemaIssue = {
  nodeId: string
  nodeType: string
  path: string
  message: string
}

export type ValidateBuildJsonResult = {
  ok: boolean
  parsed: ParsedBuildJson | null
  stats: BuildStats
  errors: ValidationIssue[]
  warnings: ValidationIssue[]
  schemaIssues: SchemaIssue[]
  schemaIssueCount: number
}

const KNOWN_TYPES = ANY_NODE_KINDS

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isCollection(value: unknown): value is Collection {
  if (!isPlainObject(value)) return false
  return (
    typeof value.id === 'string' &&
    typeof value.name === 'string' &&
    Array.isArray(value.nodeIds) &&
    value.nodeIds.every((nodeId) => typeof nodeId === 'string') &&
    (value.color === undefined || typeof value.color === 'string') &&
    (value.controlNodeId === undefined || typeof value.controlNodeId === 'string')
  )
}

function polygonAreaM2(points: ReadonlyArray<readonly [number, number]>): number {
  if (points.length < 3) return 0
  let area = 0
  for (let i = 0; i < points.length; i++) {
    const a = points[i]
    const b = points[(i + 1) % points.length]
    if (!a || !b) return 0
    area += a[0] * b[1] - b[0] * a[1]
  }
  return Math.abs(area) / 2
}

function isPointArray(value: unknown): value is ReadonlyArray<readonly [number, number]> {
  if (!Array.isArray(value)) return false
  return value.every(
    (p) =>
      Array.isArray(p) && p.length === 2 && typeof p[0] === 'number' && typeof p[1] === 'number',
  )
}

/**
 * Pre-flight validator for `{ nodes, rootNodeIds }` build JSON loaded via
 * Load Build (drag-drop, IFC converter output, hand-edited files).
 *
 * Reports issues without mutating; the scene store still owns migration
 * and orphan cleanup at import time. Hard errors mean the file is
 * structurally unusable and import should be blocked.
 */
export function validateBuildJson(input: unknown): ValidateBuildJsonResult {
  const errors: ValidationIssue[] = []
  const warnings: ValidationIssue[] = []
  const schemaIssues: SchemaIssue[] = []
  const stats: BuildStats = {
    total: 0,
    byType: {},
    pluginTypes: {},
    unknownTypes: {},
    floorAreaM2: 0,
  }

  if (!isPlainObject(input)) {
    errors.push({
      severity: 'error',
      code: 'not_an_object',
      message: 'File is not a JSON object.',
    })
    return {
      ok: false,
      parsed: null,
      stats,
      errors,
      warnings,
      schemaIssues,
      schemaIssueCount: 0,
    }
  }

  const nodesRaw = input.nodes
  const rootNodeIdsRaw = input.rootNodeIds
  const installedPluginsRaw = input.installedPlugins
  const collectionsRaw = input.collections
  const projectId = typeof input.projectId === 'string' ? input.projectId : undefined

  if (!isPlainObject(nodesRaw)) {
    errors.push({
      severity: 'error',
      code: 'missing_nodes',
      message: 'Missing or invalid "nodes" — expected an object of id → node.',
    })
  }
  if (!Array.isArray(rootNodeIdsRaw) || !rootNodeIdsRaw.every((id) => typeof id === 'string')) {
    errors.push({
      severity: 'error',
      code: 'missing_root_node_ids',
      message: 'Missing or invalid "rootNodeIds" — expected an array of node IDs.',
    })
  }

  if (errors.length > 0) {
    return {
      ok: false,
      parsed: null,
      stats,
      errors,
      warnings,
      schemaIssues,
      schemaIssueCount: 0,
    }
  }

  let canonical: StoredScene
  try {
    canonical = normalizeScene(input as StoredScene).scene
  } catch (error) {
    errors.push({
      severity: 'error',
      code: 'scene_upgrade_failed',
      message: error instanceof Error ? error.message : String(error),
    })
    if (error instanceof SceneUpgradeError && error.cause instanceof ZodError)
      for (const issue of error.cause.issues)
        schemaIssues.push({
          nodeId: error.nodeId,
          nodeType: error.family,
          path: issue.path.join('.'),
          message: issue.message,
        })
    return {
      ok: false,
      parsed: null,
      stats,
      errors,
      warnings,
      schemaIssues,
      schemaIssueCount: schemaIssues.length ? 1 : 0,
    }
  }
  const { nodes, rootNodeIds } = canonical
  const materialsRaw = canonical.materials
  const installedPlugins =
    Array.isArray(installedPluginsRaw) &&
    installedPluginsRaw.every((pluginId) => typeof pluginId === 'string')
      ? Array.from(new Set(installedPluginsRaw))
      : undefined

  if (installedPluginsRaw !== undefined && installedPlugins === undefined) {
    warnings.push({
      severity: 'warning',
      code: 'invalid_installed_plugins',
      message: 'Ignored invalid "installedPlugins" — expected an array of plugin IDs.',
    })
  }

  // Scene materials ride along with the graph: nodes reference them by
  // `scene:<id>` slot refs, so dropping the table here silently strips
  // every custom finish from the imported scene. Invalid entries are
  // skipped one by one — a bad material must not take the import down.
  //
  // DELIBERATE: `safeParse().data` NORMALIZES — defaults are injected
  // and unknown keys dropped. That is the opposite of the API boundary
  // (`apiGraphSchema` preserves unknown fields on purpose), and it is
  // chosen here because import feeds the live scene store, which only
  // understands schema-shaped materials; a hand-edited file with a
  // half-formed material should land as something the renderer can
  // draw, not round-trip garbage.
  let materials: Record<string, SceneMaterial> | undefined
  if (isPlainObject(materialsRaw)) {
    const skippedIds: string[] = []
    const kept: Record<string, SceneMaterial> = {}
    for (const [id, value] of Object.entries(materialsRaw)) {
      const result = SceneMaterial.safeParse(value)
      if (result.success) {
        kept[id] = result.data
      } else {
        skippedIds.push(id)
      }
    }
    if (Object.keys(kept).length > 0) materials = kept
    if (skippedIds.length > 0) {
      // Name the ids: the audience is hand-edited files, and a count
      // alone leaves nothing to repair by.
      warnings.push({
        severity: 'warning',
        code: 'invalid_materials',
        message: `Ignored ${skippedIds.length} invalid scene material${
          skippedIds.length === 1 ? '' : 's'
        }: ${skippedIds.join(', ')}.`,
      })
    }
  } else if (materialsRaw !== undefined) {
    warnings.push({
      severity: 'warning',
      code: 'invalid_materials',
      message: 'Ignored invalid "materials" — expected an object of id → material.',
    })
  }

  let collections: Record<string, Collection> | undefined
  if (isPlainObject(collectionsRaw)) {
    const skippedIds: string[] = []
    const kept: Record<string, Collection> = {}
    for (const [id, value] of Object.entries(collectionsRaw)) {
      if (isCollection(value)) {
        kept[id] = value
      } else {
        skippedIds.push(id)
      }
    }
    if (Object.keys(kept).length > 0) collections = kept
    if (skippedIds.length > 0) {
      warnings.push({
        severity: 'warning',
        code: 'invalid_collections',
        message: `Ignored ${skippedIds.length} invalid collection${
          skippedIds.length === 1 ? '' : 's'
        }: ${skippedIds.join(', ')}.`,
      })
    }
  } else if (collectionsRaw !== undefined) {
    warnings.push({
      severity: 'warning',
      code: 'invalid_collections',
      message: 'Ignored invalid "collections" — expected an object of id → collection.',
    })
  }

  if (nodes !== nodesRaw)
    warnings.push({
      severity: 'warning',
      code: 'auto_repaired',
      message: 'Normalized legacy scene data on import.',
    })

  if (rootNodeIds.length === 0) {
    errors.push({
      severity: 'error',
      code: 'empty_root_node_ids',
      message: '"rootNodeIds" is empty — no entry point into the scene.',
    })
  }

  // Hand-authored files hide the Site expecting the parcel to disappear; the
  // flag is accepted but reaches nothing beneath it, so say so at import.
  for (const [key, value] of Object.entries(nodes)) {
    if (!isPlainObject(value) || value.type !== 'site' || value.visible !== false) continue
    warnings.push({
      severity: 'warning',
      code: 'site_hidden',
      message: `Site "${typeof value.id === 'string' ? value.id : key}" is hidden. ${HIDDEN_SITE_NOTE}`,
    })
  }

  // Ids of nodes whose type falls outside the static schema union — plugin
  // kinds (`trees:tree`) or genuinely unknown types. The scene store accepts
  // them on load (they already round-trip through the DB fine) and they're
  // surfaced by the unknown-types warning, but a parent's strict `children`
  // id union would hard-fail over them: validate parents against a copy with
  // those ids filtered out. The imported data itself keeps them.
  const nonSchemaNodeIds = new Set<string>()
  for (const [key, value] of Object.entries(nodes)) {
    if (!isPlainObject(value)) continue
    const type = typeof value.type === 'string' ? value.type : null
    if (type && KNOWN_TYPES.has(type)) continue
    nonSchemaNodeIds.add(typeof value.id === 'string' ? value.id : key)
  }
  const withoutNonSchemaChildren = (value: Record<string, unknown>): Record<string, unknown> => {
    const children = value.children
    if (!Array.isArray(children)) return value
    if (!children.some((child) => typeof child === 'string' && nonSchemaNodeIds.has(child))) {
      return value
    }
    return {
      ...value,
      children: children.filter(
        (child) => !(typeof child === 'string' && nonSchemaNodeIds.has(child)),
      ),
    }
  }

  let validRootCount = 0
  let mismatchedKeyCount = 0
  let schemaFailureCount = 0
  // Schema-shaped copies of the nodes that passed, for the cross-node
  // geometry pass below (defaults applied, so width/height are numbers).
  const parsedNodes = new Map<string, AnyNode>()

  for (const [key, value] of Object.entries(nodes)) {
    if (!isPlainObject(value)) {
      warnings.push({
        severity: 'warning',
        code: 'node_not_object',
        message: `Node "${key}" is not an object.`,
        nodeId: key,
      })
      continue
    }

    if (value.type !== 'element-type') stats.total += 1

    const id = typeof value.id === 'string' ? value.id : null
    const type = typeof value.type === 'string' ? value.type : null
    const parentId = typeof value.parentId === 'string' ? value.parentId : null

    if (id && id !== key) {
      mismatchedKeyCount += 1
    }

    if (!type) {
      warnings.push({
        severity: 'warning',
        code: 'missing_type',
        message: `Node "${key}" has no "type" field.`,
        nodeId: key,
      })
      continue
    }

    if (KNOWN_TYPES.has(type)) {
      const t = type as AnyNodeType
      if (t !== 'element-type') stats.byType[t] = (stats.byType[t] ?? 0) + 1

      const parseResult = (() => {
        try {
          const parsed = parseStoredNode(withoutNonSchemaChildren(value), (id) => nodes[id])
          if (parsed) return { success: true as const, data: parsed as AnyNode }
        } catch (error) {
          if (error instanceof ZodError) return { success: false as const, error }
          throw error
        }
        return AnyNode.safeParse(value)
      })()
      if (parseResult.success) {
        parsedNodes.set(key, parseResult.data)
      } else {
        schemaFailureCount += 1
        const issue = parseResult.error.issues[0]
        schemaIssues.push({
          nodeId: key,
          nodeType: type,
          path: issue ? issue.path.join('.') : '',
          message: issue ? issue.message : 'schema mismatch',
        })
      }

      if (type === 'slab') {
        const polygon = (value as { polygon?: unknown }).polygon
        if (isPointArray(polygon)) {
          let area = polygonAreaM2(polygon)
          const holes = (value as { holes?: unknown }).holes
          if (Array.isArray(holes)) {
            for (const hole of holes) {
              if (isPointArray(hole)) area -= polygonAreaM2(hole)
            }
          }
          stats.floorAreaM2 += Math.max(0, area)
        }
      }
    } else {
      const registered = nodeRegistry.get(type)
      if (registered) {
        // A runtime-registered plugin kind (e.g. `trees:tree`) is a
        // first-class citizen: validate it with its own registered schema
        // instead of flagging it unknown. Files from projects whose plugin
        // is NOT loaded here still fall through to the unknown-types
        // warning below.
        stats.pluginTypes[type] = (stats.pluginTypes[type] ?? 0) + 1
        const parseResult = registered.schema.safeParse(value)
        if (!parseResult.success) {
          schemaFailureCount += 1
          const issue = parseResult.error.issues[0]
          schemaIssues.push({
            nodeId: key,
            nodeType: type,
            path: issue ? issue.path.join('.') : '',
            message: issue ? issue.message : 'schema mismatch',
          })
        }
      } else {
        stats.unknownTypes[type] = (stats.unknownTypes[type] ?? 0) + 1
      }
    }

    if (parentId && !(parentId in nodes)) {
      warnings.push({
        severity: 'warning',
        code: 'orphan_parent',
        message: `Node "${key}" has parentId "${parentId}" which is not in the file (will be dropped on import).`,
        nodeId: key,
      })
    }
  }

  // Wall-hosted openings must sit inside their wall. Schema validation
  // cannot see this (each node parses alone), and an agent authoring the
  // file by hand is the likeliest source of a door past the end of its
  // wall. Warning, not error: the scene still loads, it just looks wrong.
  for (const [key, opening] of parsedNodes) {
    if (!isNativeDoor(opening) && !isNativeWindow(opening)) continue
    const hostId = opening.parentId ?? opening.wallId
    const wall = hostId ? parsedNodes.get(hostId) : undefined
    if (!isNativeWall(wall)) continue
    const level = wall.parentId ? parsedNodes.get(wall.parentId) : undefined
    const storeyHeight =
      level?.type === 'level' ? getStoredLevelHeight(level) : DEFAULT_LEVEL_HEIGHT
    const heightAt = (station: number) =>
      resolveWallEffectiveHeight(
        wall,
        storeyHeight,
        0,
        storeyHeight,
        getWallChordFractionAt(wall, station),
      )
    const wallHeight = Math.min(
      heightAt(opening.position[0] - opening.width / 2),
      heightAt(opening.position[0] + opening.width / 2),
    )
    for (const issue of checkOpeningWithinWall(opening, wall, wallHeight)) {
      warnings.push({
        severity: 'warning',
        code: 'opening_outside_wall',
        message: `${formatOpeningBoundsIssue(issue)}.`,
        nodeId: key,
      })
    }
  }

  if (mismatchedKeyCount > 0) {
    warnings.push({
      severity: 'warning',
      code: 'key_id_mismatch',
      message: `${mismatchedKeyCount} node${mismatchedKeyCount === 1 ? '' : 's'} have a key that does not match their "id" field.`,
    })
  }

  const unknownTypeNames = Object.keys(stats.unknownTypes)
  if (unknownTypeNames.length > 0) {
    const totalUnknown = unknownTypeNames.reduce((n, t) => n + stats.unknownTypes[t]!, 0)
    warnings.push({
      severity: 'warning',
      code: 'unknown_types',
      message: `${totalUnknown} node${totalUnknown === 1 ? '' : 's'} use unknown type${unknownTypeNames.length === 1 ? '' : 's'}: ${unknownTypeNames.join(', ')}.`,
    })
  }

  if (schemaFailureCount > 0) {
    errors.push({
      severity: 'error',
      code: 'schema_failure',
      message: `${schemaFailureCount} node${schemaFailureCount === 1 ? '' : 's'} did not match the expected schema. See details below — these would cause the editor to crash on load.`,
    })
  }

  for (const id of rootNodeIds) {
    if (id in nodes) {
      validRootCount += 1
    } else {
      warnings.push({
        severity: 'warning',
        code: 'orphan_root',
        message: `Root node "${id}" is not in the file (will be ignored on import).`,
        nodeId: id,
      })
    }
  }

  if (rootNodeIds.length > 0 && validRootCount === 0) {
    errors.push({
      severity: 'error',
      code: 'no_valid_roots',
      message: 'None of the rootNodeIds point to a node in the file.',
    })
  }

  const hasBuildingOrSite = (stats.byType.building ?? 0) > 0 || (stats.byType.site ?? 0) > 0
  if (!hasBuildingOrSite) {
    warnings.push({
      severity: 'warning',
      code: 'no_building',
      message: 'No site or building node found.',
    })
  }
  if ((stats.byType.level ?? 0) === 0) {
    warnings.push({
      severity: 'warning',
      code: 'no_levels',
      message: 'No level nodes found.',
    })
  }

  const ok = errors.length === 0
  return {
    ok,
    parsed: ok
      ? {
          nodes,
          rootNodeIds,
          ...(canonical.familyVersions ? { familyVersions: canonical.familyVersions } : {}),
          ...(canonical.quarantine ? { quarantine: canonical.quarantine } : {}),
          ...(installedPlugins ? { installedPlugins } : {}),
          ...(materials ? { materials } : {}),
          ...(collections ? { collections } : {}),
          ...(projectId ? { projectId } : {}),
        }
      : null,
    stats,
    errors,
    warnings,
    schemaIssues,
    schemaIssueCount: schemaFailureCount,
  }
}
