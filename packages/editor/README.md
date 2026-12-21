# @pascal-app/editor

The Pascal building editor as a React component: tools, panels, the floor plan, views and the agent chat surfaces, composed over `@pascal-app/viewer`.

## Installation

```bash
npm install @pascal-app/core @pascal-app/viewer @pascal-app/editor @pascal-app/nodes
```

Load the built-in plugin once before mounting, as for the viewer (see the [viewer quick start](../viewer/README.md#usage)).

## Usage

```tsx
import { Editor } from '@pascal-app/editor'

export function ProjectPage({ projectId }: { projectId: string }) {
  return (
    <div className="dark" style={{ width: '100vw', height: '100vh' }}>
      <Editor
        layoutVersion="v2"
        projectId={projectId}
        onLoad={() => loadScene(projectId)}
        onSave={(scene) => saveScene(projectId, scene)}
        actionMenuPlacement="top"
        loadingSlot={<MyProjectSpinner />}
        onLoaderChange={(visible) => track('editor-loading', visible)}
      />
    </div>
  )
}
```

`apps/editor/components/scene-loader.tsx` is a complete host: navbar, sidebar tabs, toolbars and persistence.

## Snapshot completion

Hosts provide `onThumbnailCapture(blob, cameraData)` to store or download captures.
The snapshot shutter now supplies a `cameraData.requestId`. Process manual captures
(`cameraData.captureMode` is set) before any filter that skips background requests
with a `requestId`. After the image has been stored or its download started, emit
`snapshot:saved` from `@pascal-app/core`'s `emitter`, echoing that exact `requestId`
and the editor's `projectId`, with the image `id`, `url`, `width`, and `height`.
The overlay only completes for its own shutter request. Hosts that omit the ID or
skip every capture carrying an ID must update their handlers to avoid a stuck shutter.

Return a promise from the callback and reject it when saving or downloading fails.
The capture pipeline emits the correlated `snapshot:capture-failed` event; the
overlay displays the error and enables retry. Ephemeral captures return directly
to their caller and do not pass through host storage.

The standalone app downloads manual snapshots without replacing the project
thumbnail; background thumbnail captures continue to upload. Its saved event URL
is a temporary blob URL valid for 60 seconds. Consumers needing a persistent image
must save their own copy rather than retain that URL.

## Exporting the scene for another app

The export buttons in Settings → Export call `useEditor`'s `modelExport`; Send to Blender uses it with `download: false` and posts the GLB to the [Pascal add-on for Blender](https://github.com/pascalorg/blender-addon). A host can call it too and take the file itself, e.g. to post it to its own backend:

```ts
import { useEditor } from '@pascal-app/editor'

const modelExport = useEditor.getState().modelExport // null until the canvas has mounted
const artifact = await modelExport?.('glb', { download: false })
if (artifact) {
  // { blob, filename, warnings?, metadata? }
  await fetch('/api/exports', { method: 'POST', body: artifact.blob })
}
```

The format is one of `'glb' | 'usdz' | 'stl' | 'obj' | 'ifc' | 'print-stl' | 'print-3mf'`. `onlyVisible` defaults to `true`, as in the editor's own buttons, and the export resolves `null` if the scene renderer is missing. GLB, USDZ and IFC exports may also return `warnings`.

In a GLB, each scene node's glTF node carries `extras` a receiving app can read: `pascalId`, `kind` and `label` on every node, `polygon`, `color` and `open` on zones, `clips` (and `openable`) on parts that animate, `rotation` on the spawn point, and `camera` on any node with a saved view. A saved view is `{ position, target, mode?, fov?, zoom? }` in the scene's world coordinates (metres, Y up, as glTF); a perspective view without `fov` uses the editor's 50° vertical default. To rebuild one as a Blender camera, map `[x, y, z]` to `(x, -z, y)` and aim it at the target.

Custom node metadata is omitted by default. In Settings → Export → Export options, turn on **Include node metadata in GLB** for the next GLB download. Hosts can pass `{ includeNodeMetadata: true }` to `modelExport('glb', options)`. Non-empty authored metadata is written under `extras.metadata` on each exported identity node. Review custom fields before sharing the file.

`download: false` returns the file and does nothing else. Without it the editor first hands the file to the project file sink, then starts the browser download. To keep a copy of every export a person makes, register a sink:

```ts
import { setProjectFileSink } from '@pascal-app/core'

const clearSink = setProjectFileSink(async ({ blob, name }) => saveProjectFile(projectId, name, blob))
// on unmount: clearSink()
```

A sink that rejects fails the export, and the download does not start. A sink is not a way to skip the download; use `download: false` for that.

In Next.js 16 a body posted through a rewrite is cut at 10 MB unless you raise `experimental.proxyClientMaxBodySize` (older releases name it `middlewareClientMaxBodySize`). Next logs a warning, but the request still reaches your backend, without its tail. Check a GLB on arrival: it starts with `glTF`, and bytes 8–12 give its total length as a little-endian uint32, so a cut upload is easy to refuse.

## Host props

| Prop                  | What it does                                                                                                                                                                                                                                                                                                                         |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `loadingSlot`         | Your loading surface, shown in the canvas panes of both layouts and in 2D and 3D while the scene loads. The editor still decides when loading is over and fires `onLoaderChange`; a failed load always shows the editor's error and retry screen. Omit it or pass `null` for the default loader.                                     |
| `actionMenuPlacement` | `'bottom'` (default) or `'top'`. With `'top'`, the v2 layout gives the tool menu its own row under the toolbar, centred on the scene panes and following them in split, so the bottom strip is free; v1 floats it at the top edge. Mobile keeps the bottom rail.                                                                     |
| `viewBar`             | Each pane's view bar (v2, default `true`). Turn it off for a host that shows one fixed view.                                                                                                                                                                                                                                         |
| `sceneOverlay`        | Chrome over the 3D and 2D panes with the level selector and tool dock, hidden while no scene view is on screen.                                                                                                                                                                                                                      |
| `stageOverlay`        | A full-bleed surface over the whole stage; the scene stays mounted underneath. To show something beside the scene, register a view instead.                                                                                                                                                                                          |
| `columnTabId`         | One of `sidebarTabs` shown on a desktop in the column beside the side menu (v2), e.g. a chat, and listed in the menu; the editor opens on it. Opening a tool puts its panel in that column instead (close button or Escape brings the tab back), so the stage never loses more than one column. On a phone it stays one of the tabs. |
| `sideMenuFooter`      | Listed after the v2 side menu's entries on a desktop, e.g. a list of recent chats. A tab's `section` groups the menu's entries under a heading.                                                                                                                                                                                      |
| `pluginsMenuSection`  | The v2 side menu heading the one Plugins entry joins, e.g. "Project". That entry opens a panel listing the project's plugins and the plugin directory; the plugins have no entries of their own. Defaults to a Plugins heading.                                                                                                      |

## Theme

The editor sets no theme of its own: its chrome follows the nearest `.dark` ancestor, so leave the class off for a light editor. Menus and tooltips portal to `<body>`, so put `dark` there too (or on `<html>`) for a dark one. Hand the person a theme switch with `InterfaceThemeRow` in the settings panel's `preferences` slot:

```tsx
import { InterfaceThemeRow, SettingsPanel, type InterfaceTheme } from '@pascal-app/editor'

<SettingsPanel
  preferences={<InterfaceThemeRow value={theme} onChange={(next: InterfaceTheme) => setTheme(next)} />}
/>
```

`theme` is `'system' | 'light' | 'dark'`; applying it (toggling `.dark`) is the host's. A host that passes no row gets none. The Preview stage, the walkthrough HUD and the controls bar stay dark in either theme. The viewer's own "Scene theme" is separate (see [materials and themes](../../wiki/architecture/materials-and-themes.md)).

## Views

The stage is one or two panes, each showing a view: 3D, 2D, or one a plugin registers.

```tsx
import { openEditorView, PLUGINS_VIEW_ID, registerEditorHostView } from '@pascal-app/editor'

registerEditorHostView({
  id: 'acme:signage:schedule',
  label: 'Sign schedule',
  icon: { kind: 'url', src: '/icons/signs.webp' },
  component: () => import('./schedule-view'),
  pluginId: 'acme:signage',
})

openEditorView('acme:signage:schedule', { beside: true }) // split, next to the scene
openEditorView(PLUGINS_VIEW_ID) // the plugin directory
```

Each workspace keeps its own layout, and swapping panes never remounts the 3D canvas or the plan. `\` toggles split. The full contract is in [plugin authoring](../../wiki/architecture/plugin-authoring.md).

## Selecting and showing a node

The helpers the editor's own lists use:

```ts
import { enterUnitFocus, frameViewerNode, selectZoneOrRoom } from '@pascal-app/editor'

selectZoneOrRoom(zoneId) // 'room' for an enclosed room, else 'zone'
frameViewerNode(nodeId, source) // the node's saved view, else its box; the plan frames it when no 3D view is on screen
enterUnitFocus(unitId) // focus a unit, as the site panel does
```

What a host's chat points at (`useViewer.pointedIds`) lights in the plan and as a room outline, as well as in 3D. See [selection managers](../../wiki/architecture/selection-managers.md) and [point and ask](../../wiki/architecture/point-and-ask.md).

## Plugin chat surfaces

A plugin's `PluginChatExtension` can give a host's chat a start screen (`start`), shown while the thread is empty and acting through `ChatStartProps` (`send`, `attach`, `requirePro`). `IconRefGlyph` and `IconRefImage` render registry icons the way the editor does:

```tsx
import { IconRefGlyph } from '@pascal-app/editor'

<IconRefGlyph icon={view.icon} />
```

See [plugin authoring, agent tools and chat extensions](../../wiki/architecture/plugin-authoring.md#agent-tools-and-chat-extensions).
