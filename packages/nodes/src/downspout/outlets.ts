import {
  type AnyNode,
  type AnyNodeId,
  DownspoutNode,
  downspoutMount,
  type GutterNode,
  type GutterOutlet,
  type ParametricTarget,
  type ParamField,
  type ParamGroup,
  type ParamListItem,
  type ParamValues,
  writePlacementEditPlan,
} from '@pascal-app/core'
import { planDownspoutOnRun } from './placement-plan'

type Nodes = Readonly<Record<string, AnyNode>>
const OFFSET = 'outlet.offset'
const DIAMETER = 'outlet.diameter'
const END_MARGIN = 0.1

export function runDownspouts(gutter: GutterNode, nodes: Nodes): DownspoutNode[] {
  return (gutter.links ?? [])
    .map((link) => nodes[link.target])
    .filter((node): node is DownspoutNode => node?.type === 'downspout')
}

/** How far an outlet may slide either side of the run's centre. */
export function outletBound(gutter: GutterNode): number {
  return Math.max(0.05, Math.max(0.05, gutter.length) / 2 - END_MARGIN)
}

/** One detach rule for every path: an outlet moved or resized by hand stops being generated. */
export function editOutlet(gutter: GutterNode, outletId: string, patch: Partial<GutterOutlet>) {
  const bound = outletBound(gutter)
  return (gutter.outlets ?? []).map((outlet) =>
    outlet.id === outletId
      ? {
          ...outlet,
          ...patch,
          ...(patch.offset !== undefined
            ? { offset: Math.max(-bound, Math.min(bound, patch.offset)) }
            : {}),
          generatedBy: undefined,
        }
      : outlet,
  )
}

/** Removing an outlet removes the downspouts that drain it, in one change. */
export function outletRemoval(gutter: GutterNode, outletId: string, nodes: Nodes) {
  return {
    update: [
      {
        id: gutter.id as AnyNodeId,
        data: {
          outlets: (gutter.outlets ?? []).filter((outlet) => outlet.id !== outletId),
        } as Partial<AnyNode>,
      },
    ],
    delete: runDownspouts(gutter, nodes)
      .filter((downspout) => downspoutMount(downspout).outletId === outletId)
      .map((downspout) => downspout.id as AnyNodeId),
  }
}

/** The widest free stretch of the run, so repeated adds spread along it. */
function nextOutletOffset(gutter: GutterNode): number {
  const hi = outletBound(gutter)
  const lo = -hi
  const existing = (gutter.outlets ?? [])
    .map((outlet) => Math.max(lo, Math.min(hi, outlet.offset ?? 0)))
    .sort((a, b) => a - b)
  if (!existing.length) return hi
  const bounds = [lo, ...existing, hi]
  let best = { gap: -1, mid: 0 }
  for (let i = 0; i < bounds.length - 1; i++) {
    const gap = bounds[i + 1]! - bounds[i]!
    if (gap > best.gap) best = { gap, mid: (bounds[i]! + bounds[i + 1]!) / 2 }
  }
  return best.mid
}

/** The outlet's own row: its number, and ✕, which takes the outlet and its downspout together. */
function outletRow(outlet: GutterOutlet, index: number, row: Partial<ParamListItem>) {
  return {
    key: `${outlet.id}:row`,
    kind: 'list',
    items: [
      {
        key: outlet.id,
        label: /* i18n */ {
          id: 'node.gutter.outletNumber',
          message: 'Outlet {number}',
          values: { number: index + 1 },
        },
        ...row,
      },
    ],
  } satisfies ParamField<ParamValues>
}

function outletFields(gutter: GutterNode, prefix: string): ParamField<ParamValues>[] {
  const bound = outletBound(gutter)
  return [
    {
      key: `${prefix}${OFFSET}`,
      label: 'Offset',
      kind: 'number',
      unit: 'm',
      min: -bound,
      max: bound,
      step: 0.05,
    },
    {
      key: `${prefix}${DIAMETER}`,
      label: 'Diameter',
      kind: 'number',
      unit: 'm',
      min: 0.02,
      max: 0.15,
      step: 0.005,
    },
  ] as ParamField<ParamValues>[]
}

