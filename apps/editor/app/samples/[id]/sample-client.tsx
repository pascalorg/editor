'use client'

import { usePascalI18n } from '@pascal-app/core'
import type { ElementFragmentId } from '@pascal-app/nodes/element-fragments'
import { useRouter } from 'next/navigation'
import { useEffect, useRef, useState } from 'react'
import { AppCard } from '@/components/app-shell'

/** Builds the fragment in the browser and creates the project through the regular scene route. */
export function SampleClient({ id }: { id: ElementFragmentId }) {
  const i18n = usePascalI18n()
  const router = useRouter()
  const [failed, setFailed] = useState<number | 'build' | null>(null)
  // Development strict mode runs effects twice; one visit creates one project.
  const started = useRef(false)

  useEffect(() => {
    if (started.current) return
    started.current = true
    ;(async () => {
      let body: string
      try {
        const { ELEMENT_FRAGMENTS } = await import('@pascal-app/nodes/element-fragments')
        const sample = ELEMENT_FRAGMENTS[id]
        const snapshot = sample.build().doc.snapshot()
        body = JSON.stringify({
          name: sample.name,
          graph: { nodes: snapshot.nodes, rootNodeIds: snapshot.rootNodeIds },
        })
      } catch {
        setFailed('build')
        return
      }
      const response = await fetch('/api/scenes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
      })
      if (!response.ok) {
        setFailed(response.status)
        return
      }
      const meta = (await response.json()) as { id: string }
      router.replace(`/project/${meta.id}`)
    })()
  }, [id, router])

  return (
    <AppCard>
      <p className="mt-6 text-muted-foreground text-sm">
        {failed === null
          ? i18n._({ id: 'app.samples.creating', message: 'Creating the sample project…' })
          : failed === 'build'
            ? i18n._({
                id: 'app.samples.buildFailed',
                message: 'The sample scene could not be built.',
              })
            : i18n._({
                id: 'app.samples.createFailed',
                message: 'Creating the sample project failed ({status}).',
                values: { status: failed },
              })}
      </p>
    </AppCard>
  )
}
