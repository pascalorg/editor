'use client'

import type { MaterialCatalogItem, MaterialCategory } from '@pascal-app/core'
import {
  applyMaterialPresetToMaterials,
  ensureKtx2Support,
  materialTextureLoadState,
} from '@pascal-app/viewer'
import { Button } from '@pascal-app/viewer/ui'
import { OrbitControls } from '@react-three/drei'
import { Canvas, useFrame, useThree } from '@react-three/fiber'
import { Box, Circle, Cylinder, Lamp, Shirt, Sun, Sunset, X } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { HDRLoader } from 'three/addons/loaders/HDRLoader.js'
import * as THREE from 'three/webgpu'
import { playMaterialTap } from '../../../lib/material-tap-sound'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../primitives/dialog'
import { Slider } from '../primitives/slider'
import { SegmentedControl } from './segmented-control'

export type PrimitiveShape = 'sphere' | 'cube' | 'cylinder'
export type PreviewShape = PrimitiveShape | 'cloth'
export type PreviewLighting = 'interior' | 'morning' | 'sunset'

/** Poly Haven HDRIs (CC0), 1k: enough for lighting and a softened backdrop. */
const HDRI_PATHS: Record<PreviewLighting, string> = {
  interior: '/hdri/photo_studio_loft_hall_1k.hdr',
  morning: '/hdri/meadow_2_1k.hdr',
  sunset: '/hdri/venice_sunset_1k.hdr',
}

const LIGHTING_OPTIONS: { value: PreviewLighting; label: string; icon: typeof Sun }[] = [
  { value: 'interior', label: 'Interior', icon: Lamp },
  { value: 'morning', label: 'Morning', icon: Sun },
  { value: 'sunset', label: 'Sunset', icon: Sunset },
]

/** The slider runs on powers of two, so ×1 sits in the middle and ×0.25 / ×4 at its ends. */
const SCALE_EXPONENT_RANGE = 2

