'use client'

import {
  type AnyNodeId,
  StairConstruction,
  type StairNode,
  type StairSegmentNode,
  usePascalI18n,
  useScene,
} from '@pascal-app/core'
import { SelectControl, SliderControl, ToggleControl } from '@pascal-app/editor'
import { useNodesFieldPreview } from '../shared/live-preview'

const OPTIONS = [
  {
    label: /* i18n */ { id: 'node.stair.constructionControls.original', message: 'Original' },
    value: 'original',
  },
  {
    label: /* i18n */ { id: 'node.stair.constructionControls.solid', message: 'Solid' },
    value: 'solid',
  },
  {
    label: /* i18n */ { id: 'node.stair.constructionControls.waist', message: 'Waist' },
    value: 'waist',
  },
  {
    label: /* i18n */ { id: 'node.stair.constructionControls.open', message: 'Open' },
    value: 'open',
  },
  {
    label: /* i18n */ {
      id: 'node.stair.constructionControls.sideStringers',
      message: 'Side stringers',
    },
    value: 'side-stringers',
  },
  {
    label: /* i18n */ {
      id: 'node.stair.constructionControls.centerStringer',
      message: 'Center stringer',
    },
    value: 'center-stringer',
  },
]

export function StairConstructionControls({
  node,
  inherited,
  structured = false,
  onChange,
}: {
  node: StairNode | StairSegmentNode
  inherited?: StairConstruction
  /** The stair has a structure: without a body of its own it draws the structure's. */
  structured?: boolean
  onChange: (construction: StairConstruction | undefined) => void
}) {
  const i18n = usePascalI18n()
  const { preview, clear } = useNodesFieldPreview()
  const effective = node.construction ?? inherited
  const update = (patch: Partial<StairConstruction>) =>
    onChange(StairConstruction.parse({ ...effective, ...patch }))
  const previewConstruction = (patch: Partial<StairConstruction>) =>
    preview([
      { id: node.id, data: { construction: StairConstruction.parse({ ...effective, ...patch }) } },
    ])
  const commitConstruction = (patch: Partial<StairConstruction>) => {
    clear()
    update(patch)
  }
  return (
    <div className="space-y-3">
      <SelectControl
        label={i18n._({ id: 'node.stair.constructionControls.body', message: 'Body' })}
        value={node.construction?.mode ?? 'original'}
        options={OPTIONS.map((option) =>
          option.value === 'original' && (inherited || structured)
            ? {
                ...option,
                label: inherited
                  ? i18n._({
                      id: 'node.stair.constructionControls.inherit',
                      message: 'Inherit',
                    })
                  : i18n._({
                      id: 'node.stair.constructionControls.fromStructure',
                      message: 'From structure',
                    }),
              }
            : { ...option, label: i18n._(option.label) },
        )}
        onChange={(mode) =>
          mode === 'original'
            ? onChange(undefined)
            : update({ mode: mode as StairConstruction['mode'] })
        }
      />
      {effective ? (
        <>
          {effective.mode === 'waist' ? (
            <SliderControl
              label={i18n._({
                id: 'node.stair.constructionControls.waistThickness',
                message: 'Waist thickness',
              })}
              min={0.001}
              value={effective.waistThickness}
              onCancel={clear}
              onChange={(waistThickness) => previewConstruction({ waistThickness })}
              onCommit={(waistThickness) => commitConstruction({ waistThickness })}
              restoreOnCommit={false}
              unit="m"
              step={0.01}
              precision={3}
            />
          ) : null}
          <SliderControl
            label={i18n._({
              id: 'node.stair.constructionControls.treadThickness',
              message: 'Tread thickness',
            })}
            min={0.001}
            value={effective.treadThickness}
            onCancel={clear}
            onChange={(treadThickness) => previewConstruction({ treadThickness })}
            onCommit={(treadThickness) => commitConstruction({ treadThickness })}
            restoreOnCommit={false}
            unit="m"
            step={0.01}
            precision={3}
          />
          <SliderControl
            label={i18n._({ id: 'node.stair.constructionControls.nosing', message: 'Nosing' })}
            min={0}
            value={effective.nosing}
            onCancel={clear}
            onChange={(nosing) => previewConstruction({ nosing })}
            onCommit={(nosing) => commitConstruction({ nosing })}
            restoreOnCommit={false}
            unit="m"
            step={0.005}
            precision={3}
          />
          <SliderControl
            label={i18n._({
              id: 'node.stair.constructionControls.treadFinish',
              message: 'Tread finish',
            })}
            min={0}
            value={effective.finishThickness}
            onCancel={clear}
            onChange={(finishThickness) => previewConstruction({ finishThickness })}
            onCommit={(finishThickness) => commitConstruction({ finishThickness })}
            restoreOnCommit={false}
            unit="m"
            step={0.005}
            precision={3}
          />
          {effective.mode === 'solid' || effective.mode === 'waist' ? null : (
            <>
              <ToggleControl
                label={i18n._({
                  id: 'node.stair.constructionControls.closedRisers',
                  message: 'Closed risers',
                })}
                checked={effective.closedRisers}
                onChange={(closedRisers) => update({ closedRisers })}
              />
              {effective.closedRisers ? (
                <SliderControl
                  label={i18n._({
                    id: 'node.stair.constructionControls.riserThickness',
                    message: 'Riser thickness',
                  })}
                  min={0.001}
                  value={effective.riserThickness}
                  onCancel={clear}
                  onChange={(riserThickness) => previewConstruction({ riserThickness })}
                  onCommit={(riserThickness) => commitConstruction({ riserThickness })}
                  restoreOnCommit={false}
                  unit="m"
                  step={0.005}
                  precision={3}
                />
              ) : null}
            </>
          )}
          {effective.mode === 'side-stringers' || effective.mode === 'center-stringer' ? (
            <>
              <SliderControl
                label={i18n._({
                  id: 'node.stair.constructionControls.stringerWidth',
                  message: 'Stringer width',
                })}
                min={0.001}
                value={effective.stringerWidth}
                onCancel={clear}
                onChange={(stringerWidth) => previewConstruction({ stringerWidth })}
                onCommit={(stringerWidth) => commitConstruction({ stringerWidth })}
                restoreOnCommit={false}
                unit="m"
                step={0.01}
                precision={3}
              />
              <SliderControl
                label={i18n._({
                  id: 'node.stair.constructionControls.stringerDepth',
                  message: 'Stringer depth',
                })}
                min={0.001}
                value={effective.stringerDepth}
                onCancel={clear}
                onChange={(stringerDepth) => previewConstruction({ stringerDepth })}
                onCommit={(stringerDepth) => commitConstruction({ stringerDepth })}
                restoreOnCommit={false}
                unit="m"
                step={0.01}
                precision={3}
              />
            </>
          ) : null}
        </>
      ) : null}
    </div>
  )
}

export function StairConstructionField({
  node,
  onUpdate,
}: {
  node: StairNode
  onUpdate: (patch: Partial<StairNode>) => void
}) {
  return (
    <StairConstructionControls
      node={node}
      structured={Boolean(node.structure)}
      onChange={(construction) => onUpdate({ construction })}
    />
  )
}

export function StairSegmentConstructionField({
  node,
  onUpdate,
}: {
  node: StairSegmentNode
  onUpdate: (patch: Partial<StairSegmentNode>) => void
}) {
  const inherited = useScene((state) => {
    const parent = node.parentId ? state.nodes[node.parentId as AnyNodeId] : undefined
    return parent?.type === 'stair' ? parent.construction : undefined
  })
  const structured = useScene((state) => {
    const parent = node.parentId ? state.nodes[node.parentId as AnyNodeId] : undefined
    return parent?.type === 'stair' && Boolean(parent.structure)
  })
  return (
    <StairConstructionControls
      node={node}
      inherited={inherited}
      structured={structured}
      onChange={(construction) => onUpdate({ construction })}
    />
  )
}
