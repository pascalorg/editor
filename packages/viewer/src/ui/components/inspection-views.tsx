'use client'
import { type AnyNodeId, sceneRegistry, usePascalI18n } from '@pascal-app/core'
import { useFrame } from '@react-three/fiber'
import { useLayoutEffect, useRef, useState } from 'react'
import { Box3, type Object3D, type Vector3 } from 'three'
import { useViewerEngine } from '../../components/viewer/viewer-island'
import { worldBounds } from '../../engine/compiler/stand-in'
import { requestViewerFrame } from '../../lib/frame-demand'
import useViewer from '../../store/use-viewer'
import { easedLift, reducedMotion, stepExplosion } from '../lib/assembly-motion'
import { localLift } from '../lib/local-lift'

export function viewExtents(ids: readonly AnyNodeId[]) {
  const bounds = new Box3(),
    part = new Box3()
  for (const id of ids) {
    const object = sceneRegistry.nodes.get(id)
    if (object) bounds.union(worldBounds(object, part))
  }
  return bounds
}

export function CutControls({ ids }: { ids: AnyNodeId[] }) {
  const i18n = usePascalI18n()
  const [bounds, setBounds] = useState(() => viewExtents(ids))
  useLayoutEffect(() => {
    let revision = sceneRegistry.revision
    const measure = () => {
      revision = sceneRegistry.revision
      const next = viewExtents(ids)
      setBounds((old) => (old.equals(next) ? old : next))
    }
    measure()
    // A draw can arrive after the selection changes or the exploded pose resets.
    const settle = setTimeout(measure, 300)
    const timer = setInterval(() => {
      if (revision !== sceneRegistry.revision) measure()
    }, 500)
    return () => {
      clearTimeout(settle)
      clearInterval(timer)
    }
  }, [ids])
  const [axis, setAxis] = useState<'x' | 'y' | 'z'>('y')
  const [percent, setPercent] = useState(44)
  const [flip, setFlip] = useState(false)
  const min = bounds.isEmpty() ? 0 : bounds.min[axis],
    max = bounds.isEmpty() ? 0 : bounds.max[axis]
  const value = min + ((max - min) * percent) / 100
  useLayoutEffect(() => {
    const { sectionEnabled, sectionAxis, sectionPosition, sectionFlipped } = useViewer.getState()
    return () => {
      useViewer.setState({ sectionEnabled, sectionAxis, sectionPosition, sectionFlipped })
      requestViewerFrame()
    }
  }, [])
  useLayoutEffect(() => {
    useViewer.setState({
      sectionEnabled: !bounds.isEmpty(),
      sectionAxis: axis,
      sectionPosition: value,
      sectionFlipped: flip,
    })
    requestViewerFrame()
  }, [axis, value, flip, bounds])
  return (
    <div className="flex max-w-full flex-wrap items-center gap-2 rounded-2xl border border-border bg-background/95 p-2 shadow-md">
      {(['x', 'y', 'z'] as const).map((a) => (
        <button
          key={a}
          type="button"
          aria-label={i18n._({
            id: 'editor.inspection.cutAxis',
            message: 'Cut {axis}',
            values: { axis: a.toUpperCase() },
          })}
          aria-pressed={axis === a}
          onClick={() => setAxis(a)}
          className="size-6 rounded-full font-medium uppercase hover:bg-foreground/10 aria-pressed:bg-foreground aria-pressed:text-background"
        >
          {a}
        </button>
      ))}
      <input
        type="range"
        aria-label={i18n._({ id: 'editor.inspection.position', message: 'Cut position' })}
        min={0}
        max={100}
        className="w-28 accent-foreground"
        value={percent}
        onChange={(e) => setPercent(Number(e.currentTarget.value))}
      />
      <output className="w-16 tabular-nums">{value.toFixed(2)} m</output>
      <button
        type="button"
        className="rounded-full px-2 py-1 hover:bg-foreground/10 aria-pressed:bg-foreground aria-pressed:text-background"
        aria-pressed={flip}
        onClick={() => setFlip(!flip)}
      >
        {i18n._({ id: 'editor.inspection.flip', message: 'Flip' })}
      </button>
    </div>
  )
}

