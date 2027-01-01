# Three.js Layers

*Three.js layer conventions — which layer each object type lives on and why.*

Applies to: `packages/viewer/**`, `apps/editor/**`.

Three.js `Layers` control which objects each camera and render pass sees. We use them to separate scene geometry, editor helpers, and zone overlays into distinct rendering buckets without duplicating scene structure.

## Layer Map

| Constant | Value | Package | Purpose |
|---|---|---|---|
| `SCENE_LAYER` | `0` | `@pascal-app/viewer` | Default Three.js layer — all regular scene geometry |
| `OVERLAY_LAYER` | `1` | `@pascal-app/viewer` | Editor overlays: gizmos, move handles, tool previews, cursor meshes, snap guides. Composited on top in its own pass. |
| `ZONE_LAYER` | `2` | `@pascal-app/viewer` | Zone floor fills and wall borders — composited in a separate post-processing pass |
| `GRID_LAYER` | `3` | `@pascal-app/viewer` | The editor ground grid — rendered *in* the scene pass for correct depth occlusion |
| `SHADOW_ONLY_LAYER` | `4` | `@pascal-app/viewer` | Shadow-caster-only geometry: hidden roofs/levels in cutaway/solo views. No color pass or camera enables it — only the sun's shadow camera (`lights.tsx`), so the geometry keeps shadowing interiors. Applied per-object via `lib/shadow-only.ts` (`applyShadowOnly`/`clearShadowOnly`). |
| `BATCHED_LAYER` | `5` | `@pascal-app/viewer` | Source geometry already represented by a collective batch. No render camera enables it; surface raycasters opt in through `setSurfaceRaycastLayers`. |
| `POOLED_LIGHT_LAYER` | `6` | `@pascal-app/viewer` | Mounted `PointLight` / `SpotLight` objects whose light the item light pool draws. No camera or pass enables it, so Three's `LightsNode` skips them. |
| `LAMP_GLOW_LAYER` | `7` | `@pascal-app/viewer` | The lamp halo sprite, *in addition to* `SCENE_LAYER`. Only `LampGlowPass` enables it. |

`apps/editor` exposes `EDITOR_LAYER` for editor-helper meshes; it **re-exports** `OVERLAY_LAYER` (`EDITOR_LAYER === OVERLAY_LAYER`) so the editor stays decoupled from the viewer's pass numbering while landing on the same layer.

```ts
// In viewer code
import { SCENE_LAYER, OVERLAY_LAYER, ZONE_LAYER, GRID_LAYER } from '@pascal-app/viewer'

// In editor code (alias of OVERLAY_LAYER)
import { EDITOR_LAYER } from '@/lib/constants'
```

## Why Separate Zones onto Layer 2

Zones use semi-transparent, `depthTest: false` materials that must be composited *on top of* the scene without being fed into SSGI or TRAA. The post-processing pipeline in `post-processing.tsx` renders a dedicated `zonePass` with a `Layers` mask that enables only `ZONE_LAYER` (and disables `SCENE_LAYER`), then blends its output into the final composite manually:

```ts
const zoneLayers = useMemo(() => {
  const l = new Layers()
  l.enable(ZONE_LAYER)
  l.disable(SCENE_LAYER)
  return l
}, [])

zonePass.setLayers(zoneLayers)
```

This keeps zones out of the SSGI depth/normal buffers (which would produce incorrect AO on transparent surfaces) while still letting them appear correctly over the scene.

## Why Separate Overlays onto Layer 1 (`OVERLAY_LAYER`)

Gizmos, move handles, and tool previews must read as crisp UI — never inked by the screen-space edge pass or darkened by SSGI/AO. The scene pass renders only `SCENE_LAYER` (+ `GRID_LAYER`, below), so overlays stay out of its depth/normal MRT. A dedicated `overlayPass` then renders just `OVERLAY_LAYER` and is composited on top after the ink + selection outlines:

```ts
const overlayPass = pass(scene, camera)
overlayPass.setLayers(overlayLayers) // only OVERLAY_LAYER
// …composited last, depth-gated against the scene depth so overlays that
// write depth are still occluded by geometry in front of them.
```

The editor camera enables `OVERLAY_LAYER`; the thumbnail generator disables it so exports are clean.

A scan's point cloud is the one overlay that is part of the picture: it draws on `OVERLAY_LAYER` so the scene's exposure, grade and bloom leave its colours alone, and a capture of the person's own view (a thumbnail, a snapshot) lifts it to `SCENE_LAYER` for the frame (`temporarilyShowScanPoints`). A view the caller poses itself (a sheet's, an agent's) leaves the scans out.

## Why the Grid is on its own Layer 3 (`GRID_LAYER`)

The ground grid is a flat, depth-non-writing plane that must be **occluded by walls/objects** — which only works if it shares the scene's depth buffer. So unlike other overlays it is rendered *inside* the scene pass (`scenePass` enables `SCENE_LAYER` + `GRID_LAYER`), not the overlay pass. Being flat, it never triggers the screen-space ink. The thumbnail camera disables `GRID_LAYER` too, so it stays out of exports.

