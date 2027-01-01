import type { Group, Mesh } from 'three'
import type { CompilerIdentityTable } from './identity'
import type { Page } from './page-mesh'
import type { CompilerSlot } from './types'

/** The published parts, with the pages and storeys that draw them. */
export interface CompiledParts {
  readonly root: Group
  readonly identity: CompilerIdentityTable
  readonly storeys: ReadonlyMap<string, Group>
  readonly pages: ReadonlyMap<number, Page>
  readonly stats: { boundsPages: number; boundsParts: number }
  pageGeneration: number
  proxy(slot: CompilerSlot): Mesh
}
