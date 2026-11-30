'use client'

import {
  type AnyNodeId,
  RobotDescriptionRef,
  type RobotNode,
  useLiveNodeOverrides,
  usePascalI18n,
  useScene,
} from '@pascal-app/core'
import {
  ActionButton,
  ActionGroup,
  duplicateNodeAndPickUp,
  PanelSection,
  PanelWrapper,
  SliderControl,
  triggerSFX,
  useEditor,
} from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { Copy, Move, RotateCcw, Trash2 } from 'lucide-react'
import {
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import {
  robotDescriptionsGeneration,
  shippedRobotDescription,
  subscribeRobotDescriptions,
} from './descriptions'
import { holdRobotDescription } from './load'
import { robotPlacement } from './stored-placement'
import type { RobotDescription, RobotJoint } from './urdf'

const DEGREES = 180 / Math.PI

/** An angle in degrees shown within (−180°, 180°]: the same turn. */
const wrapDegrees = (degrees: number) => 180 - ((((180 - degrees) % 360) + 360) % 360)

/**
 * A robot's stored joint values that are values: own entries with finite numbers (a stored node is
 * not parsed when a scene opens, so this is not assumed).
 */
function jointValuesOf(stored: unknown): Array<[string, number]> {
  if (!stored || typeof stored !== 'object') return []
  return Object.entries(stored).filter(
    (entry): entry is [string, number] => typeof entry[1] === 'number' && Number.isFinite(entry[1]),
  )
}

/** The joints a person poses: those that move on their own (not mimic, fixed, floating or planar). */
function posableJoints(description: RobotDescription): RobotJoint[] {
  return description.joints.filter(
    (joint) =>
      !joint.mimic &&
      (joint.type === 'revolute' || joint.type === 'prismatic' || joint.type === 'continuous'),
  )
}

type DescriptionState = { key: string; description: RobotDescription | null }

/**
 * The selected robot's description, the one the renderer draws (one shared load, held while the
 * panel shows it, read again when the host's resolver changes); a shipped one is known at once.
 * Null until known, or when it cannot be had.
 */
function useRobotDescription(reference: unknown) {
  const generation = useSyncExternalStore(
    subscribeRobotDescriptions,
    robotDescriptionsGeneration,
    robotDescriptionsGeneration,
  )
  const key = reference === undefined ? '' : `${generation} ${JSON.stringify(reference)}`
  const [state, setState] = useState<DescriptionState>({ key: '', description: null })
  useEffect(() => {
    if (!key) return
    let cancelled = false
    const hold = holdRobotDescription(JSON.parse(key.slice(key.indexOf(' ') + 1)))
    hold.loaded.then(
      ({ description }) => {
        if (!cancelled) setState({ key, description })
      },
      () => {
        if (!cancelled) setState({ key, description: null })
      },
    )
    return () => {
      cancelled = true
      hold.release()
    }
  }, [key])
  if (state.key === key && state.description) return state.description
  return key ? shippedRobotDescription(reference) : null
}

function Fact({ label, value }: { label: ReactNode; value: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-3 px-1 text-sm">
      <span className="shrink-0 text-muted-foreground">{label}</span>
      <span className="min-w-0 truncate text-right font-mono text-xs" title={String(value)}>
        {value}
      </span>
    </div>
  )
}

export default function RobotPanel() {
  const i18n = usePascalI18n()
  const selectedId = useViewer((state) => state.selection.selectedIds[0]) as AnyNodeId | undefined
  const setSelection = useViewer((state) => state.setSelection)
  const setMovingNode = useEditor((state) => state.setMovingNode)
  const stored = useScene((state) =>
    selectedId ? (state.nodes[selectedId] as RobotNode | undefined) : undefined,
  )
  const override = useLiveNodeOverrides((state) =>
    selectedId ? (state.get(selectedId) as Partial<RobotNode> | undefined) : undefined,
  )
  const node = stored && override ? ({ ...stored, ...override } as RobotNode) : stored
  const storedRef = useRef(stored)
  storedRef.current = stored
  const description = useRobotDescription(stored?.type === 'robot' ? stored.description : undefined)

  // Handlers depend on the selection only: a slider keeps them through its drag.
  const preview = useCallback(
    (patch: Partial<RobotNode>) => {
      if (selectedId) useLiveNodeOverrides.getState().set(selectedId, patch)
    },
    [selectedId],
  )
  const commit = useCallback(
    (patch: Partial<RobotNode>) => {
      if (!selectedId) return
      useScene.getState().updateNode(selectedId, patch)
      useLiveNodeOverrides.getState().clear(selectedId)
    },
    [selectedId],
  )
  const cancel = useCallback(() => {
    if (selectedId) useLiveNodeOverrides.getState().clear(selectedId)
  }, [selectedId])

  const positionWith = useCallback((axis: 0 | 1 | 2, value: number) => {
    const position: RobotNode['position'] = storedRef.current
      ? robotPlacement(storedRef.current).position
      : [0, 0, 0]
    position[axis] = value
    return { position }
  }, [])
  const jointValuesWith = useCallback(
    (name: string, value: number) => ({
      jointValues: Object.fromEntries([
        ...jointValuesOf(storedRef.current?.jointValues),
        [name, value],
      ]),
    }),
    [],
  )

  const handleMove = useCallback(() => {
    if (!storedRef.current) return
    triggerSFX('sfx:item-pick')
    setMovingNode(storedRef.current)
    setSelection({ selectedIds: [] })
  }, [setMovingNode, setSelection])
  const handleDuplicate = useCallback(() => {
    if (storedRef.current) duplicateNodeAndPickUp(storedRef.current)
  }, [])
  const handleDelete = useCallback(() => {
    if (!selectedId) return
    triggerSFX('sfx:item-delete')
    useScene.getState().deleteNode(selectedId)
    setSelection({ selectedIds: [] })
  }, [selectedId, setSelection])

  if (!(node && node.type === 'robot' && selectedId)) return null

  const joints = description ? posableJoints(description) : null
  const placed = robotPlacement(node)
  const storedJoints = jointValuesOf(node.jointValues)
  const storedValues = new Map(storedJoints)
  const reference = RobotDescriptionRef.safeParse(node.description)

  return (
    <PanelWrapper
      icon="/icons/robot.svg"
      onClose={() => setSelection({ selectedIds: [] })}
      title={node.name || i18n._({ id: 'node.robot.panel.robot', message: 'Robot' })}
      width={300}
    >
      <PanelSection title={i18n._({ id: 'node.robot.panel.position', message: 'Position' })}>
        {(['X', 'Y', 'Z'] as const).map((label, axis) => (
          <SliderControl
            key={label}
            label={label}
            onCancel={cancel}
            onChange={(value) => preview(positionWith(axis as 0 | 1 | 2, value))}
            onCommit={(value) => commit(positionWith(axis as 0 | 1 | 2, value))}
            precision={2}
            restoreOnCommit={false}
            step={0.01}
            unit="m"
            value={placed.position[axis]!}
          />
        ))}
      </PanelSection>

      <PanelSection title={i18n._({ id: 'node.robot.panel.facing', message: 'Facing' })}>
        <SliderControl
          label={i18n._({ id: 'node.robot.panel.yaw', message: 'Yaw' })}
          onCancel={cancel}
          onChange={(degrees) => preview({ rotation: degrees / DEGREES })}
          onCommit={(degrees) => commit({ rotation: degrees / DEGREES })}
          precision={0}
          restoreOnCommit={false}
          step={1}
          unit="°"
          value={Math.round(wrapDegrees(placed.rotation * DEGREES))}
        />
      </PanelSection>

      <PanelSection title={i18n._({ id: 'node.robot.panel.robotSection', message: 'What it is' })}>
        <Fact
          label={i18n._({ id: 'node.robot.panel.embodiment', message: 'Embodiment' })}
          value={String(node.embodiment)}
        />
        {reference.success && (
          <>
            <Fact
              label={i18n._({ id: 'node.robot.panel.catalog', message: 'Catalog' })}
              value={reference.data.source}
            />
            <Fact
              label={i18n._({ id: 'node.robot.panel.entry', message: 'Entry' })}
              value={reference.data.id}
            />
          </>
        )}
      </PanelSection>

      <PanelSection title={i18n._({ id: 'node.robot.panel.restPose', message: 'Rest pose' })}>
        {joints
          ? joints.map((joint) => (
              <JointControl
                joint={joint}
                key={joint.name}
                onCancel={cancel}
                onChange={(value) => preview(jointValuesWith(joint.name, value))}
                onCommit={(value) => commit(jointValuesWith(joint.name, value))}
                value={storedValues.get(joint.name) ?? 0}
              />
            ))
          : storedJoints.map(([name, value]) => <Fact key={name} label={name} value={value} />)}
        {joints?.length === 0 && (
          <p className="px-1 text-muted-foreground text-xs">
            {i18n._({ id: 'node.robot.panel.noJoints', message: 'No joint to pose.' })}
          </p>
        )}
        {(joints ? joints.length > 0 : storedJoints.length > 0) && (
          <ActionGroup>
            <ActionButton
              className="disabled:pointer-events-none disabled:opacity-50"
              disabled={storedJoints.length === 0}
              icon={<RotateCcw className="h-3.5 w-3.5" />}
              label={i18n._({ id: 'node.robot.panel.resetPose', message: 'Reset pose' })}
              onClick={() => commit({ jointValues: {} })}
            />
          </ActionGroup>
        )}
      </PanelSection>

      <PanelSection title={i18n._({ id: 'node.robot.panel.actions', message: 'Actions' })}>
        <ActionGroup>
          <ActionButton
            icon={<Move className="h-3.5 w-3.5" />}
            label={i18n._({ id: 'node.robot.panel.move', message: 'Move' })}
            onClick={handleMove}
          />
          <ActionButton
            icon={<Copy className="h-3.5 w-3.5" />}
            label={i18n._({ id: 'node.robot.panel.duplicate', message: 'Duplicate' })}
            onClick={handleDuplicate}
          />
          <ActionButton
            className="hover:bg-red-500/20"
            icon={<Trash2 className="h-3.5 w-3.5 text-red-600 dark:text-red-400" />}
            label={i18n._({ id: 'node.robot.panel.delete', message: 'Delete' })}
            onClick={handleDelete}
          />
        </ActionGroup>
      </PanelSection>
    </PanelWrapper>
  )
}

/**
 * One joint: revolute in degrees within its limits, prismatic in metres within its limits (an
 * infinite limit leaves that side open), a continuous joint, or a revolute one unbounded both
 * ways, edited as its stored turn without bounds and read out within ±180° (the same turn).
 * Stored in radians and metres.
 */
export function JointControl({
  joint,
  onCancel,
  onChange,
  onCommit,
  value,
}: {
  joint: RobotJoint
  onCancel: () => void
  onChange: (value: number) => void
  onCommit: (value: number) => void
  value: number
}) {
  if (joint.type === 'prismatic') {
    return (
      <SliderControl
        label={joint.name}
        max={joint.limits?.upper}
        min={joint.limits?.lower}
        onCancel={onCancel}
        onChange={onChange}
        onCommit={onCommit}
        precision={3}
        restoreOnCommit={false}
        step={0.005}
        unit="m"
        value={value}
      />
    )
  }
  const limits = joint.type === 'revolute' ? joint.limits : null
  const limited =
    limits && (Number.isFinite(limits.lower) || Number.isFinite(limits.upper)) ? limits : null
  return (
    <SliderControl
      label={joint.name}
      max={limited ? limited.upper * DEGREES : undefined}
      min={limited ? limited.lower * DEGREES : undefined}
      onCancel={onCancel}
      onChange={(next) => onChange(next / DEGREES)}
      onCommit={(next) => onCommit(next / DEGREES)}
      precision={1}
      readout={limited ? undefined : wrapDegrees}
      restoreOnCommit={false}
      step={1}
      unit="°"
      value={value * DEGREES}
    />
  )
}
