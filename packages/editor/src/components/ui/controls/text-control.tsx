'use client'

import { useEffect, useRef, useState } from 'react'

/** One line of text: Enter or leaving the field saves it, Escape puts back what it was. */
export function TextControl({
  label,
  value,
  maxLength,
  onCommit,
}: {
  label: string
  value: string
  maxLength?: number
  /** The trimmed text. Until `value` follows it, the field goes back to `value`. */
  onCommit: (text: string) => void
}) {
  const [draft, setDraft] = useState(value)
  const cancelled = useRef(false)
  useEffect(() => setDraft(value), [value])
  return (
    <label className="flex items-center justify-between gap-2 text-xs">
      {label}
      <input
        className="h-7 min-w-0 flex-1 rounded-[7px] bg-control px-2 text-right text-[13px] shadow-control"
        maxLength={maxLength}
        onBlur={() => {
          const typed = draft.trim()
          const keep = !cancelled.current && typed !== value
          cancelled.current = false
          setDraft(value)
          if (keep) onCommit(typed)
        }}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== 'Enter' && event.key !== 'Escape') return
          // Leaving the field is all Escape does here: the bed stays selected.
          event.stopPropagation()
          cancelled.current = event.key === 'Escape'
          event.currentTarget.blur()
        }}
        type="text"
        value={draft}
      />
    </label>
  )
}
