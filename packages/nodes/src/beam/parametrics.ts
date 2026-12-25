import {
  type BeamNode,
  type BeamTopReference,
  beamCeilingPlane,
  beamPlan,
  beamSizePresetPatch,
  beamTopElevation,
  beamTopReferencePatch,
  DEFAULT_FRAMING_POST_SIZE,
  formatLinearMeasurement,
  isNativeBeam,
  isNativeColumn,
  type ParametricDescriptor,
  type ParametricTargetContext,
  type ParamValues,
  placementEditPreview,
  queryNodes,
  writePlacementEditPlan,
} from '@pascal-app/core'
import { triggerSFX, useFloorplanMode } from '@pascal-app/editor'
import { electedPostFoot, framingPostsUnderBeam } from '../column/post-placement'
import {
  BEAM_MATERIAL_OPTIONS,
  beamSizeOptions,
  beamSizeValue,
  beamTopOptions,
  beamTopValue,
} from './panel-model'

export function beamPliesPatch(beam: Pick<BeamNode, 'width' | 'plies'>, plies: number) {
  return { plies, width: (beam.width / beam.plies) * plies }
}

function choices(key: string, label: string, options: { value: string; label: string }[]) {
  return {
    key,
    label,
    kind: 'enum' as const,
    options: options.map((o) => o.value),
    optionLabels: Object.fromEntries(options.map((o) => [o.value, o.label])),
  }
}

function edit(beam: BeamNode, patch: ParamValues, { sceneApi }: ParametricTargetContext) {
  const data = (): Partial<BeamNode> => {
    if ('plies' in patch) return beamPliesPatch(beam, Number(patch.plies))
    if ('width' in patch || 'depth' in patch) return { ...patch, size: undefined }
    if ('size' in patch)
      return patch.size === 'custom' ? {} : beamSizePresetPatch(beam, String(patch.size))
    if ('top' in patch)
      return patch.top === 'custom'
        ? {}
        : beamTopReferencePatch(sceneApi.nodes(), beam, patch.top as BeamTopReference)
    return patch
  }
  return { changes: [{ id: beam.id, data: data() }] }
}

export const beamParametrics: ParametricDescriptor<BeamNode> = {
  groups: [],
  target: {
    groups(beam, { sceneApi, display }) {
      const nodes = sceneApi.nodes()
      const imperial = display?.unit === 'imperial'
      const length = (m: number) =>
        formatLinearMeasurement(m, display?.unit ?? 'metric', display?.metricNotation ?? 'meters')
      const top = beamTopElevation(nodes, beam)
      const dimension = {
        kind: 'number' as const,
        min: 0.01,
        unit: imperial ? 'in' : 'm',
        step: imperial ? 0.005 * 0.0254 : 0.005,
        precision: imperial ? 3 : 4,
      }
      return [
        {
          label: 'Beam',
          defaultExpanded: true,
          fields: [
            choices('size', 'Size', beamSizeOptions(beamSizeValue(beam))),
            choices('material', 'Material', BEAM_MATERIAL_OPTIONS),
            { key: 'width', label: 'Width', ...dimension },
            { key: 'depth', label: 'Depth', ...dimension },
            {
              key: 'plies',
              label: 'Plies',
              kind: 'enum',
              display: 'segmented',
              options: ['1', '2', '3', '4'],
              optionLabels: { '1': '1 ply', '2': '2 plies', '3': '3 plies', '4': '4 plies' },
            },
          ],
        },
        {
          label: 'Placement',
          defaultExpanded: true,
          fields: [
            {
              key: 'placement',
              label: 'Placement',
              kind: 'enum',
              display: 'segmented',
              options: ['dropped', 'flush'],
            },
            choices('top', 'Top', beamTopOptions(beamTopValue(nodes, beam))),
            {
              key: 'topElevation',
              label: 'Top elevation',
              kind: 'number',
              step: 0.01,
              unit: 'm',
              precision: 3,
              hint: /* i18n */ {
                id: 'node.beam.panel.lengthLongItsUnderside',
                message:
                  '{length} long, underside {underside} over the floor, ceiling plane {plane}.',
                values: {
                  length: length(beamPlan(beam).length),
                  underside: length(top - beam.depth),
                  plane: length(beamCeilingPlane(nodes, beam)),
                },
              },
            },
          ],
        },
      ]
    },
    value(beam, key, { sceneApi }) {
      switch (key) {
        case 'size':
          return beamSizeValue(beam)
        case 'plies':
          return String(beam.plies)
        case 'top':
          return beamTopValue(sceneApi.nodes(), beam)
        case 'topElevation':
          return beamTopElevation(sceneApi.nodes(), beam)
        default:
          return beam[key as keyof BeamNode]
      }
    },
    preview(beam, patch, ctx) {
      return placementEditPreview(edit(beam, patch, ctx)).overrides[beam.id] ?? null
    },
    commit(beam, patch, ctx) {
      const fresh = ctx.sceneApi.get(beam.id)
      if (isNativeBeam(fresh)) writePlacementEditPlan(ctx.sceneApi, edit(fresh, patch, ctx))
    },
    actions(beam, ctx) {
      const { sceneApi } = ctx
      const actions = [
        {
          label: 'Add posts',
          onClick: (current: BeamNode) => {
            const fresh = sceneApi.get(current.id)
            if (!isNativeBeam(fresh)) return
            const nodes = sceneApi.nodes()
            const posts = fresh.parentId
              ? framingPostsUnderBeam({
                  nodes,
                  beam: fresh,
                  choices: { size: DEFAULT_FRAMING_POST_SIZE, base: 'none' },
                  foot: electedPostFoot(nodes, fresh.parentId),
                })
              : []
            if (!posts.length) {
              useFloorplanMode.getState().showNotice('No room for posts')
              return
            }
            const standing = queryNodes(nodes, { type: 'column' }).filter(
              (node) => isNativeColumn(node) && node.role === 'post',
            ).length
            writePlacementEditPlan(sceneApi, {
              creates: posts.map((post, i) => ({
                node: { ...post, name: `Post ${standing + i + 1}` },
                parentId: fresh.parentId,
              })),
            })
            triggerSFX('sfx:structure-build')
          },
        },
      ]
      if (beam.topElevation !== undefined)
        actions.unshift({
          label: 'Follow the ceiling plane',
          onClick: (current) => {
            const fresh = sceneApi.get(current.id)
            if (isNativeBeam(fresh))
              writePlacementEditPlan(sceneApi, edit(fresh, { topElevation: undefined }, ctx))
          },
        })
      return actions
    },
  },
}
