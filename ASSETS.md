# Bundled Assets Licence and Provenance (`ASSETS.md`)

The root [`LICENSE`](LICENSE) (**MIT License**) covers the source code in this repository, including `@pascal-app/*` packages, `apps/editor`, `apps/ifc-converter`, the CLI, the MCP server, procedural node geometry (walls, slabs, roofs, stairs, openings, cabinets, and procedural items), and the deterministic asset generator scripts under [`scripts/`](scripts).

**Bundled 3D models, PBR textures, icons, demo scenes, and recorded audio files under [`apps/editor/public/`](apps/editor/public) (as well as remote catalog assets served from `editor.pascal.app` and Pascal's public storage bucket) are not covered by the code's MIT licence unless an asset group below explicitly states MIT or another open licence.** Until Pascal Group Inc. records a standalone licence grant for an unverified group, do not treat those files as MIT-licensed and do not redistribute them in third-party or commercial products.

## Summary by asset group

| Asset group | Location | Licence | Commercial / SaaS use | Original source | Attribution / conditions |
|---|---|---|---|---|---|
| Source code & procedural geometry | `packages/*`, `apps/*` source, `scripts/*` | [MIT](LICENSE) | Yes | Pascal Group Inc. and contributors | Retain copyright and MIT permission notice |
| Environment HDRIs (3 files) | `apps/editor/public/hdri/{meadow_2_1k,photo_studio_loft_hall_1k,venice_sunset_1k}.hdr` | [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) | Yes | Poly Haven ([`meadow_2`](https://polyhaven.com/a/meadow_2) and [`photo_studio_loft_hall`](https://polyhaven.com/a/photo_studio_loft_hall) by Sergej Majboroda; [`venice_sunset`](https://polyhaven.com/a/venice_sunset) by Greg Zaal) | None required |
| Web, app & PDF fonts | `apps/editor/public/fonts/*.ttf` (with [`LICENSE-Geist.txt`](apps/editor/public/fonts/LICENSE-Geist.txt), [`LICENSE-PlusJakartaSans.txt`](apps/editor/public/fonts/LICENSE-PlusJakartaSans.txt)), `apps/editor/app/fonts/*.woff` (with [`LICENSE.txt`](apps/editor/app/fonts/LICENSE.txt)), `packages/editor/src/lib/floorplan/pdf-fonts/*.ttf` | [SIL OFL 1.1](https://openfontlicense.org/) | Yes (bundling, web serving, and PDF embedding allowed; font files may not be sold standalone) | Tokotype (`Plus Jakarta Sans`), Vercel & basement.studio (`Geist`, `Geist Mono`), Google & Red Hat (`Liberation Sans`) | Retain exact copyright notices and OFL-1.1 text per font version (see Section 2); respect Reserved Font Names on modified derivatives |
| Synthesized UI, switch & turn sound cues (9 `.mp3` files) | `apps/editor/public/audios/sfx/{turn_done,turn_failed,turn_needs_input,viewer_hover,viewer_select,viewer_deselect,switch_on,switch_off,door_swing}.mp3` | [MIT](LICENSE) (repo + upstream notice in Section 3) | Yes | Generated deterministically by [`scripts/synth-turn-cues.ts`](scripts/synth-turn-cues.ts) and [`scripts/synth-viewer-cues.ts`](scripts/synth-viewer-cues.ts); five viewer/switch cues derive from Raphael Salaja's MIT [`@web-kits/audio`](https://github.com/raphaelsalaja/audio) "Minimal" kit | Retain both Pascal Group Inc.'s [`LICENSE`](LICENSE) and Raphael Salaja's MIT copyright & permission notice (recorded in [`scripts/synth-viewer-cues.ts`](scripts/synth-viewer-cues.ts) and Section 3) |
| Recorded / authored sound effects & audio | All other files in `apps/editor/public/audios/**` and `editor.pascal.app/audios/**` | **No licence recorded yet** (owner notice pending) | Not granted yet | Pascal-authored Logic Pro exports and recordings from the Pascal `/next` house | Do not redistribute without Pascal permission; override via `configureViewer({ sfxBaseUrl })` |
| Procedural urinal item | `apps/editor/public/items/urinal/{model.glb,thumbnail.png,floor-plan.png}` | [MIT](apps/editor/public/items/urinal/README.md) | Yes | Generated procedurally by [`scripts/generate-urinal.py`](scripts/generate-urinal.py) | Retain MIT copyright and permission notice |
| Bundled & hosted 3D item catalog | All other `apps/editor/public/items/<slug>/` directories and Pascal storage `items/system/<slug>/*` | **No licence recorded yet** (owner notice and per-model provenance pending) | Not granted yet | Synced from Pascal system catalog storage and Blender / glTF authoring pipelines | Do not redistribute without Pascal permission; supply custom catalog items, configure `assetsBaseUrl`, and audit/replace any existing absolute URLs in saved scenes |
| Material & PBR texture library | `apps/editor/public/material/{concrete,fabric,flooring,leather,metal,roofing,siding,wood}/` and `editor.pascal.app/material/*` | **No licence recorded yet** (owner notice and per-material source attribution pending) | Not granted yet | KTX2, WebP, JPG, and PNG PBR maps and swatches built from raw texture sources kept outside git | Do not redistribute without Pascal permission; untextured `colorPreset` / `sceneTheme` and map-less `MATERIAL_CATALOG` 3D finishes are MIT code (note: picker `previewThumbnailUrl` swatches still resolve `/material/flat/*_thumb.webp` via `assetsBaseUrl`) |
| Material preview cloth mesh | `apps/editor/public/material-preview/cloth-drape.glb` | **No licence recorded yet** (owner notice pending) | Not granted yet | Pascal-authored 1 m Blender cloth-drape simulation (`#1352`) | Do not redistribute without Pascal permission; loaded from root-relative `/material-preview/cloth-drape.glb` in `@pascal-app/editor`'s `fabric` and `leather` material preview |
| Editor & viewer UI icons | `apps/editor/public/icons/**` (`.webp`, `.svg`), `apps/editor/public/cursor.svg`, `public/icons/spawn-point.svg`, and `editor.pascal.app/icons/*` | **No licence recorded yet** (owner notice pending) | Not granted yet | Pascal-authored and AI-generated isometric WebP and SVG UI icons | Do not redistribute without Pascal permission; `configureViewer({ iconsBaseUrl })` redirects `@pascal-app/viewer/ui` control icons only, while `@pascal-app/editor` panels load root-relative `/icons/*` and `/cursor.svg` from the host |
| Bundled demo scene | `apps/editor/public/demos/demo_1.json` | **No licence recorded yet** (owner notice pending) | Not granted yet | Pascal sample scene graph referencing `/items/<slug>/model.glb` | Referenced models remain subject to the `items/` status above |
| Brand logos & scaffold SVGs | `apps/editor/public/pascal*.svg`, `assets/pascal-mark*.{svg,png}`, `skills/.claude-plugin/icon.png`, `skills/.cursor-plugin/pascal-mark-plate.svg`, `apps/editor/public/{next,vercel,turborepo-dark,turborepo-light,file-text,globe,window}.svg` | Trademarks reserved / `create-turbo` starter assets | Trademark use restricted | Pascal Group Inc. (`pascal*` and plugin listing icons), Vercel Inc. (`next`, `vercel`, `turborepo-*`, starter icons) | The MIT code licence does not grant trademark rights in Pascal or Vercel marks |
| Pascal Next demo recordings & GIFs | `docs/media/next-demo/*.gif` and release MP4s | [CC BY 4.0](docs/media/next-demo/LICENSE.md) | Yes | Pascal Group Inc. | Credit Pascal Group Inc., link CC BY 4.0, and indicate changes; no trademark grant |
| IFC parser for browsers | `apps/editor/public/web-ifc.wasm`, `apps/editor/public/web-ifc-mt.wasm` and `apps/editor/public/web-ifc-LICENSE.txt` | MPL-2.0 | See upstream licence | [That Open web-ifc](https://github.com/ThatOpen/engine_web-ifc) | The host copies the installed binaries unmodified and serves the package version, source location and licence with them. |
| IFC converter test fixtures | `apps/ifc-converter/public/test-ifc-files/*.ifc` and remote test bucket objects | **Unlicensed / conflicting** ([`test-ifc-files/README.md`](apps/ifc-converter/public/test-ifc-files/README.md)) | No (local converter testing only) | Public BIM sample repositories (`xeokit-sdk`, `youshengCode/IfcSampleFiles`, NIBS, Autodesk) | Keep conversions and renders internal; do not redistribute models or derivatives |

---

## Group details

### 1. Environment HDRIs (`apps/editor/public/hdri/`)

- **Files**: `meadow_2_1k.hdr`, `photo_studio_loft_hall_1k.hdr`, and `venice_sunset_1k.hdr` (1024x512 Radiance RGBE).
- **Source & licence**: [**Meadow 2**](https://polyhaven.com/a/meadow_2) (by Sergej Majboroda), [**Photo Studio Loft Hall**](https://polyhaven.com/a/photo_studio_loft_hall) (by Sergej Majboroda), and [**Venice Sunset**](https://polyhaven.com/a/venice_sunset) (by Greg Zaal) on Poly Haven, each released into the public domain under [**CC0 1.0 Universal**](https://creativecommons.org/publicdomain/zero/1.0/) and self-hosted in `apps/editor/public/hdri/` (`#473`, `#1352`) to avoid runtime third-party CDN fetches.
- **Runtime note**: `@pascal-app/viewer`'s [`SceneEnvironment`](packages/viewer/src/components/viewer/scene-environment.tsx) generates a procedural gradient sky (or uses Three.js's built-in `RoomEnvironment`) at runtime rather than fetching HDR files, while `@pascal-app/editor`'s [`material-preview-dialog.tsx`](packages/editor/src/components/ui/controls/material-preview-dialog.tsx) loads root-relative `/hdri/photo_studio_loft_hall_1k.hdr` (`Interior`), `/hdri/meadow_2_1k.hdr` (`Morning`), and `/hdri/venice_sunset_1k.hdr` (`Sunset`) for interactive material previews (`#1352`).
- **Commercial / SaaS & attribution**: Permitted for any purpose, including commercial SaaS products, with no attribution required.

### 2. Fonts (`apps/editor/public/fonts/`, `apps/editor/app/fonts/`, `packages/editor/src/lib/floorplan/pdf-fonts/`)

Bundled font files are licensed under the [**SIL Open Font License, Version 1.1 (OFL-1.1)**](https://openfontlicense.org/). Because some binaries embed OpenType `name` table notices (`nameID 0`/`13`/`14`) while others omit them, each bundled set is listed separately with its exact copyright notice and licence file:

- **`apps/editor/app/fonts/{GeistVF.woff,GeistMonoVF.woff}`** (Geist & Geist Mono variable fonts, Version `1.200`, loaded in [`apps/editor/app/layout.tsx`](apps/editor/app/layout.tsx)): These WOFF binaries do **not** embed OpenType copyright or licence records (`nameID 0`, `13`, or `14`). Their exact upstream OFL-1.1 notice from [`vercel/geist-font@1.2.0`](https://github.com/vercel/geist-font/blob/1.2.0/LICENSE.txt) (`Copyright (c) 2023 Vercel, in collaboration with basement.studio`) is bundled adjacent in [`apps/editor/app/fonts/LICENSE.txt`](apps/editor/app/fonts/LICENSE.txt).
- **`apps/editor/public/fonts/geist-regular.ttf`** (Geist Regular, Version `1.401`): Embeds OpenType `nameID 0` (`Copyright 2024 The Geist Project Authors (https://github.com/vercel/geist-font.git)`) and the short `nameID 13` OFL-1.1 summary. The full upstream OFL-1.1 text from [`vercel/geist-font`](https://github.com/vercel/geist-font/blob/main/LICENSE.txt) (`Copyright (c) 2023 Vercel, in collaboration with basement.studio`) is bundled adjacent in [`apps/editor/public/fonts/LICENSE-Geist.txt`](apps/editor/public/fonts/LICENSE-Geist.txt).
- **`apps/editor/public/fonts/PlusJakartaSans-SemiBold.ttf`** (Version `2.071`): Embeds OpenType `nameID 0` (`Copyright 2020 The Plus Jakarta Sans Project Authors (https://github.com/tokotype/PlusJakartaSans)`) and the short `nameID 13` OFL-1.1 summary, designed by Gumpita Rahayu / Tokotype. The full upstream OFL-1.1 text is bundled adjacent in [`apps/editor/public/fonts/LICENSE-PlusJakartaSans.txt`](apps/editor/public/fonts/LICENSE-PlusJakartaSans.txt).
- **`packages/editor/src/lib/floorplan/pdf-fonts/{GeistMono-Regular.ttf,GeistMono-Bold.ttf}`** (Version `1.700`): Embed OpenType `nameID 0` (`Copyright 2024 The Geist Project Authors (https://github.com/vercel/geist-font.git)`) and `nameID 13` (SIL OFL 1.1), with the full upstream OFL-1.1 notice (`Copyright (c) 2023 Vercel, in collaboration with basement.studio`) in [`LICENSE-GeistMono.txt`](packages/editor/src/lib/floorplan/pdf-fonts/LICENSE-GeistMono.txt).
- **`packages/editor/src/lib/floorplan/pdf-fonts/{LiberationSans-Regular.ttf,LiberationSans-Bold.ttf}`** (Version `2.1.5`): Embed OpenType `nameID 0` (`Digitized data copyright (c) 2010 Google Corporation.` / `Copyright (c) 2012 Red Hat, Inc.`) and `nameID 13` (`Licensed under the SIL Open Font License, Version 1.1`), with the full upstream OFL-1.1 notice (`Digitized data copyright (c) 2010 Google Corporation` with Reserved Font Names `Arimo`, `Tinos`, and `Cousine`; `Copyright (c) 2012 Red Hat, Inc.` with Reserved Font Name `Liberation`; [`liberationfonts/liberation-fonts@2.1.5`](https://github.com/liberationfonts/liberation-fonts/releases/tag/2.1.5)) in [`LICENSE-LiberationSans.txt`](packages/editor/src/lib/floorplan/pdf-fonts/LICENSE-LiberationSans.txt).

**Commercial / SaaS & attribution**: OFL-1.1 permits bundling, web font serving, and PDF embedding in commercial and SaaS software, provided the font files are not sold by themselves, copyright and OFL-1.1 notices are preserved when redistributing font files, and modified font derivatives do not use Reserved Font Names without permission.

### 3. Sound effects & audio (`apps/editor/public/audios/`)

- **MIT-licensed procedurally synthesized cues (9 `.mp3` files)**:
  - **Pascal-authored cues (4 files, covered by root [`LICENSE`](LICENSE))**:
    - `turn_done.mp3`, `turn_failed.mp3`, `turn_needs_input.mp3`: Rendered deterministically from sine partials with `ffmpeg` by [`scripts/synth-turn-cues.ts`](scripts/synth-turn-cues.ts) (`#1056`).
    - `door_swing.mp3`: Rendered deterministically from band-passed noise with `ffmpeg` by [`scripts/synth-viewer-cues.ts`](scripts/synth-viewer-cues.ts) (`#1227`).
  - **Derived from Raphael Salaja's "Minimal" UI sound kit (5 files, MIT)**:
    - `viewer_hover.mp3`, `viewer_select.mp3`, `viewer_deselect.mp3`, `switch_on.mp3`, `switch_off.mp3`: Rendered deterministically with `ffmpeg` by [`scripts/synth-viewer-cues.ts`](scripts/synth-viewer-cues.ts) (`#1227`) from the "Minimal" sound patch in Raphael Salaja's [`@web-kits/audio`](https://github.com/raphaelsalaja/audio/blob/main/LICENSE) repository.
    - Upstream MIT copyright and permission notice (also recorded in [`scripts/synth-viewer-cues.ts`](scripts/synth-viewer-cues.ts)):
      ```text
      MIT License

      Copyright (c) 2026 Raphael Salaja

      Permission is hereby granted, free of charge, to any person obtaining a copy
      of this software and associated documentation files (the "Software"), to deal
      in the Software without restriction, including without limitation the rights
      to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
      copies of the Software, and to permit persons to whom the Software is
      furnished to do so, subject to the following conditions:

      The above copyright notice and this permission notice shall be included in all
      copies or substantial portions of the Software.

      THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
      IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
      FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
      AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
      LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
      OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
      SOFTWARE.
      ```
  - Commercial and SaaS redistribution of these nine files is permitted under MIT provided both Pascal Group Inc.'s [`LICENSE`](LICENSE) and (for the five viewer/switch cues) Raphael Salaja's MIT copyright and permission notice above are retained.
- **Recorded and DAW-authored audio (all other files in `apps/editor/public/audios/**`, licence notice pending)**:
  - Every other audio or project file under `apps/editor/public/audios/` (and hosted `editor.pascal.app/audios/`), including the `/next` house door, garage, and shutter recordings (`door_close.mp3`, `door_open.mp3`, `garage_door.mp3`, `shutters_close.mp3`, `shutters_open.mp3`), the recorded material-preview tap cues (`material_tap_{click,drywall,knock,ping,ring,scuff,stone,thud}.mp3`, `#1352`), the editor UI/tool/terrain cues and Logic Pro sidecar (`grid_snap*.mp3`, `grid_snap.mamd`, `item_*.mp3`, `menu_*.mp3`, `paint_apply.mp3`, `resize_*.mp3`, `snapshot_capture.mp3`, `structure_*.mp3`, `success.mp3`, `terrain_*.mp3`), and any hosted community radio streams.
  - No standalone redistribution licence has been recorded yet for these files. Do not treat them as covered by the code's MIT licence.

### 4. 3D item models (`apps/editor/public/items/`)

- **`apps/editor/public/items/urinal/` (`model.glb`, `thumbnail.png`, `floor-plan.png`)**: Procedurally generated in Blender from [`scripts/generate-urinal.py`](scripts/generate-urinal.py) with no external meshes or textures, and explicitly placed under the repository's **MIT licence** in [`apps/editor/public/items/urinal/README.md`](apps/editor/public/items/urinal/README.md) (`#889`). Commercial and SaaS use is permitted under MIT.
- **All other `apps/editor/public/items/<slug>/` directories (licence notice pending)**: Synced from Pascal's system catalog storage (`items/system/<slug>/model.glb`, `bfcb0397`) and authoring pipelines (`glTF-Transform`, Blender glTF I/O, `obj2gltf`, `FBX2glTF`), with unreferenced authoring files (such as `piano/Fireplace_13.glb`) pruned when staging the portable CLI runtime via [`packages/cli/scripts/stage-runtime.ts`](packages/cli/scripts/stage-runtime.ts). None of the `.glb` headers embed `asset.copyright` metadata, and per-model upstream provenance and licensing have not yet been published. Until Pascal Group Inc. publishes an item-catalog licence notice, treat both the committed files under `apps/editor/public/items/` (other than `urinal/`) and the mirrored objects served from Pascal's Supabase storage bucket as **not covered by the repository MIT licence**.
- **Built-in parametric nodes vs. GLB items**: Structural and architectural geometry generated at runtime by `@pascal-app/core`, `@pascal-app/nodes`, and `@pascal-app/viewer` (walls, slabs, roofs, stairs, railings, doors, windows, kitchen cabinetry and built-in appliances in `packages/nodes/src/cabinet/`, and procedural item recipes) is pure TypeScript geometry code covered by [`LICENSE`](LICENSE) (MIT).

### 5. Materials & PBR textures (`apps/editor/public/material/`)

- **Files & remote catalog**: `apps/editor/public/material/` spans eight subdirectories (`concrete`, `fabric`, `flooring`, `leather`, `metal`, `roofing`, `siding`, `wood`) containing `.ktx2` Basis GPU-compressed maps, `.webp`, `.jpg`, and `.png` PBR texture channels (`basecolor`/`diffuse`, `normal`, `roughness`, `ao`/`ambientocclusion`, `metallic`, `specular`, `bump`, `displacement`), and `*_thumb.webp` picker swatches. Additional `/material/*` presets declared in `MATERIAL_CATALOG` ([`packages/core/src/material-library.ts`](packages/core/src/material-library.ts)) resolve remotely from `https://editor.pascal.app/material/` unless `assetsBaseUrl` is overridden.
- **Status**: Encoded from raw PBR sources kept outside git (cf. `042f8555`). Individual upstream source attributions and a redistribution licence grant for the compiled and hosted texture maps have not yet been recorded in the repository; do not treat `apps/editor/public/material/` or `editor.pascal.app/material/` as covered by the code's MIT licence until that notice lands.
- **Material preview cloth mesh (`apps/editor/public/material-preview/cloth-drape.glb`, licence notice pending)**: 1 m Blender cloth-over-sphere simulation (`Khronos glTF Blender I/O`, `#1352`) loaded from `/material-preview/cloth-drape.glb` by [`material-preview-dialog.tsx`](packages/editor/src/components/ui/controls/material-preview-dialog.tsx) when previewing `fabric` and `leather` materials. No `asset.copyright` metadata or standalone licence notice is attached yet; do not treat `cloth-drape.glb` as covered by the code's MIT licence until Pascal Group Inc. records an explicit asset licence grant.
- **MIT alternative in code**: Flat colour palettes (`colorPreset`), lighting/colour themes (`sceneTheme`), procedural runtime textures (such as `createSolarPanelTexture` in [`packages/viewer/src/lib/materials.ts`](packages/viewer/src/lib/materials.ts)), and map-less entries in `MATERIAL_CATALOG` (`preset-glass`, `preset-glass-frosted`, `preset-glass-tinted`, `metal-chrome`, `metal-brass`, `metal-black`, `metal-bronze`, `preset-metal`, and the flat `preset-*` paint swatches) are procedural material definitions in MIT-licensed code whose `preset.maps` is empty (so 3D scene rendering loads no PBR texture maps from `apps/editor/public/material/`; note that `@pascal-app/editor`'s material picker UI still resolves their `previewThumbnailUrl` swatch paths under `/material/flat/*_thumb.webp` via `assetsBaseUrl`).

### 6. UI icons, demo scene, brand marks & repository test fixtures

- **Pascal brand marks** (`apps/editor/public/pascal.svg`, `pascal-logo-full.svg`, `pascal-logo-shape.svg`, `assets/pascal-mark*.{svg,png}`, `skills/.claude-plugin/icon.png`, and `skills/.cursor-plugin/pascal-mark-plate.svg`): Copyright Pascal Group Inc. All trademark and brand rights are reserved; the MIT code licence grants no right to use the Pascal name or logos to imply endorsement or affiliation.
- **Scaffold & third-party marks** (`apps/editor/public/next.svg`, `vercel.svg`, `turborepo-dark.svg`, `turborepo-light.svg`, `file-text.svg`, `globe.svg`, `window.svg`): Inherited from the initial `create-turbo` / Next.js template (`d5f4648c`). Next.js, Vercel, and Turborepo marks remain subject to Vercel Inc.'s trademark guidelines.
- **UI icons (`apps/editor/public/icons/**` `.webp`/`.svg` files, `apps/editor/public/cursor.svg`, `public/icons/spawn-point.svg`, and `editor.pascal.app/icons/*`)**: Pascal-authored and AI-generated tool, node, fitting, and preset thumbnails (documented in [`apps/editor/public/icons/fittings/README.md`](apps/editor/public/icons/fittings/README.md) and [`wiki/design/kitchen-thumbnails.md`](wiki/design/kitchen-thumbnails.md)). No standalone licence grant has been recorded yet.
- **Demo scene (`apps/editor/public/demos/demo_1.json`)**: Example scene document referencing `/items/<slug>/model.glb` paths; no standalone content licence has been recorded yet, and referenced item models follow Section 4 above.
- **Documentation images & unit-test fixtures outside `apps/editor/public/`**: Architecture/wiki reference images (`docs/images/*`, `wiki/images/*`) accompany repository documentation, and minimal synthetic automated-test inputs (`fixtures/viewer-live/public/cube.gltf`, `packages/geometry-script/src/__fixtures__/blender/cabinet.glb`, and `packages/ifc-converter/tests/fixtures/*.ifc`) are repository test fixtures covered by [`LICENSE`](LICENSE) (distinct from the real-world sample BIM models restricted under [`apps/ifc-converter/public/test-ifc-files/README.md`](apps/ifc-converter/public/test-ifc-files/README.md)).

---

## Using Pascal packages in commercial or SaaS products

Published npm packages (`@pascal-app/core`, `@pascal-app/nodes`, `@pascal-app/viewer`, `@pascal-app/editor`, `@pascal-app/mcp`, `@pascal-app/ifc-converter`, `@pascal-app/geometry-script`) are MIT-licensed code packages and do **not** include `apps/editor/public/` inside their npm tarballs (only `@pascal-app/editor` embeds the OFL-1.1 PDF fonts listed in Section 2, while `@pascal-app/cli` downloads the full standalone web runtime archive when running `pascal editor`).

However, when unconfigured, `@pascal-app/viewer` resolves relative asset, icon, and sound URLs against `https://editor.pascal.app` ([`packages/viewer/src/lib/viewer-config.ts`](packages/viewer/src/lib/viewer-config.ts)), and `@pascal-app/editor`'s default item picker ([`packages/editor/src/components/ui/item-catalog/catalog-items.tsx`](packages/editor/src/components/ui/item-catalog/catalog-items.tsx)) references Pascal's public Supabase storage bucket.

### 1. Viewer runtime configuration (`configureViewer`)

Configure `@pascal-app/viewer` at bootstrap to redirect relative asset, sound, viewer-control icon, and decoder URLs to your own origins:

```ts
import { configureViewer } from '@pascal-app/viewer'

configureViewer({
  assetsBaseUrl: 'https://assets.example.com',
  // Used only by texture-reference.ts to recognise your storage origin when
  // stamping/validating PascalTextureRef metadata; does not rewrite or block URLs.
  storageUrl: 'https://storage.example.com',
  sfxBaseUrl: 'https://assets.example.com/audios/sfx',
  // Redirects @pascal-app/viewer/ui control icons only (viewer-controls-bar.tsx).
  iconsBaseUrl: 'https://assets.example.com/icons',
  // Optional self-hosted Draco (Apache-2.0) and Basis Universal (Apache-2.0) decoders:
  decoders: {
    dracoPath: '/decoders/draco/',
    basisPath: '/decoders/basis/',
  },
})
```

- **`NEXT_PUBLIC_*` fallback limit**: Setting `NEXT_PUBLIC_ASSETS_CDN_URL` and `NEXT_PUBLIC_SUPABASE_URL` in a Next.js host only configures the fallback `assetsBaseUrl` and `storageUrl` in [`getViewerConfig()`](packages/viewer/src/lib/viewer-config.ts). It does **not** redirect `sfxBaseUrl` (`https://editor.pascal.app/audios/sfx`), `iconsBaseUrl` (`https://editor.pascal.app/icons`), or the hardcoded storage URLs in `@pascal-app/editor`'s built-in `CATALOG_ITEMS`. Always pass explicit `sfxBaseUrl` and `iconsBaseUrl` values to `configureViewer(...)` (as [`apps/editor/lib/bootstrap.ts`](apps/editor/lib/bootstrap.ts) does) or avoid initializing `@pascal-app/viewer/sfx` and `@pascal-app/viewer/ui` against Pascal's default CDN.
- **What `storageUrl` does (and does not do)**: In [`packages/viewer/src/lib/texture-reference.ts`](packages/viewer/src/lib/texture-reference.ts), `storageUrl` is only used to recognise storage origins when stamping and validating `PascalTextureRef` texture metadata (`library-material`, `item-glb`, `project-asset`). It does **not** rewrite or block remote asset URLs.

### 2. Existing absolute URLs in saved or imported scenes

> [!IMPORTANT]
> Setting the four origins in `configureViewer(...)` and replacing the default item catalog does **not** guarantee that only host-licensed assets will load.

[`resolveAssetUrl`](packages/viewer/src/lib/asset-url.ts) and [`resolveCdnUrl`](packages/viewer/src/lib/asset-url.ts) pass any absolute `http://` or `https://` URL through unchanged, and [`packages/nodes/src/item/renderer.tsx`](packages/nodes/src/item/renderer.tsx) loads each saved `node.asset.src` through `resolveCdnUrl`. As a result, any saved or imported scene originally authored with the default catalog (or containing third-party URLs) will still fetch those absolute model or texture URLs directly. (`PASCAL_ALLOWED_ASSET_ORIGINS` in [`SETUP.md`](SETUP.md) narrows `https:` scene-asset validation in server processes where it is set, whereas browser-side parsing never inherits server environment variables.) Before loading or rendering untrusted or migrated scenes in a commercial product, **audit, rewrite/replace, or reject** any existing absolute `http(s)` references that point outside your approved origins.

### 3. Editor host-served assets (`@pascal-app/editor`)

`configureViewer({ iconsBaseUrl })` only redirects `@pascal-app/viewer/ui`'s control bar ([`packages/viewer/src/ui/components/viewer-controls-bar.tsx`](packages/viewer/src/ui/components/viewer-controls-bar.tsx)). By contrast, `@pascal-app/editor` panels, toolbars, and dialogs (for example [`structure-tools.tsx`](packages/editor/src/components/ui/action-menu/structure-tools.tsx), [`furnish-tools.tsx`](packages/editor/src/components/ui/action-menu/furnish-tools.tsx), [`camera-actions.tsx`](packages/editor/src/components/ui/action-menu/camera-actions.tsx), [`floorplan-panel.tsx`](packages/editor/src/components/editor/floorplan-panel.tsx), and [`material-preview-dialog.tsx`](packages/editor/src/components/ui/controls/material-preview-dialog.tsx)) load root-relative assets such as `/icons/floor.webp`, `/icons/wall.webp`, `/cursor.svg`, `/hdri/*_1k.hdr` (CC0 1.0), and `/material-preview/cloth-drape.glb` directly from the host application's public root. When self-hosting `@pascal-app/editor`, keep viewer runtime configuration separate from these host-served editor assets: supply your own licensed replacements at `/icons/*`, `/cursor.svg`, and `/material-preview/cloth-drape.glb` (and replace the default `CATALOG_ITEMS` item picker), or replace those editor UI surfaces.
