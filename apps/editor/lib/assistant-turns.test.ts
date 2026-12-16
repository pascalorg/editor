import { expect, test } from 'bun:test'
import { isAssistantTurnRunning, markAssistantTurn } from './assistant-session'

test('a project is marked busy only while its turn runs', () => {
  expect(isAssistantTurnRunning('scene_turns')).toBe(false)
  const release = markAssistantTurn('scene_turns')
  expect(isAssistantTurnRunning('scene_turns')).toBe(true)
  expect(isAssistantTurnRunning('scene_other')).toBe(false)
  release()
  release()
  expect(isAssistantTurnRunning('scene_turns')).toBe(false)
})