## Why Batched Sources Move to Layer 5 (`BATCHED_LAYER`)

A collective renderer can draw many semantic nodes through one merged mesh while their original
objects remain mounted for selection, hosted children, and surface queries. Moving those source
objects from `SCENE_LAYER` to `BATCHED_LAYER` prevents duplicate color and shadow submissions
without removing them from the scene graph.

Normal render cameras do not enable `BATCHED_LAYER`. Raycasters that need the original modeled
surface — measurement and similar geometry queries — call `setSurfaceRaycastLayers`, which enables
both `SCENE_LAYER` and `BATCHED_LAYER`. Generic pointer picking continues to ignore the hidden source
geometry and interacts through the node's retained proxies and children.

## Why Harvested Lights Move to Layer 6 (`POOLED_LIGHT_LAYER`)

Every light a camera sees is unrolled into every material's fragment loop. The scene light harvester
(`systems/item-light/scene-light-harvester.tsx`) therefore moves the `PointLight` and `SpotLight`
objects that nodes and plugins mount from `SCENE_LAYER` to `POOLED_LIGHT_LAYER`, and registers each
as a source of the fixed-size item light pool, which draws its light instead.

- **Inclusion:** no camera, pass or shadow camera enables this layer, and none may: a camera that did
  would light the scene twice. The masks of layers a pass may draw (`COLOR_LAYERS`) leave it out.
- **Exemption:** the viewer's own lights carry `userData.__pascalNativeLight` and stay where they are.
- **Restoration:** the harvester saves each light's mask when it takes the light and writes it back
  when the light unmounts or the harvester detaches. In between, `enforceHarvestedLightLayers` puts a
  light back on the layer when a React re-render has reapplied its `layers` prop.

## Why Lamp Halos Are Also on Layer 7 (`LAMP_GLOW_LAYER`)

A halo is an additive sprite. A pass that only blends colour can draw it in place, but the scene
pass can have attachments that every draw overwrites whatever its alpha (`overwritesAttachments`:
reflection, surface, velocity), and a halo would punch its disc into them. So the sprite is on both
layers at once:

- **On `SCENE_LAYER`** it is submitted to every ordinary pass (mirrors, captures, direct draws), which
  blends it under the hardware depth test. In a pass whose attachments it would overwrite, its
  vertex shader (`lampGlowClip`) puts the quad behind the far plane.
- **On `LAMP_GLOW_LAYER`** it is drawn by `LampGlowPass` alone. The post-processing pipeline creates that
  pass only when the scene pass overwrites attachments, enables no other layer on it, tests the halos
  against the scene pass's depth and adds the result to the resolved colour.

Nothing is moved between the two, so there is nothing to restore: enable the layer once where the
sprite is made (`layers.enable`, never `layers.set`), and never enable it on a camera or on another pass,
which would add the halo twice.

## Rules

- **Never hardcode layer numbers.** Always use the named constants.
- **All layer constants belong in `@pascal-app/viewer`** — they are renderer concerns. `apps/editor`'s `EDITOR_LAYER` is an alias re-export of `OVERLAY_LAYER`.
- **Zone meshes must set `layers={ZONE_LAYER}`** so they are picked up by `zonePass` and excluded from `scenePass` depth buffers.
- **Overlay/helper meshes must set `layers={EDITOR_LAYER}`** (= `OVERLAY_LAYER`) so they render on top, stay out of the ink/SSGI buffers, and are invisible to the thumbnail camera.
- **The grid uses `GRID_LAYER`**, not the overlay layer, because it needs scene-depth occlusion.
- **The ground veil stays on `SCENE_LAYER`** (the site's ground drawn faint where the ground window opens over a hillside, and in a capture of a level below grade, which sets the solid ground aside for the frame): it is part of the picture, and the thumbnail camera, which renders the agent's views, disables `GRID_LAYER`. Like the dust it writes no depth and alpha 0 to the normal and diffuse attachments; its raycast is a no-op. Over a level below grade seen as a whole the live ground is not a veil but solid ground with a hole in its mask (`nodes/src/site/ground-hole.tsx`; see [materials and themes](materials-and-themes.md#underground-ambiance)). The solid ground a capture sets aside is held off the scene for the `ground-aside` reason of the shared scene-visibility owner, which a capture can lift or apply for one render.
- **Collective renderers move source geometry to `BATCHED_LAYER`** and must restore it through the shared scene-visibility owner when the batch releases it.
- **No camera or pass enables `POOLED_LIGHT_LAYER`**, and only the scene light harvester moves lights onto it and back.
- **Only `LampGlowPass` enables `LAMP_GLOW_LAYER`**, and an object on it stays on `SCENE_LAYER` too.
- **Surface raycasters use `setSurfaceRaycastLayers`** rather than hardcoding a layer mask, so modeled surfaces remain queryable whether their source mesh or a collective batch currently draws them.
- **Do not add new layers without updating this page** and the post-processing pipeline accordingly.
