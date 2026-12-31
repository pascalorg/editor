import { afterEach, describe, expect, test } from 'bun:test'
import {
  canUndoDirectoryChange,
  directoryChange,
  type EditorHostPanel,
  editorHostPanelRegistry,
  managedPluginIds,
  pluginInstallLocks,
  registerEditorHostPanel,
  setPluginDirectoryContext,
  setPluginInstallLocks,
  showsPluginManager,
} from './plugin-panels'

describe('editorHostPanelRegistry', () => {
  afterEach(() => editorHostPanelRegistry.reset())

  test('maps registered node kinds back to their owning host panel', () => {
    registerEditorHostPanel({
      id: 'pascal:trees:trees',
      label: 'Nature',
      icon: { kind: 'url', src: '/nature.webp' },
      component: async () => ({ default: () => null }),
      kinds: ['trees:tree', 'trees:flower', 'trees:grass'],
    })

    expect(editorHostPanelRegistry.panelForKind('trees:flower')).toBe('pascal:trees:trees')
    expect(editorHostPanelRegistry.panelForKind('wall')).toBeUndefined()
  })
})

const panel = (id: string, pluginId?: string): EditorHostPanel => ({
  component: async () => ({ default: () => null }),
  icon: { kind: 'url', src: '/x.webp' },
  id,
  label: id,
  ...(pluginId ? { pluginId } : {}),
})

describe('managedPluginIds', () => {
  test('counts plugins, not panels — one plugin with two panels is one plugin', () => {
    expect(
      managedPluginIds([
        panel('pascal:boots:game', 'pascal:boots'),
        panel('pascal:boots:keep', 'pascal:boots'),
        panel('pascal:trees:nature', 'pascal:trees'),
      ]),
    ).toEqual(['pascal:boots', 'pascal:trees'])
  })

  test("the editor's own panels are not plugins", () => {
    // No `pluginId` means it came from the host app, not from a plugin, and
    // there is nothing to install or uninstall.
    expect(managedPluginIds([panel('site'), panel('settings')])).toEqual([])
    expect(managedPluginIds([])).toEqual([])
  })
})

/**
 * THE EMPTY LOBBY PANEL (owner report 2026-08-31). `/play/<id>` mounts the
 * editor read-only and registers no host panels, so the plugin *manager* was
 * the only tab in the rail: it opened by default onto a bare "Plugins" heading
 * eating ~40% of a visitor's window. Dropping the last tab makes the v2 layout
 * drop the left column entirely, which is the lobby as designed.
 *
 * The line to hold is that this hides an EMPTY manager and never a populated
 * one — a read-only viewer in the real editor can still see what a project uses.
 */
describe('showsPluginManager', () => {
  test('the open lobby — read-only with nothing registered — gets no rail at all', () => {
    expect(
      showsPluginManager({ managedPluginCount: 0, readOnly: true, workspaceMode: 'edit' }),
    ).toBe(false)
  })

  test('a read-only editor keeps the manager as soon as a plugin is registered', () => {
    // Browsing what a project uses is a read, and the install button is
    // already disabled on its own.
    expect(
      showsPluginManager({ managedPluginCount: 1, readOnly: true, workspaceMode: 'edit' }),
    ).toBe(true)
  })

  test('a writable scene always keeps it, even with zero plugins', () => {
    // The empty state is still useful to an owner: it is where "Create a
    // Pascal plugin" lives.
    expect(
      showsPluginManager({ managedPluginCount: 0, readOnly: false, workspaceMode: 'edit' }),
    ).toBe(true)
    expect(
      showsPluginManager({ managedPluginCount: 3, readOnly: false, workspaceMode: 'edit' }),
    ).toBe(true)
  })

  test('never outside the edit workspace — studio has its own rail', () => {
    for (const readOnly of [false, true]) {
      for (const managedPluginCount of [0, 2]) {
        expect(
          showsPluginManager({ managedPluginCount, readOnly, workspaceMode: 'studio' }),
          `readOnly=${readOnly} count=${managedPluginCount}`,
        ).toBe(false)
      }
    }
  })

  test('the pre-existing behaviour is unchanged for the normal editor', () => {
    // Regression fence: before this gate the rule was `workspaceMode === 'edit'`
    // alone. Every writable edit-workspace case must still answer the same.
    for (const managedPluginCount of [0, 1, 5]) {
      expect(
        showsPluginManager({ managedPluginCount, readOnly: false, workspaceMode: 'edit' }),
      ).toBe(true)
    }
  })
})

