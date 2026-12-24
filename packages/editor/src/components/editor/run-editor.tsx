'use client'
import { type AnyNode, isElementNode, profileLegs, usePascalI18n, useScene } from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { useState } from 'react'

export function RunEditor({ node }: { node: AnyNode }) {
  const i18n = usePascalI18n()
  const imperial = useViewer((s) => s.unit === 'imperial')
  const update = useScene((s) => s.updateNode)
  const [error, setError] = useState('')
  const field =
    'w-full rounded-lg border border-border bg-transparent px-2 py-1.5 text-xs tabular-nums'
  const native = node.type === 'pipe-segment' || node.type === 'duct-segment' ? node : null
  const legHeights = profileLegs(node, useScene.document.view().nodes)
  const profile =
    legHeights && isElementNode(node) && node.params.profile === 'circle' ? node : null
  if (!native && !profile) return null
  const diameter = native
    ? native.type === 'pipe-segment' || native.shape === 'round'
      ? native.diameter
      : undefined
    : profile
      ? Number(profile.params.radius) * 2000
      : undefined
  const material = native?.type === 'pipe-segment' ? native.pipeMaterial : native?.ductMaterial
  const choices =
    native?.type === 'pipe-segment'
      ? ['pvc', 'abs', 'cast-iron']
      : ['sheet-metal', 'spiral', 'flex', 'duct-board']
  const length = legHeights?.at(-1)
  // Native sizes are inches. Profile diameters are expressed in millimetres.
  const sizeScale = native ? (imperial ? 1 : 25.4) : imperial ? 1 / 25.4 : 1
  const lengthScale = imperial ? 1 / 0.3048 : 1
  const title =
    native?.type === 'pipe-segment'
      ? i18n._({ id: 'editor.inspection.nominal', message: 'Nominal diameter' })
      : native
        ? i18n._({ id: 'editor.inspection.size', message: 'Diameter' })
        : i18n._({ id: 'editor.inspection.diameter', message: 'Outside diameter' })
  return (
    <form
      key={JSON.stringify([node.id, diameter, length, material, imperial])}
      className="mt-3 grid gap-2 border-border border-t pt-3 text-xs"
      onKeyDown={(e) => e.stopPropagation()}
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
        const entered = Number(data.get('diameter'))
        const size =
          diameter !== undefined && entered === diameter * sizeScale
            ? diameter
            : entered / sizeScale
        if (native) {
          const mat = String(data.get('material'))
          if (native.type === 'pipe-segment')
            update(node.id, { pipeMaterial: mat as typeof native.pipeMaterial, diameter: size })
          else
            update(node.id, {
              ductMaterial: mat as typeof native.ductMaterial,
              ...(diameter === undefined ? {} : { diameter: size }),
            })
        } else if (profile) {
          const leg = Number(data.get('length'))
          const last =
            length !== undefined && leg === length * lengthScale ? length : leg / lengthScale
          const resized: Record<string, number> = size !== diameter ? { radius: size / 2000 } : {}
          const params = { ...profile.params, ...resized }
          const placements = profile.placements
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
      {diameter !== undefined && (
        <label>
          {title} ({imperial ? 'in' : 'mm'})
          <input
            required
            className={field}
            name="diameter"
            type="number"
            step="any"
            min={(native?.type === 'pipe-segment' ? 1.25 : native ? 2 : 0.01) * sizeScale}
            max={(native?.type === 'pipe-segment' ? 8 : native ? 48 : 3000) * sizeScale}
            defaultValue={diameter * sizeScale}
          />
        </label>
      )}
      {length !== undefined && (
        <>
          <label>
            {i18n._({ id: 'editor.inspection.lastLeg', message: 'Last leg' })} (
            {imperial ? 'ft' : 'm'})
            <input
              required
              className={field}
              type="number"
              step="any"
              min={0.00001 * lengthScale}
              max={1000 * lengthScale}
              name="length"
              defaultValue={length * lengthScale}
            />
          </label>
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
  )
}
