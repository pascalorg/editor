import { afterEach, expect, test } from 'bun:test'
import { AnyNode, type AnyNodeId, type RobotNode, useScene } from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { control, renderPanelControls } from '../__tests__/panel-controls'
import RobotPanel, { JointControl } from './panel'
import type { RobotJoint } from './urdf'

/**
 * The inspector's angles: a continuous joint and the yaw are read out within ±180° (the same turn)
 * and take any value typed or dragged, never held to ±180°; a joint's edit value is its stored
 * turn, so a step from it keeps the turn. A stored placement that is not numbers reads as 0.
 */

const savedScene = useScene.getState()
afterEach(() => useScene.setState(savedScene))

function select(jointValues: Record<string, number>, rotation = 0) {
  const robot = AnyNode.parse({ type: 'robot', id: 'robot_panel', jointValues, rotation })
  useScene.setState({ nodes: { [robot.id]: robot } as Record<AnyNodeId, AnyNode> })
  useViewer.getState().setSelection({ selectedIds: [robot.id as AnyNodeId] })
}
const stored = () => useScene.getState().nodes['robot_panel' as AnyNodeId] as unknown as RobotNode
const DEGREES = 180 / Math.PI

test('a continuous joint reads within ±180° and stores what is typed beyond it', () => {
  select({ wrist_roll: 7 })
  const wrist = control(
    renderPanelControls(<RobotPanel />),
    'SliderControl',
    'Rest pose',
    'wrist_roll',
  )
  expect(wrist.min).toBeUndefined()
  expect(wrist.max).toBeUndefined()
  expect(wrist.value).toBeCloseTo(7 * DEGREES, 9)
  expect(wrist.readout(wrist.value)).toBeCloseTo(7 * DEGREES - 360, 9)
  wrist.onCommit(270)
  expect(stored().jointValues.wrist_roll).toBeCloseTo(270 / DEGREES, 12)
})

test('a step from a continuous joint at 270° stores 271°, not a turn less', () => {
  select({ wrist_roll: 270 / DEGREES })
  const wrist = control(
    renderPanelControls(<RobotPanel />),
    'SliderControl',
    'Rest pose',
    'wrist_roll',
  )
  expect(wrist.value).toBeCloseTo(270, 9)
  expect(wrist.readout(wrist.value)).toBeCloseTo(-90, 9)
  wrist.onCommit(wrist.value + 1)
  expect(stored().jointValues.wrist_roll! * DEGREES).toBeCloseTo(271, 9)
})

test('a revolute joint unbounded both ways reads like a continuous one; one bound is kept', () => {
  const joint = (lower: number, upper: number): RobotJoint => ({
    name: 'wheel',
    type: 'revolute',
    parent: 'body',
    child: 'tyre',
    axis: [0, 0, 1],
    origin: { xyz: [0, 0, 0], rpy: [0, 0, 0] },
    limits: { lower, upper },
  })
  const slider = (lower: number, upper: number) =>
    control(
      renderPanelControls(
        <JointControl
          joint={joint(lower, upper)}
          onCancel={() => {}}
          onChange={() => {}}
          onCommit={() => {}}
          value={6}
        />,
      ),
      'SliderControl',
      '',
      'wheel',
    )
  const free = slider(-Infinity, Infinity)
  expect([free.min, free.max]).toEqual([undefined, undefined])
  expect(free.value).toBeCloseTo(6 * DEGREES, 9)
  expect(free.readout(free.value)).toBeCloseTo(6 * DEGREES - 360, 9)
  const halfOpen = slider(-1.5, Infinity)
  expect(halfOpen.min).toBeCloseTo(-1.5 * DEGREES, 9)
  expect(halfOpen.max).toBe(Infinity)
  expect(halfOpen.readout).toBeUndefined()
})

test('a stored position or yaw that is not numbers reads as 0 instead of failing', () => {
  const robot = AnyNode.parse({ type: 'robot', id: 'robot_panel' })
  useViewer.getState().setSelection({ selectedIds: [robot.id as AnyNodeId] })
  useScene.setState({
    nodes: {
      robot_panel: { ...robot, position: null, rotation: 'north' },
    } as unknown as Record<AnyNodeId, AnyNode>,
  })
  const controls = renderPanelControls(<RobotPanel />)
  expect(
    ['X', 'Y', 'Z'].map((axis) => control(controls, 'SliderControl', 'Position', axis).value),
  ).toEqual([0, 0, 0])
  expect(control(controls, 'SliderControl', 'Facing', 'Yaw').value).toBe(0)
})

test('a limited joint keeps its limits as the range', () => {
  select({})
  const shoulder = control(
    renderPanelControls(<RobotPanel />),
    'SliderControl',
    'Rest pose',
    'shoulder',
  )
  expect(shoulder.min).toBeCloseTo(-1.6 * DEGREES, 9)
  expect(shoulder.max).toBeCloseTo(1.6 * DEGREES, 9)
})

test('the yaw takes a turn past 180°', () => {
  select({}, 4)
  const yaw = control(renderPanelControls(<RobotPanel />), 'SliderControl', 'Facing', 'Yaw')
  expect(yaw.min).toBeUndefined()
  expect(yaw.max).toBeUndefined()
  yaw.onCommit(270)
  expect(stored().rotation).toBeCloseTo(270 / DEGREES, 12)
})
