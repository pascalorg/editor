import {
  DirectionalLight,
  FloatType,
  Mesh,
  OrthographicCamera,
  PlaneGeometry,
  RenderTarget,
  Scene,
} from 'three'
import { MeshPhysicalNodeMaterial, WebGPURenderer } from 'three/webgpu'
import { installDaylightMaterialHooks } from '../src/lib/daylight/material-hooks'
import { setDaylightRenderer } from '../src/lib/daylight/runtime'

/** In a degenerate UV chart the reflected light must match the same metal's isotropic BRDF. */
export async function checkDegenerateAnisotropy() {
  installDaylightMaterialHooks()
  const renderer = new WebGPURenderer()
  await renderer.init()
  setDaylightRenderer(renderer, true)
  const target = new RenderTarget(16, 16, { type: FloatType })
  const camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 10)
  camera.position.z = 2
  const scene = new Scene()
  const light = new DirectionalLight(0xffffff, 3)
  light.position.set(3, 1, 0.6)
  const geometry = new PlaneGeometry(2, 2)
  const material = new MeshPhysicalNodeMaterial({ metalness: 0.94, roughness: 0.29 })
  scene.add(light, new Mesh(geometry, material))
  renderer.setRenderTarget(target)
  const sample = async () => {
    renderer.render(scene, camera)
    const rgb = await renderer.readRenderTargetPixelsAsync(target, 8, 8, 1, 1)
    return Number(rgb[0])
  }
  try {
    const isotropic = await sample()
    material.anisotropy = 0.64
    material.needsUpdate = true
    const brushed = await sample()
    // Packed geometry can supply a constant UV attribute for an originally UV-less mesh.
    const uv = geometry.getAttribute('uv')
    for (let i = 0; i < uv.count; i++) uv.setXY(i, 0, 0)
    uv.needsUpdate = true
    const collapsed = await sample()
    if (!(isotropic > 0 && Math.abs(collapsed / isotropic - 1) < 0.001)) {
      throw new Error(`Degenerate anisotropy gave ${collapsed}, expected ${isotropic}`)
    }
    if (!(Number.isFinite(brushed) && Math.abs(brushed / isotropic - 1) > 0.01)) {
      throw new Error(`Authored anisotropy had no directional response: ${brushed}`)
    }
    return { isotropic, brushed, collapsed }
  } finally {
    setDaylightRenderer(renderer, false)
    target.dispose()
    geometry.dispose()
    material.dispose()
    renderer.dispose()
  }
}