const SHAPE_OPTIONS: Record<PreviewShape, { label: string; icon: typeof Circle }> = {
  cloth: { label: 'Cloth', icon: Shirt },
  sphere: { label: 'Sphere', icon: Circle },
  cube: { label: 'Cube', icon: Box },
  cylinder: { label: 'Cylinder', icon: Cylinder },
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

/** Scales a geometry's metre UVs so the material appears `scale` times larger. */
export function applyPreviewScale(geometry: THREE.BufferGeometry, base: Float32Array, scale: number) {
  const uv = geometry.getAttribute('uv') as THREE.BufferAttribute
  const array = uv.array as Float32Array
  for (let i = 0; i < base.length; i++) array[i] = base[i]! / scale
  uv.needsUpdate = true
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
function usePreviewGeometry(shape: PreviewShape): THREE.BufferGeometry | null {
  const [geometry, setGeometry] = useState<THREE.BufferGeometry | null>(null)
  const current = useRef<THREE.BufferGeometry | null>(null)

  useEffect(() => {
    let active = true
    const show = (next: THREE.BufferGeometry) => {
      if (!active) {
        next.dispose()
        return
      }
      current.current?.dispose()
      current.current = next
      setGeometry(next)
    }
    if (shape === 'cloth') {
      loadClothDrape()
        .then((drape) => show(drape.clone()))
        .catch((error) => console.warn('[material-preview] Failed to load the cloth drape', error))
    } else {
      show(createPreviewGeometry(shape))
    }
    return () => {
      active = false
    }
  }, [shape])

  useEffect(
    () => () => {
      current.current?.dispose()
      current.current = null
    },
    [],
  )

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

/**
 * Whether every map the preset names has arrived on the material. The viewer
 * assigns each texture when it loads and has no completion event; a map that
 * failed never arrives, so nothing left loading anywhere also counts as done.
 */
function materialMapsLoaded(material: THREE.Material, item: MaterialCatalogItem): boolean {
  const slots = material as unknown as Record<string, THREE.Texture | null | undefined>
  const maps = item.preset.maps as Record<string, string | undefined>
  const missing = Object.entries(PRESET_MAP_SLOTS).some(([key, slot]) => maps[key] && !slots[slot])
  return !missing || materialTextureLoadState().pending === 0
}

function PreviewMesh({
  item,
  shape,
  scale,
  onLoadingChange,
}: {
  item: MaterialCatalogItem
  shape: PreviewShape
  scale: number
  onLoadingChange: (loading: boolean) => void
}) {
  const group = useRef<THREE.Group>(null)
  const geometry = usePreviewGeometry(shape)
  const baseUv = useMemo(() => {
    const uv = geometry?.getAttribute('uv') as THREE.BufferAttribute | undefined
    return uv ? Float32Array.from(uv.array as Float32Array) : null
  }, [geometry])
  const material = useMemo(() => {
    const created = new THREE.MeshStandardNodeMaterial()
    applyMaterialPresetToMaterials(created, item.preset)
    return created
  }, [item])

  useEffect(() => () => material.dispose(), [material])
  // The drape is a single sheet: show the material on its underside too.
  useEffect(() => {
    const side = shape === 'cloth' ? THREE.DoubleSide : THREE.FrontSide
    if (material.side === side) return
    material.side = side
    material.needsUpdate = true
  }, [material, shape])
  useEffect(() => {
    if (geometry && baseUv) applyPreviewScale(geometry, baseUv, scale)
  }, [geometry, baseUv, scale])

  // Hidden until its shape and every map are in, then it grows in from 85 %
  // instead of popping in half-textured.
  const [loaded, setLoaded] = useState(false)
  useEffect(() => {
    setLoaded(false)
  }, [material])
  useEffect(() => {
    onLoadingChange(!(loaded && geometry))
  }, [loaded, geometry, onLoadingChange])
  useEffect(() => {
    group.current?.scale.setScalar(0.85)
  }, [geometry, loaded])
  useFrame((_, delta) => {
    if (!loaded && materialMapsLoaded(material, item)) setLoaded(true)
    const current = group.current
    if (!current) return
    const next = THREE.MathUtils.damp(current.scale.x, 1, 10, delta)
    current.scale.setScalar(next)
  })

  return (
    <group ref={group} visible={loaded}>
      {geometry ? (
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

function createRenderer(props: { canvas?: HTMLCanvasElement }) {
  const canvas = props.canvas
  const cached = canvas ? RENDERER_CACHE.get(canvas) : undefined
  if (cached) return cached
  const promise = (async () => {
    const renderer = new THREE.WebGPURenderer({ ...(props as object), antialias: true, alpha: false })
    await renderer.init()
    renderer.toneMapping = THREE.ACESFilmicToneMapping
    renderer.toneMappingExposure = 1
    ensureKtx2Support(renderer)
    return renderer
  })()
  if (canvas) RENDERER_CACHE.set(canvas, promise)
  return promise
}

type MaterialPreviewDialogProps = {
  item: MaterialCatalogItem | null
  onClose: () => void
  onUse: (item: MaterialCatalogItem) => void
}

/**
 * A material on a spinnable shape — a sphere, cube or cylinder, or a shape its
 * type adds (cloth for fabrics) — lit by an HDRI, at any texture scale.
 */
export function MaterialPreviewDialog({ item, onClose, onUse }: MaterialPreviewDialogProps) {
  const shapes = useMemo(() => previewShapesFor(item?.category), [item?.category])
  const [shape, setShape] = useState<PreviewShape>('sphere')
  const [lighting, setLighting] = useState<PreviewLighting>('interior')
  const [exponent, setExponent] = useState(0)
  const [ready, setReady] = useState(false)
  const [autoRotate, setAutoRotate] = useState(true)
  const [materialLoading, setMaterialLoading] = useState(true)
  const scale = 2 ** exponent
  const onReady = useMemo(() => () => setReady(true), [])

  // Each opened material starts fresh: on its type's first shape, spinning, at ×1.
  const itemId = item?.id
  const defaultShape = shapes[0] ?? 'sphere'
  useEffect(() => {
    if (!itemId) return
    setShape(defaultShape)
    setExponent(0)
    setAutoRotate(true)
  }, [itemId, defaultShape])

  return (
    <Dialog
      onOpenChange={(open) => {
        if (!open) {
          onClose()
          setReady(false)
        }
      }}
      open={item !== null}
    >
      <DialogContent
        className="gap-0 overflow-hidden rounded-2xl p-0 sm:max-w-3xl"
        showCloseButton={false}
      >
        <div className="relative aspect-[16/10] w-full bg-neutral-900">
          {item ? (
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
              <PreviewEnvironment lighting={lighting} onReady={onReady} />
              <PreviewMesh
                item={item}
                onLoadingChange={setMaterialLoading}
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
            aria-hidden={ready && !materialLoading}
            className={`pointer-events-none absolute inset-0 flex items-center justify-center transition-opacity duration-300 ${
              !ready || materialLoading ? 'opacity-100' : 'opacity-0'
            }`}
            role="status"
          >
            <div className="flex size-12 items-center justify-center rounded-full bg-black/35 backdrop-blur">
              <div className="size-6 animate-spin rounded-full border-2 border-white/25 border-t-white/90" />
            </div>
            <span className="sr-only">Loading material</span>
          </div>
          <div className="pointer-events-none absolute inset-x-0 top-0 flex items-start justify-between bg-gradient-to-b from-black/45 to-transparent p-4">
            <div className="min-w-0">
              <DialogTitle className="truncate font-semibold text-base text-white">
                {item?.label}
              </DialogTitle>
              <DialogDescription className="text-white/70 text-xs">
                Drag to spin. Scroll to zoom. Click to tap it.
              </DialogDescription>
            </div>
            <button
              aria-label="Close preview"
              className="pointer-events-auto flex size-8 shrink-0 items-center justify-center rounded-full bg-black/35 text-white backdrop-blur transition-colors hover:bg-black/55"
              onClick={() => {
                onClose()
                setReady(false)
              }}
              type="button"
            >
              <X className="size-4" />
            </button>
          </div>
          {/* Lighting: the same material in a room, outdoors in the morning, at sunset. */}
          <div
            aria-label="Lighting"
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
                {label}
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
                    {label}
                  </span>
                ),
              }
            })}
            value={shape}
          />
          <div className="flex min-w-52 flex-1 items-center gap-3">
            <span className="shrink-0 font-medium text-muted-foreground text-xs">
              Material scale
            </span>
            <Slider
              aria-label="Material scale"
              max={SCALE_EXPONENT_RANGE}
              min={-SCALE_EXPONENT_RANGE}
              onValueChange={([value]) => setExponent(value ?? 0)}
              step={0.05}
              value={[exponent]}
            />
            <button
              className="w-12 shrink-0 rounded-full py-0.5 text-right font-medium text-foreground text-xs tabular-nums transition-colors hover:text-muted-foreground"
              onClick={() => setExponent(0)}
              title="Reset to ×1"
              type="button"
            >
              ×{scale.toFixed(2)}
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
            Use material
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
