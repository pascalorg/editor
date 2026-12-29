import { useScene } from '@pascal-app/core'
import { type ReactNode, useMemo, useRef, useState } from 'react'
import { ErrorBoundary } from '../error-boundary'

type RenderErrorHandler = ((cause: unknown) => void) | undefined

/**
 * One handler that notifies every given handler (the immersive session's and
 * the host's), or undefined when there is none. A handler that throws is
 * logged and does not stop the others.
 */
export function composeRenderErrorHandlers(...handlers: RenderErrorHandler[]): RenderErrorHandler {
  const present = handlers.filter((handler) => handler !== undefined)
  if (present.length === 0) return
  return (cause) => {
    for (const handler of present) {
      try {
        handler(cause)
      } catch (error) {
        console.error('[viewer] a render-error handler threw', error)
      }
    }
  }
}

/**
 * The viewer-scene error boundary: a node renderer or system that throws while
 * rendering renders nothing in its place, and every handler hears about it.
 *
 * The scene comes back by itself. A renderer caught between two states of the
 * graph (its node reparented and its old parent deleted in one patch) throws
 * over a graph that is healthy, so each revision is mounted afresh once; one
 * that throws again stays down, reported once, until the graph changes.
 */
export function SceneErrorBoundary({
  handlers,
  children,
}: {
  handlers: RenderErrorHandler[]
  children: ReactNode
}) {
  // Every commit and every load replaces the record. Read here, not in the host: `children` keeps
  // its identity, so a healthy scene is not rendered again.
  const revision = useScene((state) => state.nodes)
  const [retries, setRetries] = useState(0)
  const retried = useRef<object | null>(null)
  const resetKey = useMemo(() => ({ revision, retries }), [revision, retries])
  const notify = composeRenderErrorHandlers(...handlers)
  return (
    <ErrorBoundary
      fallback={null}
      onError={(cause) => {
        const failed = useScene.getState().nodes
        if (retried.current === failed) return
        retried.current = failed
        notify?.(cause)
        setRetries((count) => count + 1)
      }}
      resetKey={resetKey}
      scope="viewer-scene"
    >
      {children}
    </ErrorBoundary>
  )
}
