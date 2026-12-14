'use client'

import { type HedgeNode, hedgePlantOf, usePascalI18n } from '@pascal-app/core'
import { RotateCcw } from 'lucide-react'
import { useEffect, useState } from 'react'
import { hedgeBodyShade, hexOfLinear } from './hedge-mesh'

const HEX = /^#[0-9a-fA-F]{6}$/

/**
 * The colour of the body seen between the leaves. It starts at the shade of the leaf colour the
 * hedge has always had, which follows the leaves while the hedge sets none; picking one stores the
 * hedge's own, and the reset button goes back to following the leaves.
 */
export function HedgeBodyColorControl({
  node,
  onUpdate,
}: {
  node: HedgeNode
  onUpdate: (patch: Partial<HedgeNode>) => void
}) {
  const i18n = usePascalI18n()
  const value =
    node.bodyColor ?? hexOfLinear(hedgeBodyShade(node.leafColor, hedgePlantOf(node.species)))
  // The text box holds what is typed until it is a whole colour.
  const [text, setText] = useState(value)
  useEffect(() => setText(value), [value])
  const apply = (next: string) => {
    setText(next)
    if (HEX.test(next)) onUpdate({ bodyColor: next.toLowerCase() })
  }
  return (
    <div className="flex items-center justify-between px-3 py-2">
      <span className="text-foreground/80 text-xs">
        {i18n._({ id: 'node.hedge.bodyColor', message: 'Body color' })}
      </span>
      <div className="flex items-center gap-2">
        {node.bodyColor !== undefined && (
          <button
            aria-label={i18n._({
              id: 'node.hedge.bodyColor.reset',
              message: 'Match the body to the leaves',
            })}
            className="flex h-6 w-6 items-center justify-center rounded-full text-foreground/60 hover:bg-foreground/10 hover:text-foreground"
            onClick={() => onUpdate({ bodyColor: undefined })}
            title={i18n._({
              id: 'node.hedge.bodyColor.reset',
              message: 'Match the body to the leaves',
            })}
            type="button"
          >
            <RotateCcw className="h-3.5 w-3.5" />
          </button>
        )}
        <input
          aria-label={i18n._({ id: 'node.hedge.bodyColor', message: 'Body color' })}
          className="h-6 w-8 cursor-pointer rounded border border-border/50 bg-transparent"
          onChange={(event) => apply(event.target.value)}
          type="color"
          value={value}
        />
        <input
          aria-label={i18n._({ id: 'node.hedge.bodyColor', message: 'Body color' })}
          className="w-20 rounded-md border border-border/50 bg-black/4 px-2 py-1 text-foreground text-xs focus:outline-none focus:ring-1 focus:ring-foreground/30 dark:bg-[#2C2C2E]"
          onChange={(event) => apply(event.target.value)}
          type="text"
          value={text}
        />
      </div>
    </div>
  )
}
