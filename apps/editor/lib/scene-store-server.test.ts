import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SceneStore } from '@pascal-app/mcp/storage'
import { __resetSceneStoreForTests, getSceneOperations, getSceneStore } from './scene-store-server'

// Real stores in a temp directory, not mock.module: bun module mocks outlive
// this file and would replace '@pascal-app/mcp/*' for every later test file.
const tempDir = mkdtempSync(join(tmpdir(), 'scene-store-server-'))
const savedDbPath = process.env.PASCAL_DB_PATH
const opened = new Set<SceneStore>()

async function openStore(): Promise<SceneStore> {
  const store = await getSceneStore()
  opened.add(store)
  return store
}

beforeAll(() => {
  process.env.PASCAL_DB_PATH = join(tempDir, 'pascal.db')
})

afterEach(() => {
  for (const store of opened) (store as { close?: () => void }).close?.()
  opened.clear()
  __resetSceneStoreForTests()
})

afterAll(() => {
  if (savedDbPath === undefined) delete process.env.PASCAL_DB_PATH
  else process.env.PASCAL_DB_PATH = savedDbPath
  rmSync(tempDir, { recursive: true, force: true })
})

describe('getSceneStore', () => {
  test('returns the same promise on repeated calls', async () => {
    __resetSceneStoreForTests()

    const a = getSceneStore()
    const b = getSceneStore()

    expect(a).toBe(b)
    await openStore()
  })

  test('resolves to the same store instance across calls', async () => {
    __resetSceneStoreForTests()

    const storeA = await openStore()
    const storeB = await openStore()

    expect(storeA).toBe(storeB)
  })

  test('reset helper clears the cached singleton', async () => {
    __resetSceneStoreForTests()

    const first = await openStore()
    __resetSceneStoreForTests()
    const second = await openStore()

    expect(first).not.toBe(second)
  })

  test('getSceneOperations wraps the cached store', async () => {
    __resetSceneStoreForTests()

    const store = await openStore()
    const operations = await getSceneOperations()
    await store.save({
      id: 'wrapped-store',
      name: 'Wrapped store',
      projectId: null,
      graph: { nodes: {}, rootNodeIds: [] } as never,
    })

    expect((await operations.loadStoredScene('wrapped-store'))?.name).toBe('Wrapped store')
  })
})
