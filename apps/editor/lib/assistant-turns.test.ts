import { expect, test } from 'bun:test'
import {
  beginSceneSave,
  isAssistantTurnRunning,
  markAssistantTurn,
  sceneSavesSettled,
} from './assistant-session'

test('a project is marked busy only while its turn runs', () => {
  expect(isAssistantTurnRunning('scene_turns')).toBe(false)
  const release = markAssistantTurn('scene_turns')
  expect(isAssistantTurnRunning('scene_turns')).toBe(true)
  expect(isAssistantTurnRunning('scene_other')).toBe(false)
  release()
  release()
  expect(isAssistantTurnRunning('scene_turns')).toBe(false)
})

test('a save is refused during a turn, and a turn waits for a save already started', async () => {
  const endSave = beginSceneSave('scene_saves')
  expect(endSave).not.toBeNull()
  const release = markAssistantTurn('scene_saves')
  expect(beginSceneSave('scene_saves')).toBeNull()
  let settled = false
  const waiting = sceneSavesSettled('scene_saves').then(() => {
    settled = true
  })
  await Promise.resolve()
  expect(settled).toBe(false)
  endSave?.()
  await waiting
  expect(settled).toBe(true)
  release()
  const next = beginSceneSave('scene_saves')
  expect(next).not.toBeNull()
  next?.()
  await sceneSavesSettled('scene_saves')
})
