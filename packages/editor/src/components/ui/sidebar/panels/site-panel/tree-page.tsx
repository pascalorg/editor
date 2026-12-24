import {inspectionInfo} from '@pascal-app/core'
import { type AnyNodeId, usePascalI18n, useScene, useSceneNodeSelector } from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import { useState } from 'react'
import { TreeNode } from './tree-node'

const size = 64

/** Large imports can have thousands of siblings. Keep the actual kind-specific rows,
 * including their editing and drag handlers, but mount one page at a time. */
type Props = { ids: readonly AnyNodeId[]; depth: number }

export function TreeRows({ ids, depth }: Props) {
  const site = useScene((s) => s.rootNodeIds[0])
  const inspection = useSceneNodeSelector((nodes) => !!(site && inspectionInfo(nodes[site])))
  if (inspection && ids.length > size) return <TreePage ids={ids} depth={depth} />
  return ids.map((id, index) => (
    <TreeNode key={id} depth={depth} isLast={index === ids.length - 1} nodeId={id} />
  ))
}

function TreePage({ ids, depth }: Props) {
  const i18n = usePascalI18n()
  const selection = useViewer((state) => state.selection)
  const [manual, setManual] = useState<{ page: number; selection: typeof selection }>()
  const last = Math.max(0, Math.ceil(ids.length / size) - 1)
  const selected = selection.selectedIds.at(-1) as AnyNodeId | undefined
  const selectedRow = useSceneNodeSelector((nodes) => {
    if (!selected) return -1
    const visited = new Set<AnyNodeId>()
    let id: AnyNodeId | null | undefined = selected
    while (id && !visited.has(id)) {
      visited.add(id)
      const index = ids.indexOf(id)
      if (index >= 0) return index
      id = nodes[id]?.parentId as AnyNodeId | undefined
    }
    return -1
  })
  const page =
    manual?.selection === selection
      ? Math.min(last, manual.page)
      : Math.max(0, Math.floor(selectedRow / size))
  const start = page * size
  const visible = ids.slice(start, start + size)
  return (
    <>
      {last > 0 && (
        <div
          className="flex h-7 items-center gap-2 text-muted-foreground text-xs"
          style={{ paddingLeft: depth * 12 + 20 }}
        >
          <button
            type="button"
            className="rounded-md p-1 hover:bg-raised disabled:opacity-40"
            aria-label={i18n._({ id: 'editor.objects.prev', message: 'Previous objects' })}
            disabled={page === 0}
            onClick={() => setManual({ page: page - 1, selection })}
          >
            <ChevronLeft size={14} />
          </button>
          <span className="tabular-nums">
            {start + 1}–{start + visible.length} / {ids.length}
          </span>
          <button
            type="button"
            className="rounded-md p-1 hover:bg-raised disabled:opacity-40"
            aria-label={i18n._({ id: 'editor.objects.next', message: 'Next objects' })}
            disabled={page === last}
            onClick={() => setManual({ page: page + 1, selection })}
          >
            <ChevronRight size={14} />
          </button>
        </div>
      )}
      {visible.map((id, index) => (
        <TreeNode key={id} depth={depth} isLast={index === visible.length - 1} nodeId={id} />
      ))}
    </>
  )
}
