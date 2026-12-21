'use client'
import { type AnyNodeId, type StairNode, usePascalI18n, useScene } from '@pascal-app/core'
import { SegmentedControl, SliderControl, ToggleControl } from '@pascal-app/editor'
import { useNodesFieldPreview } from '../shared/live-preview'

const MODES = [
  { label: /* i18n */ { id: 'node.stair.railingControls.none', message: 'None' }, value: 'none' },
  { label: /* i18n */ { id: 'node.stair.railingControls.left', message: 'Left' }, value: 'left' },
  {
    label: /* i18n */ { id: 'node.stair.railingControls.right', message: 'Right' },
    value: 'right',
  },
  { label: /* i18n */ { id: 'node.stair.railingControls.both', message: 'Both' }, value: 'both' },
] as const
export function StairRailingControls({
  node,
  onChange,
}: {
  node: StairNode
  onChange: (patch: Partial<StairNode>) => void
}) {
  const i18n = usePascalI18n()
  const { preview, clear } = useNodesFieldPreview()
  const config = node.handrail
  const previewPatch = (patch: Partial<StairNode>) => preview([{ id: node.id, data: patch }])
  const commitPatch = (patch: Partial<StairNode>) => {
    clear()
    onChange(patch)
  }
  return (
    <div className="space-y-3">
      <SegmentedControl
        value={
          node.railingStyle === 'glass' || node.railingStyle === 'metal'
            ? 'continuous'
            : (node.railingPath ?? 'original')
        }
        options={[
          {
            label: i18n._({
              id: 'node.stair.railingControls.originalLayout',
              message: 'Original layout',
            }),
            value: 'original',
          },
          {
            label: i18n._({ id: 'node.stair.railingControls.continuous', message: 'Continuous' }),
            value: 'continuous',
          },
        ]}
        onChange={(value) =>
          onChange({
            railingPath: value as StairNode['railingPath'],
            ...(value === 'original' &&
            (node.railingStyle === 'glass' || node.railingStyle === 'metal')
              ? { railingStyle: 'balusters' }
              : {}),
          })
        }
      />
      <ToggleControl
        label={i18n._({
          id: 'node.stair.railingControls.separateHandrail',
          message: 'Separate handrail',
        })}
        checked={!!config}
        onChange={(checked) =>
          onChange({
            handrail: checked
              ? { mode: 'both', height: 0.9, diameter: 0.045, offset: 0.06 }
              : undefined,
          })
        }
      />
      {config ? (
        <>
          <SegmentedControl
            value={config.mode}
            options={MODES.map((option) => ({ ...option, label: i18n._(option.label) }))}
            onChange={(value) =>
              onChange({ handrail: { ...config, mode: value as StairNode['railingMode'] } })
            }
          />
          {(['height', 'diameter', 'offset'] as const).map((key) => (
            <SliderControl
              key={key}
              label={
                key === 'height'
                  ? i18n._({
                      id: 'node.stair.railingControls.handrailHeight',
                      message: 'Handrail height',
                    })
                  : key === 'diameter'
                    ? i18n._({
                        id: 'node.stair.railingControls.handrailDiameter',
                        message: 'Handrail diameter',
                      })
                    : i18n._({
                        id: 'node.stair.railingControls.handrailInset',
                        message: 'Handrail inset',
                      })
              }
              value={config[key]}
              min={key === 'offset' ? 0 : 0.001}
              step={0.005}
              precision={3}
              unit="m"
              onCancel={clear}
              onChange={(value) => previewPatch({ handrail: { ...config, [key]: value } })}
              onCommit={(value) => commitPatch({ handrail: { ...config, [key]: value } })}
              restoreOnCommit={false}
            />
          ))}
          {(['bottom', 'top'] as const).map((end) => {
            const detail = config[end] ?? {
              extension: 0,
              return: 'none' as const,
              returnLength: 0.1,
            }
            const buildEndPatch = (patch: Partial<typeof detail>): Partial<StairNode> => ({
              handrail: { ...config, [end]: { ...detail, ...patch } },
            })
            const update = (patch: Partial<typeof detail>) => onChange(buildEndPatch(patch))
            return (
              <div key={end} className="space-y-2">
                <SliderControl
                  label={
                    end === 'bottom'
                      ? i18n._({
                          id: 'node.stair.railingControls.bottomExtension',
                          message: 'Bottom sloped extension',
                        })
                      : i18n._({
                          id: 'node.stair.railingControls.topExtension',
                          message: 'Top horizontal extension',
                        })
                  }
                  value={detail.extension}
                  min={0}
                  step={0.05}
                  precision={3}
                  unit="m"
                  onCancel={clear}
                  onChange={(extension) => previewPatch(buildEndPatch({ extension }))}
                  onCommit={(extension) => commitPatch(buildEndPatch({ extension }))}
                  restoreOnCommit={false}
                />
                <SegmentedControl
                  value={detail.return}
                  options={[
                    {
                      label: i18n._({
                        id: 'node.stair.railingControls.noReturn',
                        message: 'No return',
                      }),
                      value: 'none',
                    },
                    {
                      label: i18n._({
                        id: 'node.stair.railingControls.wallFacing',
                        message: 'Wall-facing',
                      }),
                      value: 'wall',
                    },
                    {
                      label: i18n._({
                        id: 'node.stair.railingControls.postFacing',
                        message: 'Post-facing',
                      }),
                      value: 'post',
                    },
                    {
                      label: i18n._({ id: 'node.stair.railingControls.floor', message: 'Floor' }),
                      value: 'floor',
                    },
                  ]}
                  onChange={(value) => update({ return: value as typeof detail.return })}
                />
                {detail.return === 'wall' || detail.return === 'post' ? (
                  <>
                    <SliderControl
                      label={i18n._({
                        id: 'node.stair.railingControls.returnLength',
                        message: 'Return length',
                      })}
                      value={detail.returnLength}
                      min={0}
                      step={0.01}
                      precision={3}
                      unit="m"
                      onCancel={clear}
                      onChange={(returnLength) => previewPatch(buildEndPatch({ returnLength }))}
                      onCommit={(returnLength) => commitPatch(buildEndPatch({ returnLength }))}
                      restoreOnCommit={false}
                    />
                    <p className="text-xs text-muted-foreground">
                      {i18n._({
                        id: 'node.stair.railingControls.setTheLengthToReachThe',
                        message: 'Set the length to reach the wall or post.',
                      })}
                    </p>
                  </>
                ) : null}
              </div>
            )
          })}
        </>
      ) : null}
    </div>
  )
}
export function StairRailingField({ node }: { node: StairNode }) {
  return (
    <StairRailingControls
      node={node}
      onChange={(patch) => useScene.getState().updateNode(node.id as AnyNodeId, patch)}
    />
  )
}
