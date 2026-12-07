'use client'

import {
  type AnyNode,
  getCatalogMaterialById,
  getLibraryMaterialIdFromRef,
  getMaterialSwatch,
  getSceneMaterialIdFromRef,
  nodeRegistry,
  type PascalI18n,
  usePascalI18n,
  useScene,
} from '@pascal-app/core'
import { timeSpan } from '@pascal-app/viewer'
import { useState } from 'react'
import { beginPaintMark, endPaintMark } from '../../../lib/input-marks'
import { MaterialSwatchFill } from './material-swatch-fill'
import { Popover, PopoverContent, PopoverTrigger } from '@pascal-app/viewer/ui'
import { MaterialPicker } from './material-picker'

type Swatch = { label: string; color: string | null; image: string | null; tinted?: boolean }

/** How a finish reference reads in a panel: its catalog tile, its colour, or its scene material. */
function useFinishSwatch(ref: string | undefined, fallback: string): Swatch {
  const i18n = usePascalI18n()
  const materials = useScene((state) => state.materials)
  if (!ref) return { ...describe(fallback, materials, i18n), label: defaultLabel(i18n) }
  return describe(ref, materials, i18n)
}

const defaultLabel = (i18n: PascalI18n) =>
  i18n._({ id: 'editor.controls.finishSwatch.default', message: 'Default' })

function describe(
  ref: string,
  materials: ReturnType<typeof useScene.getState>['materials'],
  i18n: PascalI18n,
) {
  const library = getCatalogMaterialById(getLibraryMaterialIdFromRef(ref) ?? undefined)
  if (library) {
    const swatch = getMaterialSwatch(library)
    return {
      label: library.label,
      color: swatch.color,
      image: swatch.imageUrl,
      tinted: swatch.tinted,
    }
  }
  const sceneId = getSceneMaterialIdFromRef(ref)
  const scene = sceneId ? materials[sceneId as keyof typeof materials] : undefined
  if (scene)
    return { label: scene.name, color: scene.material.properties?.color ?? null, image: null }
  if (ref.startsWith('#')) return { label: ref.toUpperCase(), color: ref, image: null }
  return { label: defaultLabel(i18n), color: null, image: null }
}

/**
 * Paints one surface of a node from its panel, exactly as the paint tool does:
 * the kind's own paint commit for that role (same write, one undo step).
 */
export function paintSurface(node: AnyNode, role: string, materialPreset: string) {
  const paint = nodeRegistry.get(node.type)?.capabilities?.paint
  if (!paint) return
  const args = { node, role, material: undefined, materialPreset }
  const mark = beginPaintMark(node.type)
  timeSpan('store-commit', () => {
    if (paint.commit) paint.commit(args)
    else useScene.getState().updateNode(node.id, paint.buildPatch(args) as Partial<AnyNode>)
  })
  endPaintMark(mark)
}

/**
 * A finish row: the swatch and its name. A click opens the paint tool's
 * material picker; a pick paints the surface through the paint tool's path.
 */
export function FinishSwatch({
  label,
  node,
  paintRole,
  value,
  fallback,
  hint,
}: {
  label: string
  node: AnyNode
  /** The paint role of the surface (`edge`, `foundation`, …); not an ARIA role. */
  paintRole: string
  /** The authored finish reference; absent shows `fallback` as "Default". */
  value: string | undefined
  fallback: string
  /** Tooltip on the row. */
  hint?: string
}) {
  const i18n = usePascalI18n()
  const [open, setOpen] = useState(false)
  const swatch = useFinishSwatch(value, fallback)
  return (
    <div className="flex min-h-8 items-center justify-between gap-3" title={hint}>
      <span className="text-muted-foreground text-xs">{label}</span>
      <Popover onOpenChange={setOpen} open={open}>
        <PopoverTrigger asChild>
          <button
            aria-label={i18n._({
              id: 'editor.controls.finishSwatch.ariaLabel',
              message: '{label}: {finish}',
              values: { label, finish: swatch.label },
            })}
            className="flex min-w-0 items-center gap-2 rounded-full border border-border/50 py-0.5 pr-2.5 pl-1 text-xs transition-colors hover:bg-accent"
            data-finish-swatch={label}
            type="button"
          >
            <MaterialSwatchFill
              aria-hidden
              as="span"
              className="size-4 shrink-0 overflow-hidden rounded-full border border-border/50"
              swatch={{
                color: swatch.color ?? 'transparent',
                imageUrl: swatch.image,
                tinted: swatch.tinted,
              }}
            />
            <span className="truncate">{swatch.label}</span>
          </button>
        </PopoverTrigger>
        <PopoverContent align="end" className="flex h-96 w-80 flex-col p-2" side="left">
          <MaterialPicker
            onSelectMaterialPreset={(ref) => {
              const live =
                useScene.getState().nodes[
                  node.id as keyof ReturnType<typeof useScene.getState>['nodes']
                ]
              if (live) paintSurface(live, paintRole, ref)
              setOpen(false)
            }}
            selectOnCategoryChange={false}
            selectedMaterialPreset={value}
          />
        </PopoverContent>
      </Popover>
    </div>
  )
}
