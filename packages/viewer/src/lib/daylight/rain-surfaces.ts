import type { Camera, Material, Mesh, Object3D, Scene } from 'three'
import type { RenderCompiler } from '../../engine/compiler/render-compiler'
import { traverseCompiled } from '../../engine/compiler/stand-in'
import useViewer from '../../store/use-viewer'
import { getNodeRebuildRevision } from '../../systems/geometry/geometry-rebuild-notifications'
import { openingGlassRevision } from './opening-glass'
import { type RainScenePass, startRainPipelinePrewarm } from './rain-pipeline-prewarm'
import type { RainPrewarm } from './rain-prewarm-types'
import {
  aimRainProgram,
  getRainProgram,
  isRainOnlyInSome,
  isRainProgram,
  type RainProgram,
  setMaterialRain,
  setRainProgram,
} from './weather-rain'

/** Compile the materials again where the rain has entered or left their program. */
export function rekeyMaterials(root: Object3D) {
  const flag = (material: (Material & { isMeshStandardMaterial?: boolean }) | null | undefined) => {
    const standard = material as {
      isMeshStandardMaterial?: boolean
      isMeshStandardNodeMaterial?: boolean
    }
    if (standard?.isMeshStandardMaterial || standard?.isMeshStandardNodeMaterial)
      material!.needsUpdate = true
  }
  const compilers = new Set<RenderCompiler>()
  traverseCompiled(
    root,
    (object) => {
      const { material } = object as Mesh
      if (Array.isArray(material)) material.forEach(flag)
      else flag(material)
    },
    (standIn) => compilers.add(standIn.compiler),
  )
  for (const compiler of compilers) compiler.forEachSlotMaterial((_, material) => flag(material))
}

/**
 * How often the rain looks for what was built since, in frames, and how many times: a new draw may
 * have to wait for its program, and a stream of models publishes in every frame.
 */
const LOOK_EVERY = 12
const LOOKS = 5

/** A door that lands from its swing is published as a pose, which leaves `geometryRevision` alone. */
const builtRevision = () =>
  useViewer.getState().geometryRevision + getNodeRebuildRevision() + openingGlassRevision()

/**
 * Moves the materials of a scene into the rain and out of it. Each of them changes program in the
 * first frame that finds its pipelines of the new one compiled, those in view first. All of them
 * change at once where nothing can be compiled ahead, and out of the rain once none in view is left.
 */
export class RainSurfaces {
  /** Kept after the change: it holds the pipelines of what is out of view. */
  private prewarm: RainPrewarm | null = null
  private wanted: RainProgram = getRainProgram()
  private ready = false
  /** The materials that have changed on their own. */
  private readonly wet = new Set<Material>()
  private built = builtRevision()
  private looksLeft = 0
  private sinceLook = LOOK_EVERY

  constructor(
    private readonly scene: Scene,
    private readonly renderer: unknown,
    /** Wakes a viewer that only draws on demand. */
    private readonly invalidate: () => void,
    private readonly start = startRainPipelinePrewarm,
  ) {}

  /** Once per frame. True when the materials hold `program`. */
  step(program: RainProgram, camera: Camera, scenePass: RainScenePass | null): boolean {
    if (program !== this.wanted) {
      this.prewarm?.release()
      this.wanted = program
      // Back to what they still are: nothing to compile.
      const same = isRainProgram(program)
      const { scene, renderer } = this
      const prewarm = same ? null : this.start({ renderer, scene, camera, scenePass, program })
      this.prewarm = prewarm
      this.ready = !prewarm
      void prewarm?.ready.then(() => {
        if (this.prewarm !== prewarm) return
        this.ready = true
        this.invalidate()
      })
    }
    const { prewarm } = this
    if (program && prewarm) this.lookForNew(prewarm)
    const taken = prewarm?.take() ?? []
    if (program && prewarm) {
      // What the rain does not come to stays as it is, and costs nothing.
      if (this.ready || taken.length) aimRainProgram(program)
    } else if (this.ready) this.changeAll(program !== '')
    for (const material of taken)
      if (setMaterialRain(material, program)) {
        material.needsUpdate = true
        this.wet.add(material)
      }
    return getRainProgram() === program
  }

  /** A material that comes into the rain is dry, as the ones that the rain never reaches. */
  private lookForNew(prewarm: RainPrewarm) {
    const built = builtRevision()
    if (built !== this.built) this.looksLeft = LOOKS
    this.built = built
    if (++this.sinceLook < LOOK_EVERY || !this.looksLeft) return
    this.looksLeft--
    this.sinceLook = 0
    prewarm.look()
  }

  /** Leaves the materials dry. */
  dispose() {
    this.prewarm?.release()
    this.prewarm = null
    this.wanted = ''
    this.ready = true
    this.changeAll(false)
  }

  /** What never got wet has nothing to dry: a tower would compile again, and draw all its shadows. */
  private changeAll(active: boolean) {
    const some = !active && isRainOnlyInSome()
    if (!setRainProgram(active)) return
    if (some) for (const material of this.wet) material.needsUpdate = true
    else rekeyMaterials(this.scene)
    this.wet.clear()
  }
}