// Keep the outgoing mask until the last moving frame. A different draft, cut
// plane or isolated selection must never inherit an old presentation offset.
export function useAssemblyTransition(
  offsets: Map<AnyNodeId, number> | undefined,
  mode: string,
  isolated: boolean,
) {
  const expanded = !isolated && mode === 'Explode'
  const [leaving, setLeaving] = useState<Map<AnyNodeId, number>>()
  const active =
    !isolated && (expanded || mode === 'Building' || mode === 'Interior') && offsets?.size
      ? offsets
      : undefined
  useLayoutEffect(() => {
    if (expanded || !active) setLeaving(active)
  }, [expanded, active])
  const collapsing = !!active && !expanded && leaving === active
  return {
    collapsing,
    motion:
      active && (expanded || collapsing)
        ? { offsets: active, expanded, onStacked: () => setLeaving(undefined) }
        : undefined,
  }
}

type Pose = { base: Vector3; shown: Vector3; travel: Vector3 }

function restore(poses: Map<Object3D, Pose>) {
  for (const [o, p] of poses) {
    if (!o.position.equals(p.shown)) continue
    o.position.copy(p.base)
    o.updateMatrix()
    o.updateMatrixWorld(true)
  }
  poses.clear()
}

export function ExplodeAssemblies({
  offsets,
  expanded = true,
  onStacked,
}: {
  offsets: Map<AnyNodeId, number>
  expanded?: boolean
  onStacked?: () => void
}) {
  const engine = useViewerEngine()
  const active = useRef(new Map<Object3D, Pose>())
  const lifted = useRef(new Map<Object3D, number>())
  const revision = useRef(-1)
  const progress = useRef(0)
  const applied = useRef(-1)
  const reduce = useRef(false)
  const pending = useRef(false)
  useLayoutEffect(() => {
    pending.current = !expanded
    reduce.current = reducedMotion()
    requestViewerFrame()
  }, [expanded])
  // biome-ignore lint/correctness/useExhaustiveDependencies: a replacement offset map invalidates captured poses
  useLayoutEffect(() => {
    const poses = active.current
    const objects = lifted.current
    return () => {
      engine?.compiler.setPresentationLifts()
      restore(poses)
      objects.clear()
      revision.current = -1
      applied.current = -1
      requestViewerFrame()
    }
  }, [engine, offsets])
  useFrame(({ invalidate }, delta) => {
    const t = stepExplosion(progress.current, expanded, delta, reduce.current)
    progress.current = t
    const amount = easedLift(t)
    const changed = applied.current !== amount
    if (changed) {
      applied.current = amount
      // The compiler retains the previous map to diff slots. Emptying it at
      // rest also releases temporary per-part meshes on merged pages.
      const next = amount ? new Map<AnyNodeId, number>() : undefined
      if (next) for (const [id, dy] of offsets) next.set(id, dy * amount)
      engine?.compiler.setPresentationLifts(next)
    }
    if (!expanded && !t) {
      restore(active.current)
      if (pending.current) {
        pending.current = false
        onStacked?.()
      }
      return
    }
    if (revision.current !== sceneRegistry.revision) {
      revision.current = sceneRegistry.revision
      restore(active.current)
      lifted.current.clear()
      for (const [id, dy] of offsets) {
        const o = sceneRegistry.nodes.get(id)
        if (o && !o.userData.compilerStandIn) lifted.current.set(o, dy)
      }
    }
    for (const [o, dy] of lifted.current) {
      let p = active.current.get(o)
      if (!p || !o.position.equals(p.shown)) {
        p = {
          base: o.position.clone(),
          shown: o.position.clone(),
          travel: localLift(o, dy, lifted.current),
        }
        active.current.set(o, p)
      } else if (!changed) continue
      o.position.copy(p.base).addScaledVector(p.travel, amount)
      p.shown.copy(o.position)
      o.updateMatrix()
      o.updateMatrixWorld(true)
    }
    if (t !== (expanded ? 1 : 0)) invalidate()
  }, 0)
  return null
}
