'use client'

import type { AnyNodeDefinition, Plugin } from '@pascal-app/core'
import type { ViewerContribution } from '@pascal-app/viewer'
import { type Mesh, type Object3D, Vector3 } from 'three'

const bed = new Vector3()

/** The lowest point of a pool's shell. */
function poolBed(pool: Object3D): number {
  const floor = pool.getObjectByName('pool-shell-floor') as Mesh | undefined
  if (!floor) return Number.NEGATIVE_INFINITY
  if (!floor.geometry.boundingBox) floor.geometry.computeBoundingBox()
  return bed.copy(floor.geometry.boundingBox!.min).applyMatrix4(floor.matrixWorld).y
}

function poolWaterBodies(_node: unknown, object: Object3D) {
  const sheet = object.getObjectByName('pool-water') as Mesh | undefined
  return sheet ? [{ mesh: sheet, open: false, bedY: () => poolBed(object) }] : []
}

function withWaterBody(definition: AnyNodeDefinition): AnyNodeDefinition {
  if (definition.kind !== 'pool:pool') return definition
  const existing = definition.extensions?.['pascal:viewer'] as ViewerContribution | undefined
  if (existing?.waterBodies) return definition
  return {
    ...definition,
    extensions: {
      ...definition.extensions,
      'pascal:viewer': {
        ...existing,
        waterBodies: poolWaterBodies,
      } satisfies ViewerContribution,
    },
  } as AnyNodeDefinition
}

/**
 * Until `@pascal-app/plugin-pool` declares `extensions['pascal:viewer'].waterBodies` itself,
 * attach it where the app registers the plugin so underwater detection works without viewer
 * hardcoding.
 */
export function withPoolWaterBodies(plugin: Plugin): Plugin {
  if (!plugin.nodes) return plugin
  return { ...plugin, nodes: plugin.nodes.map(withWaterBody) }
}