function outletPatch(patch: ParamValues, prefix: string): Partial<GutterOutlet> {
  const out: Partial<GutterOutlet> = {}
  if (`${prefix}${OFFSET}` in patch) out.offset = Number(patch[`${prefix}${OFFSET}`])
  if (`${prefix}${DIAMETER}` in patch) out.diameter = Number(patch[`${prefix}${DIAMETER}`])
  return out
}

function ownPatch(patch: ParamValues) {
  return Object.fromEntries(
    Object.entries(patch).filter(([key]) => !key.includes(OFFSET.slice(0, 7))),
  )
}

/**
 * The outlet record both drainage kinds show: the gutter lists every outlet, the downspout its own.
 * Each row edits the outlet on the gutter and ✕ removes outlet and downspout together.
 */
export function gutterOutletTarget(
  groups: readonly ParamGroup<GutterNode>[],
): ParametricTarget<GutterNode> {
  const prefixOf = (outlet: GutterOutlet) => `${outlet.id}:`
  const find = (gutter: GutterNode, key: string) =>
    (gutter.outlets ?? []).find((outlet) => key.startsWith(prefixOf(outlet)))
  return {
    groups: (gutter, { sceneApi, select }) => {
      const drains = runDownspouts(gutter, sceneApi.nodes())
      return [
        ...(groups as unknown as ParamGroup<ParamValues>[]),
        ...(gutter.outlets ?? []).map((outlet, index) => {
          const drain = drains.find((downspout) => downspoutMount(downspout).outletId === outlet.id)
          return {
            label: 'Outlet',
            fields: [
              outletRow(outlet, index, {
                ...(drain
                  ? { onSelect: () => select(drain.id as AnyNodeId) }
                  : {
                      detail: /* i18n */ {
                        id: 'node.gutter.outletUnused',
                        message: 'No downspout',
                      },
                    }),
                onRemove: () => {
                  const run = sceneApi.get<GutterNode>(gutter.id as AnyNodeId)
                  if (run) sceneApi.applyChanges?.(outletRemoval(run, outlet.id, sceneApi.nodes()))
                },
              }),
              ...outletFields(gutter, prefixOf(outlet)),
            ],
          }
        }),
      ]
    },
    value: (gutter, key) => {
      const outlet = find(gutter, key)
      if (!outlet) return (gutter as Record<string, unknown>)[key]
      return key.endsWith(OFFSET) ? (outlet.offset ?? 0) : (outlet.diameter ?? 0.07)
    },
    preview: (gutter, patch) => {
      let outlets = gutter.outlets
      for (const outlet of gutter.outlets ?? [])
        if (Object.keys(patch).some((key) => key.startsWith(prefixOf(outlet))))
          outlets = editOutlet(
            { ...gutter, outlets },
            outlet.id,
            outletPatch(patch, prefixOf(outlet)),
          )
      return {
        ...ownPatch(patch),
        ...(outlets !== gutter.outlets ? { outlets } : {}),
      } as Partial<GutterNode>
    },
    commit: (gutter, patch, { sceneApi }) => {
      const data = gutterOutletTarget(groups).preview(gutter, patch, {
        sceneApi,
        subId: null,
        select: () => {},
      })
      if (data && Object.keys(data).length) sceneApi.update(gutter.id as AnyNodeId, data)
    },
    actions: (gutter, { sceneApi, select }) => {
      return [
        {
          label: 'Add downspout',
          enabledIf: () => gutter.parentId !== null,
          onClick: (current) => {
            const run = current as GutterNode
            const segment = run.parentId ? sceneApi.nodes()[run.parentId as AnyNodeId] : undefined
            if (segment?.type !== 'roof-segment') return
            const placed = DownspoutNode.parse({ name: 'Downspout', parentId: segment.id })
            const plan = planDownspoutOnRun(
              placed,
              run,
              segment,
              nextOutletOffset(run),
              sceneApi.nodes(),
              {
                reuse: false,
              },
            )
            writePlacementEditPlan(sceneApi, plan)
            select(plan.node.id as AnyNodeId)
          },
        },
      ]
    },
  }
}