describe('pluginInstallLocks', () => {
  afterEach(() => setPluginInstallLocks({}))

  test('replaces the whole lock set and notifies subscribers with a new snapshot', () => {
    let notified = 0
    const unsubscribe = pluginInstallLocks.subscribe(() => {
      notified += 1
    })
    const before = pluginInstallLocks.getSnapshot()
    setPluginInstallLocks({
      'pascal:architect': { actionLabel: 'Upgrade', onAction: () => {}, reason: 'Pro plan' },
    })
    const after = pluginInstallLocks.getSnapshot()

    expect(after).not.toBe(before)
    expect(Object.keys(after)).toEqual(['pascal:architect'])
    setPluginInstallLocks({})
    expect(pluginInstallLocks.getSnapshot()).toEqual({})
    expect(notified).toBe(2)
    unsubscribe()
  })
})

describe('plugin directory changes', () => {
  afterEach(() => {
    setPluginDirectoryContext({})
    setPluginInstallLocks({})
  })
  test('refuses swaps and cascades before they could bypass review or break undo', () => {
    setPluginDirectoryContext({ planChange: () => ({ next: ['base', 'tools'] }) })
    expect(directoryChange('tools', true, ['other'])).toHaveProperty('error')
    expect(directoryChange('old', false, ['old', 'base'])).toHaveProperty('error')
    setPluginDirectoryContext({ planChange: () => ({ next: [] }) })
    expect(directoryChange('old', false, ['old', 'base'])).toHaveProperty('error')
  })
  test('undo works when the host lists a nested requirement first', () => {
    setPluginDirectoryContext({
      planChange: (id, _, current) =>
        id === 'root' && current.includes('base')
          ? { error: 'Required by base' }
          : { next: current.filter((item) => item !== id) },
    })
    expect(
      canUndoDirectoryChange({
        id: 'tools',
        installed: true,
        before: [],
        after: ['root', 'base', 'tools'],
      }),
    ).toBe(true)
  })
  test('undo checks the whole group again', () => {
    const edit = {
      id: 'tools',
      installed: true,
      before: ['other'],
      after: ['other', 'tools', 'base'],
    }
    expect(canUndoDirectoryChange(edit)).toBe(true)
    setPluginDirectoryContext({
      planChange: (id, _, current) =>
        id === 'base' ? { error: 'Required' } : { next: current.filter((item) => item !== id) },
    })
    expect(canUndoDirectoryChange(edit)).toBe(false)
  })
  test('a lock acquired after preflight also blocks an indirect install', () => {
    const current = ['other']
    setPluginDirectoryContext({
      planChange: (id, _, before) => ({ next: [...before, id, 'base'] }),
    })
    expect(directoryChange('tools', true, current)).toEqual({ next: ['other', 'tools', 'base'] })
    setPluginInstallLocks({
      base: { reason: 'Upgrade required', actionLabel: 'Upgrade', onAction: () => {} },
    })
    expect(directoryChange('tools', true, current)).toEqual({ error: 'Upgrade required' })
    expect(current).toEqual(['other'])
  })
  test('the host can refuse a removal, standalone directories still remove just the target', () => {
    const current = ['base', 'tools']
    expect(directoryChange('base', false, current)).toEqual({ next: ['tools'] })
    setPluginDirectoryContext({ planChange: () => ({ error: 'Required by Tools' }) })
    expect(directoryChange('base', false, current)).toEqual({ error: 'Required by Tools' })
  })
})
