'use client'

import type { ItemNode } from '@pascal-app/core'
import { usePlacementNotice } from '@pascal-app/editor'

/** Why the item does not fit where it stands, read at its live pose. */
export function PlacementNoticeRow({ node }: { node: ItemNode }) {
  const notice = usePlacementNotice(node.id)
  if (!notice) return null
  return (
    <div className="mx-1 mb-1 flex gap-2 rounded-lg bg-amber-400/10 px-3 py-2 text-xs">
      <span className="font-semibold text-amber-700 dark:text-amber-400">!</span>
      <div className="flex flex-col gap-0.5">
        <span className="font-medium text-foreground">{notice.line}</span>
        {notice.detail && <span className="text-muted-foreground">{notice.detail}</span>}
      </div>
    </div>
  )
}
