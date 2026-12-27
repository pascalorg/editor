import { afterEach, describe, expect, test } from 'bun:test'
import { createElement } from 'react'
import type { SidebarTab } from '../components/ui/sidebar/tab-bar'
import { useShownSidebarPanel } from '../lib/sidebar-panel'
import { withSelectionHarness } from '../test-utils/selection-harness'
import useEditor, { DEFAULT_PERSISTED_EDITOR_UI_STATE, editorUiStateOnOpen } from './use-editor'
import { sceneLayout } from './view-layout'

/**
 * A project always opens in select mode.
 *
 * The armed tool used to ride along in the persisted UI preferences, so whatever
 * the last session left armed came back on the next load and the first canvas
 * click drew a wall (or dropped an item) instead of selecting what the user
 * clicked on. `partialize` no longer writes the tool, and a blob written before
 * that must not re-arm one either — which is what these cover. Everything else
 * in the blob is a real preference and still has to come back.
 */
describe('opening a project', () => {
  test('a persisted wall tool is not armed, and the preferences beside it survive', () => {
    const state = editorUiStateOnOpen({
      phase: 'building',
      toolMode: { mode: 'build', tool: 'wall' },
      mode: 'build',
      tool: 'wall',
      viewLayouts: { edit: sceneLayout('split') },
    })

    expect(state.toolMode).toEqual({ mode: 'select' })
    expect(state.mode).toBe('select')
    expect(state.tool).toBeNull()
    expect(state.phase).toBe('building')
    expect(state.viewLayouts).toEqual({ edit: sceneLayout('split') })
  })

  test('the 2D plan opens in select mode as well', () => {
    const state = editorUiStateOnOpen({
      phase: 'building',
      toolMode: { mode: 'build', tool: 'slab' },
      mode: 'build',
      tool: 'slab',
      viewLayouts: { edit: sceneLayout('2d') },
    })

    expect(state.viewLayouts).toEqual({ edit: sceneLayout('2d') })
    expect(state.mode).toBe('select')
    expect(state.tool).toBeNull()
  })

  test('a persisted item tool leaves no catalog category armed either', () => {
    const state = editorUiStateOnOpen({
      phase: 'building',
      toolMode: { mode: 'build', tool: 'item' },
      mode: 'build',
      tool: 'item',
      catalogCategory: 'kitchen',
    })

    expect(state.phase).toBe('building')
    expect(state.mode).toBe('select')
    expect(state.tool).toBeNull()
    expect(state.catalogCategory).toBeNull()
  })

  test('a phase stored before Structure and Furnish merged opens inside the building', () => {
    // Browsers still hold `structure` / `furnish` from before the merge.
    for (const stored of ['structure', 'furnish']) {
      expect(editorUiStateOnOpen({ phase: stored as never }).phase).toBe('building')
    }
    expect(editorUiStateOnOpen({ phase: 'site' }).phase).toBe('site')
    expect(editorUiStateOnOpen({ phase: 'garden' as never }).phase).toBe('site')
  })

  test('the brush modes do not come back armed', () => {
    // Paint and sculpt hold an interaction scope for the whole mode, so opening
    // into one is the same class of surprise as opening into a build tool.
    expect(editorUiStateOnOpen({ phase: 'site', mode: 'terrain-sculpt' }).mode).toBe('select')
    expect(editorUiStateOnOpen({ phase: 'building', mode: 'material-paint' }).mode).toBe('select')
  })

  test('a blob from the Elements/Rooms layer days opens in select mode, its layer dropped', () => {
    const state = editorUiStateOnOpen({
      phase: 'building',
      structureLayer: 'zones',
      toolMode: { mode: 'build', tool: 'zone' },
      mode: 'build',
      tool: 'zone',
    } as never)

    expect(state).not.toHaveProperty('structureLayer')
    expect(state.mode).toBe('select')
    expect(state.tool).toBeNull()
  })

  test('an empty blob opens on the defaults', () => {
    expect(editorUiStateOnOpen(null)).toEqual(DEFAULT_PERSISTED_EDITOR_UI_STATE)
  })
})

const STORAGE_KEY = 'pascal-editor-ui-preferences'
const savedWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
afterEach(() => {
  if (savedWindow) Object.defineProperty(globalThis, 'window', savedWindow)
  else Reflect.deleteProperty(globalThis, 'window')
})

/** A browser's localStorage, seeded with what an earlier session left behind (a string as is). */
function stubStorage(stored: Record<string, unknown> = {}) {
  const values = new Map(
    Object.entries(stored).map(
      ([key, value]) => [key, typeof value === 'string' ? value : JSON.stringify(value)] as const,
    ),
  )
  const localStorage: Partial<Storage> = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => void values.set(key, value),
    removeItem: (key) => void values.delete(key),
  }
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { localStorage } })
  return { read: (key: string) => JSON.parse(values.get(key) ?? 'null') }
}

