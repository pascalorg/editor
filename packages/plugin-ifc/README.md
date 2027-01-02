# Pascal IFC Import / Export plugin

The Pascal IFC plugin adds a project panel for importing `.ifc` building models
and exporting the current scene as IFC4. IFC import uses the existing
`@pascal-app/ifc-converter` pipeline. Imported nodes are added through the scene
store in one operation so the import is undoable and the current scene is kept.

The app's predev and prebuild hooks run `apps/editor/scripts/copy-web-ifc-wasm.mjs`.
The script resolves both browser WASM files from the installed `web-ifc` package
and writes them with its licence to `apps/editor/public/`. They are ignored by
Git and included in Turbo build outputs. The production app serves them at
`/web-ifc.wasm` and `/web-ifc-mt.wasm`. CI and Docker use the editor build.
The CLI stages the public directory into the Docker runtime. Self-hosts that
serve static files separately must deploy the generated public files as well.

This plugin contributes no node kinds. Its file workflow is an editor host panel
registered alongside the Pascal plugin manifest.
