'use client'
import {
  type AnyNode,
  DuctSegmentNode,
  isElementNode,
  nodeRegistry,
  PipeSegmentNode,
  profileLegs,
  sceneRoles,
  usePascalI18n,
  useScene,
} from '@pascal-app/core'
import { useState } from 'react'
import { SliderControl } from '../ui/controls/slider-control'
import { InspectorExtension } from '../ui/panels/parametric-inspector'

export function RunEditor({ node }: { node: AnyNode }) {
  const legs = profileLegs(node, useScene.document.view().nodes)
  const profile = legs && isElementNode(node) && node.params.profile === 'circle' ? node : null
  const diameter = profile ? Number(profile.params.radius) * 2 : undefined
  const length = profile ? legs?.at(-1) : undefined
  const native = sceneRoles.pipeRun.node(node) || sceneRoles.ductRun.node(node) ? node : null
  if (!native && !profile) return null
  const material = native && 'pipeMaterial' in native ? native.pipeMaterial : native?.ductMaterial
  return (
    <RunForm
      key={JSON.stringify([node.id, diameter, length, material])}
      node={node}
      native={native}
      material={material}
      diameter={diameter}
      length={length}
    />
  )
}

function RunForm({
  native,
  material,
  node,
  diameter,
  length,
}: {
  node: AnyNode
  native: PipeSegmentNode | DuctSegmentNode | null
  material: string | undefined
  diameter: number | undefined
  length: number | undefined
}) {
  const i18n = usePascalI18n()
  const [size, setSize] = useState(diameter)
  const [last, setLast] = useState(length)
  const update = useScene((s) => s.updateNode)
  const [error, setError] = useState('')
  const field =
    'w-full rounded-lg border border-border bg-transparent px-2 py-1.5 text-xs tabular-nums'
  // Native reducers, collars and fittings must change together. Delegate size
  // edits to the registered pipe/duct inspector, never patch a diameter here.
  const extension = native && nodeRegistry.get(native.type)?.parametrics?.trailingSection
  const choices =
    native && 'pipeMaterial' in native
      ? PipeSegmentNode.shape.pipeMaterial.unwrap().options
      : DuctSegmentNode.shape.ductMaterial.unwrap().options
  return (
    <>
      <form
        className="mt-3 grid gap-2 border-border border-t pt-3 text-xs"
        onKeyDown={(e) => {
          e.stopPropagation()
          if (e.key === 'Enter' && e.target instanceof HTMLInputElement) e.preventDefault()
        }}
        onSubmit={(event) => {
          event.preventDefault()
          const data = new FormData(event.currentTarget)
          const live = useScene.document.get(node.id)
          if (live !== node && JSON.stringify(live) !== JSON.stringify(node)) {
            setError(
              i18n._({
                id: 'editor.inspection.stale',
                message: 'This object changed. Select it again.',
              }),
            )
            return
          }
          if (native) {
            const mat = data.get('material')
            if ('pipeMaterial' in native)
              update(node.id, { pipeMaterial: PipeSegmentNode.shape.pipeMaterial.parse(mat) })
            else update(node.id, { ductMaterial: DuctSegmentNode.shape.ductMaterial.parse(mat) })
          } else if (isElementNode(node) && size !== undefined && last !== undefined) {
            const resized: Record<string, number> = size !== diameter ? { radius: size / 2 } : {}
            const params = { ...node.params, ...resized }
            const placements = node.placements
            if (!placements) update(node.id, { params: { ...params, height: last } })
            else {
              let end = placements.rows.length - 1
              while (end >= 0 && placements.rows[end]?.suppressed) end--
              const rows = placements.rows.map((r, i) =>
                r.suppressed || (size === diameter && i !== end)
                  ? r
                  : {
                      ...r,
                      paramOverrides: {
                        ...r.paramOverrides,
                        ...resized,
                        ...(i === end ? { height: last } : {}),
                      },
                    },
              )
              update(node.id, { params, placements: { ...placements, rows } })
            }
          }
          setError('')
        }}
      >
        <strong>{i18n._({ id: 'editor.inspection.run', message: 'Run geometry' })}</strong>
        {material && (
          <label>
            {i18n._({ id: 'editor.inspection.material', message: 'Material' })}
            <select className={field} defaultValue={material} name="material">
              {choices.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>
          </label>
        )}
        {size !== undefined && (
          <SliderControl
            label={i18n._({ id: 'editor.inspection.diameter', message: 'Outside diameter' })}
            unit="m"
            min={0.00001}
            max={3}
            precision={5}
            step={0.001}
            value={size}
            onChange={setSize}
          />
        )}
        {last !== undefined && (
          <>
            <SliderControl
              label={i18n._({ id: 'editor.inspection.lastLeg', message: 'Last leg' })}
              unit="m"
              min={0.00001}
              max={1000}
              precision={5}
              step={0.01}
              value={last}
              onChange={setLast}
            />
            <span className="text-muted-foreground">
              {i18n._({
                id: 'editor.inspection.tip',
                message: 'Moves the free end. Check nearby connections after resizing.',
              })}
            </span>
          </>
        )}
        {error && <p role="alert">{error}</p>}
        <button type="submit" className="rounded-full bg-foreground px-3 py-1.5 text-background">
          {i18n._({ id: 'editor.inspection.apply', message: 'Apply geometry' })}
        </button>
      </form>
      {extension && <InspectorExtension loader={extension} nodeId={node.id} />}
    </>
  )
}