let fresh = 0
/** The editor store as a page load creates it: not yet rehydrated (`skipHydration`). */
async function loadEditorStore() {
  const { default: useEditor } = await import(`./use-editor.tsx?load=${++fresh}`)
  return useEditor as typeof import('./use-editor').default
}

describe('reopening the editor', () => {
  // The editor rehydrates in a mount effect, after the host's own mount effects
  // have written to the store. Each write saves the whole state, so a write
  // saved before rehydrate would replace the stored preferences with the
  // defaults before they are read.
  test('a write before the store rehydrates leaves the stored panel to come back', async () => {
    const storage = stubStorage({
      [STORAGE_KEY]: { state: { sidebarPanels: { edit: 'ai' } }, version: 0 },
    })
    const useEditor = await loadEditorStore()

    useEditor.getState().setCanFindNode(true)
    await useEditor.persist.rehydrate()

    expect(useEditor.getState().activeSidebarPanel).toBe('ai')
    expect(useEditor.getState().canFindNode).toBe(true)
    expect(storage.read(STORAGE_KEY).state.sidebarPanels).toEqual({ edit: 'ai' })
  })

  test('each workspace reopens its own panel, and a reload opens Edit on its own', async () => {
    stubStorage()
    const firstSession = await loadEditorStore()
    await firstSession.persist.rehydrate()
    const editor = () => firstSession.getState()

    editor().setActiveSidebarPanel('ai')
    editor().setWorkspaceMode('studio')
    editor().setActiveSidebarPanel('studio-materials')
    editor().setWorkspaceMode('edit')
    expect(editor().activeSidebarPanel).toBe('ai')
    editor().setWorkspaceMode('studio')
    expect(editor().activeSidebarPanel).toBe('studio-materials')

    const nextSession = await loadEditorStore()
    await nextSession.persist.rehydrate()
    expect(nextSession.getState().workspaceMode).toBe('edit')
    expect(nextSession.getState().activeSidebarPanel).toBe('ai')
    nextSession.getState().setWorkspaceMode('studio')
    expect(nextSession.getState().activeSidebarPanel).toBe('studio-materials')
  })

  test('a reload with the terrain brush in hand opens in the phase it was armed from', async () => {
    stubStorage()
    const firstSession = await loadEditorStore()
    await firstSession.persist.rehydrate()
    firstSession.getState().setPhase('building')
    firstSession.getState().armToolMode({ mode: 'terrain-sculpt' })
    expect(firstSession.getState().phase).toBe('site')

    const nextSession = await loadEditorStore()
    await nextSession.persist.rehydrate()
    expect(nextSession.getState().phase).toBe('building')
    expect(nextSession.getState().mode).toBe('select')
  })

  test('an unreadable stored blob opens on the defaults, and the next change replaces it', async () => {
    const storage = stubStorage({ [STORAGE_KEY]: '{"state":{"sidebarPanels"' })
    const useEditor = await loadEditorStore()
    await useEditor.persist.rehydrate()

    expect(useEditor.persist.hasHydrated()).toBe(true)
    expect(useEditor.getState().activeSidebarPanel).toBe('build')
    useEditor.getState().setActiveSidebarPanel('ai')
    expect(storage.read(STORAGE_KEY).state.sidebarPanels).toEqual({ edit: 'ai' })
  })

  test("a tab whose preferences did not change leaves another tab's panel stored", async () => {
    const storage = stubStorage()
    const staleTab = await loadEditorStore()
    await staleTab.persist.rehydrate()
    staleTab.getState().setActiveSidebarPanel('build')
    const otherTab = await loadEditorStore()
    await otherTab.persist.rehydrate()
    otherTab.getState().setActiveSidebarPanel('ai')

    staleTab.getState().setCanFindNode(true)

    expect(storage.read(STORAGE_KEY).state.sidebarPanels).toEqual({ edit: 'ai' })
  })
})

describe('the rail', () => {
  test('a remembered panel the rail lacks shows the first tab, keeps the pick, and comes back', async () => {
    const tab = (id: string): SidebarTab => ({ id, label: id })
    let shown = ''
    function Rail({ tabs }: { tabs: SidebarTab[] }) {
      shown = useShownSidebarPanel(tabs)
      return null
    }

    await withSelectionHarness(async ({ render }) => {
      useEditor.setState({
        workspaceMode: 'edit',
        activeSidebarPanel: 'nature',
        sidebarPanels: { edit: 'nature' },
      })

      await render(createElement(Rail, { tabs: [tab('build'), tab('paint')] }))
      expect(shown).toBe('build')
      expect(useEditor.getState().activeSidebarPanel).toBe('build')
      expect(useEditor.getState().sidebarPanels).toEqual({ edit: 'nature' })

      await render(createElement(Rail, { tabs: [tab('build'), tab('paint'), tab('nature')] }))
      expect(shown).toBe('nature')
      expect(useEditor.getState().activeSidebarPanel).toBe('nature')
    })
  })
})