export function downspoutOutletTarget(
  groups: readonly ParamGroup<DownspoutNode>[],
): ParametricTarget<DownspoutNode> {
  const gutterOf = (downspout: DownspoutNode, nodes: Nodes) => {
    const { gutterId } = downspoutMount(downspout)
    const gutter = gutterId ? nodes[gutterId] : undefined
    return gutter?.type === 'gutter' ? gutter : undefined
  }
  return {
    groups: (downspout, { sceneApi, select }) => {
      const gutter = gutterOf(downspout, sceneApi.nodes())
      const own = groups as unknown as ParamGroup<ParamValues>[]
      const outlets = gutter?.outlets ?? []
      const index = outlets.findIndex(({ id }) => id === downspoutMount(downspout).outletId)
      const outlet = outlets[index]
      if (!gutter || !outlet) return own
      return [
        ...own,
        {
          label: 'Outlet',
          fields: [
            outletRow(outlet, index, {
              onRemove: () => {
                const run = gutterOf(downspout, sceneApi.nodes())
                if (!run) return
                sceneApi.applyChanges?.(outletRemoval(run, outlet.id, sceneApi.nodes()))
                select(run.id as AnyNodeId)
              },
            }),
            ...outletFields(gutter, ''),
          ],
        },
      ]
    },
    value: (downspout, key, { sceneApi }) => {
      if (key !== OFFSET && key !== DIAMETER) return (downspout as Record<string, unknown>)[key]
      const outlet = gutterOf(downspout, sceneApi.nodes())?.outlets.find(
        (entry) => entry.id === downspoutMount(downspout).outletId,
      )
      return key === OFFSET ? (outlet?.offset ?? 0) : (outlet?.diameter ?? 0.07)
    },
    preview: (_downspout, patch) => {
      const own = ownPatch(patch)
      return Object.keys(own).length ? (own as Partial<DownspoutNode>) : null
    },
    // The outlet lives on the gutter, so that is what shows it slide.
    previewOverrides: (downspout, patch, { sceneApi }) => {
      const gutter = gutterOf(downspout, sceneApi.nodes())
      const { outletId } = downspoutMount(downspout)
      const outlet = outletPatch(patch, '')
      if (!gutter || !outletId || !Object.keys(outlet).length) return []
      return [
        [
          gutter.id as AnyNodeId,
          { outlets: editOutlet(gutter, outletId, outlet) } as Partial<AnyNode>,
        ],
      ]
    },
    commit: (downspout, patch, { sceneApi }) => {
      const nodes = sceneApi.nodes()
      const gutter = gutterOf(downspout, nodes)
      const own = ownPatch(patch)
      const { outletId } = downspoutMount(downspout)
      const outlet = outletPatch(patch, '')
      sceneApi.applyChanges?.({
        update: [
          ...(Object.keys(own).length
            ? [
                {
                  id: downspout.id as AnyNodeId,
                  data: {
                    ...own,
                    ...('length' in own ? { lengthMode: 'manual' } : {}),
                  } as Partial<AnyNode>,
                },
              ]
            : []),
          ...(gutter && outletId && Object.keys(outlet).length
            ? [
                {
                  id: gutter.id as AnyNodeId,
                  data: {
                    outlets: editOutlet(gutter, outletId, outlet),
                  } as Partial<AnyNode>,
                },
              ]
            : []),
        ],
      })
    },
  }
}
