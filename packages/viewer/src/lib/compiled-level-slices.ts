import {
  type AnyNode,
  isElementNode,
  isNativeWall,
  levelPlaneWorldY,
  servesAsRoofLevel,
  verticalLevelIndexes,
} from '@pascal-app/core'
import { clipPlainGeometryToBand, type PlainGeometryResult } from '@pascal-app/core/geometry'
import { Matrix4 } from 'three'
import type { CompilerPrimitive } from '../engine/compiler/types'
import type useViewer from '../store/use-viewer'
import { resolveLevelVisibility } from '../systems/level/level-utils'

export type SlicePresentation = Pick<
  ReturnType<typeof useViewer.getState>,
  'levelMode' | 'hideLevelsAboveSelection' | 'selection' | 'levelsRevealing'
>
export type LevelSlice = { levelId: string; band: readonly [number, number] }

/** Whether a level is the roof its storeys' walls rise into, which cuts none of them. */
export function isRoofOverWalls(nodes: Record<string, AnyNode>, levelId: string): boolean {
  const level = nodes[levelId]
  return level?.type === 'level' && servesAsRoofLevel(nodes, level)
}

/** Bands use assembled world Y; presentation deltas belong to the compiler's storey groups. */
export function compiledLevelSlices(
  node: AnyNode,
  nodes: Record<string, AnyNode>,
  state: SlicePresentation,
): LevelSlice[] {
  const member = verticalLevelIndexes(nodes).members.get(node.id)
  if (!member?.crossed.length) return []
  // A gable is the wall's own top: it stays with its storey while the roof is put away.
  const crossed = isNativeWall(node)
    ? member.crossed.filter((id) => !isRoofOverWalls(nodes, id))
    : member.crossed
  if (!crossed.length) return []
  const levels = [member.baseLevel, ...crossed]
  const selected = state.selection.levelId ? nodes[state.selection.levelId] : undefined
  const assembled =
    state.levelMode !== 'exploded' &&
    levels.every((id) => {
      const level = nodes[id]
      if (level?.type !== 'level') return false
      const { visible, shadowOnly } = resolveLevelVisibility({
        levelMode: state.levelMode,
        hideAbove: state.hideLevelsAboveSelection,
        hasSelectedLevel: !!selected,
        isSelected: id === selected?.id,
        index: level.level,
        selectedIndex: selected?.type === 'level' ? selected.level : undefined,
        nodeVisible: level.visible !== false,
        revealing: state.levelsRevealing.includes(id),
      })
      return visible && !shadowOnly
    })
  if (assembled) return []
  const building = member.buildingId ? nodes[member.buildingId] : undefined
  const origin = building?.type === 'building' ? building.position[1] : 0
  // The extreme bands own the entire skirt and the miter beyond a sloped end.
  const bottom = node.type === 'wall' ? -Number.MAX_VALUE : origin + member.baseY,
    top = node.type === 'wall' ? Number.MAX_VALUE : origin + member.topY
  return levels.map((levelId, index) => ({
    levelId,
    band: [
      index ? levelPlaneWorldY(nodes, levelId)! : bottom,
      index + 1 < levels.length ? levelPlaneWorldY(nodes, levels[index + 1]!)! : top,
    ],
  }))
}

export function sliceCompiledPrimitives(
  primitives: CompilerPrimitive[],
  result: PlainGeometryResult,
  slices: readonly LevelSlice[],
): CompilerPrimitive[] {
  if (!slices.length) return primitives
  return slices.flatMap(({ levelId, band }) =>
    primitives.flatMap((primitive) => {
      const origin = new Matrix4().makeTranslation(
        primitive.frame!.elements[12]!,
        primitive.frame!.elements[13]!,
        primitive.frame!.elements[14]!,
      )
      const local = origin.clone().invert().multiply(primitive.matrix)
      const clipped = clipPlainGeometryToBand(
        {
          ...result,
          groups: undefined,
          parts: [
            {
              ...primitive.part,
              parentId: undefined,
              localMatrix: new Float64Array(local.elements),
              instanceMatrices: undefined,
              instanceKeys: undefined,
              instanceColors: undefined,
            },
          ],
        },
        [band[0] - origin.elements[13]!, band[1] - origin.elements[13]!],
      )
      return clipped.parts.map((part) => ({
        ...primitive,
        key: primitive.key.replace(primitive.address, `${primitive.address}#slice:${levelId}`),
        storeyId: levelId,
        baseStoreyId: primitive.storeyId,
        part,
        geometryHash: part.bufferHash!,
        matrix: origin,
      }))
    }),
  )
}

export function hostedSliceStorey(
  node: AnyNode,
  nodes: Record<string, AnyNode>,
  state: SlicePresentation,
  centreY: number,
): string | undefined {
  const hostId = isElementNode(node) ? (node.hostedBy?.hostId ?? node.parentId) : node.parentId
  const host = hostId ? nodes[hostId] : undefined
  if (!host) return undefined
  const slices = compiledLevelSlices(host, nodes, state)
  if (!slices.length) return undefined
  return (slices.find(({ band }) => centreY < band[1]) ?? slices[slices.length - 1])?.levelId
}
