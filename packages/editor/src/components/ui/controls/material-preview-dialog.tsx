'use client'

import {
  getMaterialSwatch,
  type MaterialCatalogItem,
  type MaterialCategory,
  type MessageDescriptor,
  usePascalI18n,
} from '@pascal-app/core'
import {
  applyMaterialPresetToMaterials,
  ensureKtx2Support,
  initializeGpuRenderer,
  isSharedCachedTexture,
  materialMapsSettled,
  maybeApplyGlassFresnel,
} from '@pascal-app/viewer'
import { Button } from '@pascal-app/viewer/ui'
import { OrbitControls } from '@react-three/drei'
import { Canvas, useFrame, useThree } from '@react-three/fiber'
import {
  Box,
  ChevronDown,
  ChevronUp,
  Circle,
  Cylinder,
  Lamp,
  RotateCcw,
  Shirt,
  Sun,
  Sunset,
  X,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { HDRLoader } from 'three/addons/loaders/HDRLoader.js'
import * as THREE from 'three/webgpu'
import { MaterialSwatchFill } from './material-swatch-fill'
import { playMaterialTap } from '../../../lib/material-tap-sound'
import { triggerSFX } from '../../../lib/sfx-bus'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../primitives/dialog'
import { SegmentedControl } from './segmented-control'
import { SliderControl } from './slider-control'

export type PrimitiveShape = 'sphere' | 'cube' | 'cylinder'
export type PreviewShape = PrimitiveShape | 'cloth'
export type PreviewLighting = 'interior' | 'morning' | 'sunset'

/** Poly Haven HDRIs (CC0), 1k: enough for lighting and a softened backdrop. */
const HDRI_PATHS: Record<PreviewLighting, string> = {
  interior: '/hdri/photo_studio_loft_hall_1k.hdr',
  morning: '/hdri/meadow_2_1k.hdr',
  sunset: '/hdri/venice_sunset_1k.hdr',
}

const LIGHTING_OPTIONS: { value: PreviewLighting; label: MessageDescriptor; icon: typeof Sun }[] = [
  { value: 'interior', label: /* i18n */ { id: 'editor.materialPreview.lighting.interior', message: 'Interior' }, icon: Lamp },
  { value: 'morning', label: /* i18n */ { id: 'editor.materialPreview.lighting.morning', message: 'Morning' }, icon: Sun },
  { value: 'sunset', label: /* i18n */ { id: 'editor.materialPreview.lighting.sunset', message: 'Sunset' }, icon: Sunset },
]

const MIN_PREVIEW_SCALE = 0.25
const MAX_PREVIEW_SCALE = 4

const SHAPE_OPTIONS: Record<PreviewShape, { label: MessageDescriptor; icon: typeof Circle }> = {
  cloth: { label: /* i18n */ { id: 'editor.materialPreview.shape.cloth', message: 'Cloth' }, icon: Shirt },
  sphere: { label: /* i18n */ { id: 'editor.materialPreview.shape.sphere', message: 'Sphere' }, icon: Circle },
  cube: { label: /* i18n */ { id: 'editor.materialPreview.shape.cube', message: 'Cube' }, icon: Box },
  cylinder: { label: /* i18n */ { id: 'editor.materialPreview.shape.cylinder', message: 'Cylinder' }, icon: Cylinder },
}

const PRIMITIVE_SHAPES: PreviewShape[] = ['sphere', 'cube', 'cylinder']

/**
 * Extra preview shapes a material type opts into, listed before the
 * primitives and opened first. By category, so every material of a type —
 * including ones added later — gets them.
 */
const CATEGORY_SHAPES: Partial<Record<MaterialCategory, PreviewShape[]>> = {
  fabric: ['cloth'],
  leather: ['cloth'],
}

/** The shapes a material of this category can be previewed on, its default first. */
export function previewShapesFor(category: MaterialCategory | undefined): PreviewShape[] {
  return [...((category && CATEGORY_SHAPES[category]) ?? []), ...PRIMITIVE_SHAPES]
}

/**
 * A square of cloth dropped on a sphere, simulated once in Blender: 1 m
 * across, Y up, UVs in metres like the primitives.
 */
const CLOTH_DRAPE_PATH = '/material-preview/cloth-drape.glb'

let clothDrapePromise: Promise<THREE.BufferGeometry> | null = null

function loadClothDrape(): Promise<THREE.BufferGeometry> {
  if (!clothDrapePromise) {
    clothDrapePromise = new GLTFLoader().loadAsync(CLOTH_DRAPE_PATH).then((gltf) => {
      let geometry: THREE.BufferGeometry | null = null
      gltf.scene.traverse((object) => {
        if (!geometry && (object as THREE.Mesh).isMesh) geometry = (object as THREE.Mesh).geometry
      })
      if (!geometry) throw new Error('The cloth drape has no mesh')
      return geometry
    })
    clothDrapePromise.catch(() => {
      clothDrapePromise = null
    })
  }
  return clothDrapePromise
}

/**
 * A 1 m primitive with UVs in metres, as the app's walls and slabs are mapped,
 * so a material at ×1 tiles here exactly as it does on a surface.
 */
export function createPreviewGeometry(shape: PrimitiveShape): THREE.BufferGeometry {
  if (shape === 'cube') {
    // Each face spans 0..1 in UV over its 1 m side already.
    return new THREE.BoxGeometry(1, 1, 1)
  }
  if (shape === 'cylinder') {
    const geometry = new THREE.CylinderGeometry(0.5, 0.5, 1, 128, 1)
    // Group 0 is the side wall: U wraps the π m circumference. The caps keep
    // their 0..1 UVs across the 1 m diameter.
    const side = geometry.groups[0]
    const index = geometry.getIndex()
    const uv = geometry.getAttribute('uv') as THREE.BufferAttribute
    if (side && index) {
      const sideVertices = new Set<number>()
      for (let i = side.start; i < side.start + side.count; i++) sideVertices.add(index.getX(i))
      for (const vertex of sideVertices) uv.setX(vertex, uv.getX(vertex) * Math.PI)
    }
    return geometry
  }
  const geometry = new THREE.SphereGeometry(0.5, 128, 64)
  // U wraps the equator (π m), V runs pole to pole (π/2 m).
  const uv = geometry.getAttribute('uv') as THREE.BufferAttribute
  for (let i = 0; i < uv.count; i++) {
    uv.setXY(i, uv.getX(i) * Math.PI, uv.getY(i) * (Math.PI / 2))
  }
  return geometry
}

/**
 * Mirrors `uv` into `uv2`, the channel AO and light maps read, as the app's
 * own surfaces do: without it an AO map samples nothing on the preview.
 */
export function syncPreviewAoUv(geometry: THREE.BufferGeometry): void {
  const uv = geometry.getAttribute('uv') as THREE.BufferAttribute | undefined
  if (!uv) return
  const uv2 = geometry.getAttribute('uv2') as THREE.BufferAttribute | undefined
  if (!uv2 || uv2.count !== uv.count) {
    geometry.setAttribute('uv2', uv.clone())
    return
  }
  ;(uv2.array as Float32Array).set(uv.array as Float32Array)
  uv2.needsUpdate = true
}

/** Scales a geometry's metre UVs so the material appears `scale` times larger. */
export function applyPreviewScale(geometry: THREE.BufferGeometry, base: Float32Array, scale: number) {
  const uv = geometry.getAttribute('uv') as THREE.BufferAttribute
  const array = uv.array as Float32Array
  for (let i = 0; i < base.length; i++) array[i] = base[i]! / scale
  uv.needsUpdate = true
  // AO follows the albedo's tiling, as `uv2` does on a painted surface.
  syncPreviewAoUv(geometry)
}

const hdriPromises = new Map<PreviewLighting, Promise<THREE.DataTexture>>()

function loadHdri(lighting: PreviewLighting): Promise<THREE.DataTexture> {
  let promise = hdriPromises.get(lighting)
  if (!promise) {
    // Served from the app's own public folder (both apps ship them), not the
    // asset CDN, which refuses cross-origin reads from other hosts.
    promise = new HDRLoader().loadAsync(HDRI_PATHS[lighting]).then((texture) => {
      texture.mapping = THREE.EquirectangularReflectionMapping
      return texture
    })
    promise.catch(() => hdriPromises.delete(lighting))
    hdriPromises.set(lighting, promise)
  }
  return promise
}

function PreviewEnvironment({
  lighting,
  onReady,
}: {
  lighting: PreviewLighting
  onReady: () => void
}) {
  const scene = useThree((state) => state.scene)
  useEffect(() => {
    let active = true
    // The previous lighting stays up until the next one has loaded, so a
    // switch is a swap rather than a flash of black.
    loadHdri(lighting)
      .then((texture) => {
        if (!active) return
        scene.environment = texture
        scene.background = texture
        scene.backgroundBlurriness = 0.04
        onReady()
      })
      .catch((error) => {
        console.warn('[material-preview] Failed to load the HDRI', error)
        if (active) onReady()
      })
    return () => {
      active = false
    }
  }, [scene, lighting, onReady])
  useEffect(
    () => () => {
      scene.environment = null
      scene.background = null
    },
    [scene],
  )
  return null
}

/**
 * The geometry for a shape: built at once for a primitive, loaded for the
 * cloth. The previous shape stays on screen until the next one is ready, and
 * each is this mesh's own copy, since the scale slider rewrites its UVs.
 */
function usePreviewGeometry(
  shape: PreviewShape,
  onUnavailable: (shape: PreviewShape) => void,
): THREE.BufferGeometry | null {
  const [geometry, setGeometry] = useState<THREE.BufferGeometry | null>(null)

  useEffect(() => {
    let active = true
    const show = (next: THREE.BufferGeometry) => {
      if (!active) {
        next.dispose()
        return
      }
      // Before the first draw, so the material compiles with its AO channel.
      syncPreviewAoUv(next)
      setGeometry(next)
    }
    if (shape === 'cloth') {
      loadClothDrape()
        .then((drape) => show(drape.clone()))
        .catch((error) => {
          console.warn('[material-preview] Failed to load the cloth drape', error)
          // Nothing to wait for: the dialog falls back to another shape.
          if (active) onUnavailable(shape)
        })
    } else {
      show(createPreviewGeometry(shape))
    }
    return () => {
      active = false
    }
  }, [shape])

  // A shape is freed only once the next one is on the mesh (this cleanup runs
  // after that commit), or when the preview closes: never while still drawn.
  useEffect(() => () => geometry?.dispose(), [geometry])

  return geometry
}

/** Preset map keys and the material slots they fill (the albedo goes in `map`). */
const PRESET_MAP_SLOTS = {
  albedoMap: 'map',
  normalMap: 'normalMap',
  roughnessMap: 'roughnessMap',
  metalnessMap: 'metalnessMap',
  displacementMap: 'displacementMap',
  aoMap: 'aoMap',
  bumpMap: 'bumpMap',
  alphaMap: 'alphaMap',
  lightMap: 'lightMap',
  emissiveMap: 'emissiveMap',
} as const

/** Disposes a preview material and the map clones it holds (never the cached sources). */
export function disposePreviewMaterial(material: THREE.Material): void {
  const slots = material as unknown as Record<string, THREE.Texture | null | undefined>
  for (const slot of Object.values(PRESET_MAP_SLOTS)) {
    const texture = slots[slot]
    if (texture?.isTexture && !isSharedCachedTexture(texture)) texture.dispose()
    slots[slot] = null
  }
  material.dispose()
}

function PreviewMesh({
  item,
  shape,
  scale,
  onLoadingChange,
  onShapeUnavailable,
}: {
  item: MaterialCatalogItem
  shape: PreviewShape
  scale: number
  onLoadingChange: (loading: boolean) => void
  onShapeUnavailable: (shape: PreviewShape) => void
}) {
  const group = useRef<THREE.Group>(null)
  const geometry = usePreviewGeometry(shape, onShapeUnavailable)
  const baseUv = useMemo(() => {
    const uv = geometry?.getAttribute('uv') as THREE.BufferAttribute | undefined
    return uv ? Float32Array.from(uv.array as Float32Array) : null
  }, [geometry])
  // Hidden until its shape and every map are in, then it grows in from 85 %
  // instead of popping in half-textured.
  const [loaded, setLoaded] = useState(false)
  // Made by the effect that frees it, so each mount has its own: a memo would
  // hand a remount (StrictMode's included) the material its cleanup freed.
  // The maps on it are this preview's own clones of the shared textures:
  // free them with it, leaving the shared cache alone.
  const [material, setMaterial] = useState<THREE.MeshStandardNodeMaterial | null>(null)
  useEffect(() => {
    const created = new THREE.MeshStandardNodeMaterial()
    applyMaterialPresetToMaterials(created, item.preset)
    // Glass shows as it does on a painted surface: fresnel edges, not a flat tint.
    maybeApplyGlassFresnel(created)
    setLoaded(false)
    setMaterial(created)
    return () => disposePreviewMaterial(created)
  }, [item])
  // The drape is a single sheet: show the material on its underside too.
  useEffect(() => {
    if (!material) return
    const side = shape === 'cloth' ? THREE.DoubleSide : THREE.FrontSide
    if (material.side === side) return
    material.side = side
    material.needsUpdate = true
  }, [material, shape])
  useEffect(() => {
    if (geometry && baseUv) applyPreviewScale(geometry, baseUv, scale)
  }, [geometry, baseUv, scale])

  useEffect(() => {
    onLoadingChange(!(loaded && geometry))
  }, [loaded, geometry, onLoadingChange])
  useEffect(() => {
    group.current?.scale.setScalar(0.85)
  }, [geometry, loaded])
  useFrame((_, delta) => {
    // This material's own maps only: each landed, or failed and never will.
    // Other textures still loading in the scene do not hold the preview back.
    if (!loaded && material && materialMapsSettled(material)) setLoaded(true)
    const current = group.current
    if (!current) return
    const next = THREE.MathUtils.damp(current.scale.x, 1, 10, delta)
    current.scale.setScalar(next)
  })

  return (
    <group ref={group} visible={loaded}>
      {geometry && material ? (
        <mesh
          geometry={geometry}
          material={material}
          onClick={(event) => {
            // A drag that spun the view is not a tap.
            if (event.delta > 4) return
            event.stopPropagation()
            playMaterialTap(item.category)
          }}
        />
      ) : null}
    </group>
  )
}

const RENDERER_CACHE = new WeakMap<HTMLCanvasElement, Promise<THREE.WebGPURenderer>>()

// One probe canvas for every opening: checking WebGL support takes a webgl2
// context from it, and a fresh canvas each time would keep taking new ones.
let probeCanvas: HTMLCanvasElement | null = null
const previewProbeCanvas = () => {
  if (!probeCanvas && typeof document !== 'undefined') probeCanvas = document.createElement('canvas')
  return probeCanvas
}

/**
 * The preview's renderer runs on a GPU device it was handed, which three
 * leaves to its owner (us) to destroy, and R3F's own teardown does not dispose
 * a WebGPU renderer. The preview mounts a canvas on every opening, so on its
 * way out it frees the renderer and then the device, or each opening would
 * hold one more device for the life of the page.
 */
function ReleasePreviewRenderer() {
  const gl = useThree((state) => state.gl)
  useEffect(
    () => () => {
      const device = (gl as unknown as { backend?: { device?: { destroy?: () => void } } })
        .backend?.device
      Promise.resolve()
        .then(() => (gl as unknown as { dispose: () => unknown }).dispose())
        .catch(() => undefined)
        .finally(() => {
          try {
            device?.destroy?.()
          } catch {}
        })
    },
    [gl],
  )
  return null
}

/**
 * R3F's renderer factory for the preview: WebGPU, falling back to WebGL as the
 * viewer does. When neither starts, the cache entry goes (a reopened preview
 * tries again) and `onFailed` swaps the canvas for a static swatch.
 */
function previewRendererFactory(onFailed: () => void) {
  return (props: { canvas?: HTMLCanvasElement }) => {
    const canvas = props.canvas
    const cached = canvas ? RENDERER_CACHE.get(canvas) : undefined
    if (cached) return cached
    const promise = (async () => {
      const result = await initializeGpuRenderer({
        probeCanvas: previewProbeCanvas(),
        createRenderer: (backendParameters) => {
          const renderer = new THREE.WebGPURenderer({
            ...(props as object),
            ...(backendParameters as THREE.WebGPURendererParameters),
            antialias: true,
            alpha: false,
          })
          renderer.toneMapping = THREE.ACESFilmicToneMapping
          renderer.toneMappingExposure = 1
          return renderer
        },
      })
      if (result.status === 'ready') {
        ensureKtx2Support(result.renderer)
        return result.renderer
      }
      if (canvas) RENDERER_CACHE.delete(canvas)
      console.warn('[material-preview] The renderer failed to start', result.error)
      onFailed()
      // Never settles, as in the viewer: R3F awaits this without a catch, and
      // the failure state unmounts the Canvas, which releases it.
      return new Promise<never>(() => undefined)
    })()
    if (canvas) RENDERER_CACHE.set(canvas, promise)
    return promise
  }
}

type MaterialPreviewDialogProps = {
  item: MaterialCatalogItem | null
  /** The materials around it; those of its category fill the strip on the right. */
  items?: MaterialCatalogItem[]
  onClose: () => void
  /** Switches the preview to another material without leaving it. */
  onItemChange?: (item: MaterialCatalogItem) => void
  onUse: (item: MaterialCatalogItem) => void
}

/**
 * A scrolling column of the category's other materials over the preview's
 * right edge, about four in view. Picking one swaps the preview in place.
 */
function MaterialStrip({
  current,
  items,
  onSelect,
}: {
  current: MaterialCatalogItem
  items: MaterialCatalogItem[]
  onSelect: (item: MaterialCatalogItem) => void
}) {
  const i18n = usePascalI18n()
  const list = useRef<HTMLDivElement>(null)
  const selected = useRef<HTMLButtonElement>(null)
  const [canScroll, setCanScroll] = useState({ up: false, down: false })

  // Keep the open material in view, also when the dialog opens deep in the list.
  // Scrolls the strip only: `scrollIntoView` would scroll every ancestor too,
  // moving the dialog or the page behind it.
  const revealSelected = useCallback((behavior: ScrollBehavior) => {
    const element = list.current
    const item = selected.current
    if (!(element && item)) return
    // Layout offsets, not client rects: the dialog opens with a zoom transform
    // that would scale a measured distance. The strip is the items' offset parent.
    const top = item.offsetTop
    const bottom = top + item.offsetHeight
    const target =
      top < element.scrollTop
        ? top
        : bottom > element.scrollTop + element.clientHeight
          ? bottom - element.clientHeight
          : null
    if (target !== null) element.scrollTo({ top: target, behavior })
  }, [])
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-run when the material changes
  useEffect(() => {
    revealSelected('smooth')
  }, [current.id, revealSelected])

  // No scrollbar: an arrow shows at each end that has more materials past it.
  const updateArrows = useCallback(() => {
    const element = list.current
    if (!element) return
    const up = element.scrollTop > 1
    const down = element.scrollTop + element.clientHeight < element.scrollHeight - 1
    setCanScroll((previous) =>
      previous.up === up && previous.down === down ? previous : { up, down },
    )
  }, [])
  // The strip settles its size while the dialog opens: each new size brings
  // the open material back into view, and the arrows follow.
  useEffect(() => {
    const element = list.current
    if (!element) return
    updateArrows()
    const observer = new ResizeObserver(() => {
      revealSelected('instant')
      updateArrows()
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [updateArrows, revealSelected, items])

  const scrollBy = (direction: 1 | -1) => {
    const element = list.current
    if (!element) return
    triggerSFX('sfx:menu-click')
    // Most of a page, so one material stays in view as a reference.
    element.scrollBy({ top: direction * element.clientHeight * 0.75, behavior: 'smooth' })
  }

  const arrowClass =
    'absolute inset-x-0 z-10 flex h-7 items-center justify-center text-white/85 transition-opacity duration-200 hover:text-white'

  return (
    <div className="absolute top-14 right-3 bottom-14 w-[5.5rem] overflow-hidden rounded-2xl bg-black/35 backdrop-blur">
      <button
        aria-hidden={!canScroll.up}
        aria-label={i18n._({ id: 'editor.materialPreview.scrollUp', message: 'Scroll up' })}
        className={`${arrowClass} top-0 rounded-t-2xl bg-gradient-to-b from-black/60 to-transparent ${
          canScroll.up ? 'opacity-100' : 'pointer-events-none opacity-0'
        }`}
        onClick={() => scrollBy(-1)}
        tabIndex={canScroll.up ? 0 : -1}
        type="button"
      >
        <ChevronUp className="size-4" />
      </button>
      <div
        aria-label={i18n._({ id: 'editor.materialPreview.otherMaterials', message: 'Other materials' })}
        className="relative flex h-full flex-col gap-1.5 no-scrollbar overflow-y-auto p-1.5"
        onScroll={updateArrows}
        ref={list}
        role="listbox"
      >
        {items.map((candidate) => {
          const active = candidate.id === current.id
          return (
            <button
              aria-selected={active}
              className={`group flex shrink-0 flex-col gap-1 rounded-xl p-1 text-left transition-colors ${
                active ? 'bg-white/20' : 'hover:bg-white/10'
              }`}
              key={candidate.id}
              onClick={() => {
                if (active) return
                triggerSFX('sfx:menu-click')
                onSelect(candidate)
              }}
              onMouseEnter={() => triggerSFX('sfx:menu-hover')}
              ref={active ? selected : undefined}
              role="option"
              title={candidate.label}
              type="button"
            >
              <MaterialSwatchFill
                className={`aspect-square w-full overflow-hidden rounded-lg transition-transform duration-200 ease-out ${
                  active ? 'ring-2 ring-white' : 'group-hover:scale-[0.96]'
                }`}
                swatch={getMaterialSwatch(candidate)}
              />
              <span
                className={`truncate px-0.5 font-medium text-[10.5px] ${
                  active ? 'text-white' : 'text-white/70 group-hover:text-white'
                }`}
              >
                {candidate.label}
              </span>
            </button>
          )
        })}
      </div>
      <button
        aria-hidden={!canScroll.down}
        aria-label={i18n._({ id: 'editor.materialPreview.scrollDown', message: 'Scroll down' })}
        className={`${arrowClass} bottom-0 rounded-b-2xl bg-gradient-to-t from-black/60 to-transparent ${
          canScroll.down ? 'opacity-100' : 'pointer-events-none opacity-0'
        }`}
        onClick={() => scrollBy(1)}
        tabIndex={canScroll.down ? 0 : -1}
        type="button"
      >
        <ChevronDown className="size-4" />
      </button>
    </div>
  )
}

/**
 * A material on a spinnable shape — a sphere, cube or cylinder, or a shape its
 * type adds (cloth for fabrics) — lit by an HDRI, at any texture scale.
 */
export function MaterialPreviewDialog({
  item,
  items = [],
  onClose,
  onItemChange,
  onUse,
}: MaterialPreviewDialogProps) {
  const i18n = usePascalI18n()
  const typeShapes = useMemo(() => previewShapesFor(item?.category), [item?.category])
  // A shape whose model failed to load leaves the chips until the dialog reopens.
  const [unavailable, setUnavailable] = useState<PreviewShape[]>([])
  const shapes = useMemo(
    () => typeShapes.filter((value) => !unavailable.includes(value)),
    [typeShapes, unavailable],
  )
  const onShapeUnavailable = useCallback((failed: PreviewShape) => {
    setUnavailable((current) => (current.includes(failed) ? current : [...current, failed]))
    setShape((current) => (current === failed ? 'sphere' : current))
  }, [])
  const siblings = useMemo(
    () => (item ? items.filter((candidate) => candidate.category === item.category) : []),
    [item, items],
  )
  const showStrip = Boolean(item && onItemChange && siblings.length > 1)
  const [shape, setShape] = useState<PreviewShape>('sphere')
  const [lighting, setLighting] = useState<PreviewLighting>('interior')
  const [scale, setScale] = useState(1)
  const [ready, setReady] = useState(false)
  const [autoRotate, setAutoRotate] = useState(true)
  const [materialLoading, setMaterialLoading] = useState(true)
  const [rendererFailed, setRendererFailed] = useState(false)
  const createRenderer = useMemo(() => previewRendererFactory(() => setRendererFailed(true)), [])
  const onReady = useMemo(() => () => setReady(true), [])

  // Opening the dialog starts fresh: on the type's first shape, spinning, at ×1.
  // Switching materials from the strip keeps the shape, scale and view, so
  // neighbours compare like for like.
  const open = item !== null
  const defaultShape = typeShapes[0] ?? 'sphere'
  useEffect(() => {
    // However it closed (Use included, which closes it from outside), the
    // next opening waits for its lighting again before showing the canvas.
    if (!open) {
      setReady(false)
      return
    }
    setRendererFailed(false)
    setUnavailable([])
    setShape(defaultShape)
    setScale(1)
    setAutoRotate(true)
  }, [open, defaultShape])

  return (
    <Dialog
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
      open={item !== null}
    >
      <DialogContent
        className="gap-0 overflow-hidden rounded-2xl p-0 sm:max-w-3xl"
        showCloseButton={false}
      >
        <div className="relative aspect-[16/10] w-full bg-neutral-900">
          {item && rendererFailed ? (
            // No 3D here: the material's own swatch, so the preview still shows it.
            <div
              className="absolute inset-0 flex flex-col items-center justify-center gap-3"
              data-material-preview-fallback
            >
              <MaterialSwatchFill
                className="size-40 rounded-full shadow-2xl"
                swatch={getMaterialSwatch(item)}
              />
              <span className="text-white/70 text-xs">
                {i18n._({ id: 'editor.materialPreview.unavailable', message: '3D preview is not available on this device' })}
              </span>
            </div>
          ) : item ? (
            <Canvas
              // Three-quarters, a little above: a cube shows its top, and the
              // outdoor HDRIs still show their horizon behind it.
              camera={{ fov: 32, position: [1.55, 0.75, 2.5] }}
              className={`transition-opacity duration-500 ${ready ? 'opacity-100' : 'opacity-0'}`}
              dpr={[1, 2]}
              gl={createRenderer as never}
              // The dialog zooms in from 95 %: measure layout size, not the
              // transformed box, or the canvas stays 5 % short of its frame.
              resize={{ offsetSize: true }}
            >
              <ReleasePreviewRenderer />
              <PreviewEnvironment lighting={lighting} onReady={onReady} />
              <PreviewMesh
                item={item}
                onLoadingChange={setMaterialLoading}
                onShapeUnavailable={onShapeUnavailable}
                scale={scale}
                shape={shape}
              />
              <OrbitControls
                autoRotate={autoRotate}
                autoRotateSpeed={0.8}
                enableDamping
                enablePan={false}
                makeDefault
                maxDistance={5}
                minDistance={1.6}
                onStart={() => setAutoRotate(false)}
              />
            </Canvas>
          ) : null}
          {/* One centred loader for both waits: the lighting, then the material's maps. */}
          <div
            aria-hidden={rendererFailed || (ready && !materialLoading)}
            className={`pointer-events-none absolute inset-0 flex items-center justify-center transition-opacity duration-300 ${
              !rendererFailed && (!ready || materialLoading) ? 'opacity-100' : 'opacity-0'
            }`}
            role="status"
          >
            <div className="flex size-12 items-center justify-center rounded-full bg-black/35 backdrop-blur">
              <div className="size-6 animate-spin rounded-full border-2 border-white/25 border-t-white/90" />
            </div>
            <span className="sr-only">
              {i18n._({ id: 'editor.materialPreview.loading', message: 'Loading material' })}
            </span>
          </div>
          <div className="pointer-events-none absolute inset-x-0 top-0 flex items-start justify-between bg-gradient-to-b from-black/45 to-transparent p-4">
            <div className="min-w-0">
              <DialogTitle className="truncate font-semibold text-base text-white">
                {item?.label}
              </DialogTitle>
              <DialogDescription className="text-white/70 text-xs">
                {i18n._({
                  id: 'editor.materialPreview.instructions',
                  message: 'Drag to spin. Scroll to zoom. Click to tap it.',
                })}
              </DialogDescription>
            </div>
            <button
              aria-label={i18n._({ id: 'editor.materialPreview.close', message: 'Close preview' })}
              className="pointer-events-auto flex size-8 shrink-0 items-center justify-center rounded-full bg-black/35 text-white backdrop-blur transition-colors hover:bg-black/55"
              onClick={onClose}
              type="button"
            >
              <X className="size-4" />
            </button>
          </div>
          {item && onItemChange && showStrip ? (
            <MaterialStrip current={item} items={siblings} onSelect={onItemChange} />
          ) : null}
          {/* Lighting: the same material in a room, outdoors in the morning, at sunset. */}
          <div
            aria-label={i18n._({ id: 'editor.materialPreview.lighting', message: 'Lighting' })}
            className="absolute bottom-3 left-1/2 flex -translate-x-1/2 gap-0.5 rounded-full bg-black/35 p-0.5 backdrop-blur"
            role="radiogroup"
          >
            {LIGHTING_OPTIONS.map(({ value, label, icon: Icon }) => (
              <button
                aria-checked={lighting === value}
                className={`flex items-center gap-1.5 rounded-full px-3 py-1 font-medium text-xs transition-colors duration-200 ${
                  lighting === value
                    ? 'bg-white text-neutral-900'
                    : 'text-white/80 hover:bg-white/10 hover:text-white'
                }`}
                key={value}
                onClick={() => setLighting(value)}
                role="radio"
                type="button"
              >
                <Icon className="size-3.5" />
                {i18n._(label)}
              </button>
            ))}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-x-5 gap-y-3 border-border border-t px-4 py-3">
          <SegmentedControl
            className="w-auto shrink-0"
            onChange={setShape}
            options={shapes.map((value) => {
              const { label, icon: Icon } = SHAPE_OPTIONS[value]
              return {
                value,
                // Each chip keeps its label on one line, however many shapes a type adds.
                label: (
                  <span className="flex items-center gap-1.5 whitespace-nowrap px-1">
                    <Icon className="size-3.5" />
                    {i18n._(label)}
                  </span>
                ),
              }
            })}
            value={shape}
          />
          <div className="flex min-w-52 flex-1 items-center gap-1">
            <SliderControl
              className="flex-1"
              label={i18n._({ id: 'editor.materialPreview.scale', message: 'Material scale' })}
              max={MAX_PREVIEW_SCALE}
              min={MIN_PREVIEW_SCALE}
              onChange={setScale}
              precision={2}
              step={0.05}
              value={scale}
            />
            <button
              aria-label={i18n._({ id: 'editor.materialPreview.resetScale', message: 'Reset to ×1' })}
              className="shrink-0 rounded-full p-1 text-muted-foreground transition-colors hover:text-foreground disabled:opacity-40"
              disabled={scale === 1}
              onClick={() => setScale(1)}
              title={i18n._({ id: 'editor.materialPreview.resetScale', message: 'Reset to ×1' })}
              type="button"
            >
              <RotateCcw className="size-3.5" />
            </button>
          </div>
          <Button
            className="rounded-full"
            disabled={!item}
            onClick={() => {
              if (item) onUse(item)
            }}
            size="sm"
          >
            {i18n._({ id: 'editor.materialPreview.use', message: 'Use material' })}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
