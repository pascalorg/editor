import type { AnyNode, ParametricTarget, ParamValues } from '@pascal-app/core'

type Entry = Record<string, unknown>
type Schema = { safeParse: (node: unknown) => { success: boolean; data?: unknown } }

/** The row of a field of one entry of a stored list (`plants/1/height`). */
export const entryKey = (list: string, index: number, field: string) => `${list}/${index}/${field}`

/**
 * Rows of a node's own fields and of the entries of one of its lists. `switches` are rows that turn
 * a field an entry may lack on, at a value to start from, or off. An edit of an entry is written
 * only as `schema` accepts the node with it.
 */
export function entryRows<N extends AnyNode>(
  list: string & keyof N,
  schema: Schema,
  switches: Readonly<Record<string, readonly [field: string, start: unknown]>>,
): Pick<ParametricTarget<N>, 'value' | 'preview' | 'commit'> & {
  write: (node: N, entries: readonly unknown[]) => Partial<N> | null
} {
  const entriesOf = (node: N) => node[list] as readonly Entry[]
  const write = (node: N, entries: readonly unknown[]): Partial<N> | null => {
    const parsed = schema.safeParse({ ...node, [list]: entries })
    return parsed.success ? ({ [list]: (parsed.data as N)[list] } as Partial<N>) : null
  }
  const edited = (node: N, patch: ParamValues): Partial<N> => {
    const [[key, value] = ['', undefined]] = Object.entries(patch)
    const [of, index, field] = key.split('/')
    if (of !== list || field === undefined) return patch as Partial<N>
    const turned = switches[field]
    const change = turned ? { [turned[0]]: value ? turned[1] : undefined } : { [field]: value }
    return {
      [list]: entriesOf(node).map((entry, at) =>
        at === Number(index) ? { ...entry, ...change } : entry,
      ),
    } as Partial<N>
  }
  return {
    write,
    value: (node, key) => {
      const [of, index, field] = key.split('/')
      if (of !== list || field === undefined) return node[key as keyof N]
      const entry = entriesOf(node)[Number(index)]
      const turned = switches[field]
      return turned ? entry?.[turned[0]] !== undefined : entry?.[field]
    },
    preview: edited,
    commit: (node, patch, { sceneApi }) => {
      const next = edited(node, patch)
      const fields = list in next ? write(node, next[list] as readonly unknown[]) : next
      if (fields) sceneApi.update(node.id, fields as Partial<AnyNode>)
    },
  }
}
