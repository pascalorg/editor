import {
  type AnyNode,
  deriveSlotId,
  type GeometryScriptSource,
  getOpeningWallPlacement,
  isCutterName,
  isNativeDoor,
  isNativeWall,
  isNativeWindow,
  isSlotMaterialName,
  scriptedSize,
  type WallFaceRect,
  wallFaceScriptPlacement,
  wallFaceScriptStretch,
} from '@pascal-app/core'
import {
  type BufferAttribute,
  Euler,
  type InterleavedBufferAttribute,
  type Material,
  Matrix4,
  type Mesh,
  type Object3D,
  Quaternion,
  Vector3,
} from 'three'
import { animationsByFrame } from '../door/script-motion'
import { type ScriptModel, wallCompilerHooks } from './compiler-hooks'
import type { ResolvedWallCuts } from './wall-geometry'
import { wallAssetCutters } from './wall-inputs'

/** Whether the node or an opening in it is drawn by a script, which has to be read first. */
export function isScripted(node: AnyNode, children: readonly AnyNode[] = []): boolean {
  return (
    ('source' in node && !!node.source) ||
    ('finishScripts' in node && Object.values(node.finishScripts ?? {}).some(Boolean)) ||
    children.some((child) => isScripted(child))
  )
}

/** All that putting a wall's scripts where they belong reads of the scene. */
export function scriptPlaces(
  node: AnyNode,
  nodes: Readonly<Record<string, AnyNode>>,
  children: readonly AnyNode[] = [],
) {
  if (!isNativeWall(node) || !isScripted(node, children)) return
  const { finishFrom } = nodes[node.id] as { finishFrom?: number }
  return {
    faces: (['a', 'b'] as const).flatMap((face) => {
      const script = node.finishScripts?.[face]
      const at = script && wallFaceScriptPlacement(nodes, node.id, face)
      const stretch = at && wallFaceScriptStretch(nodes, node.id, face, finishFrom)
      return stretch ? [{ face, script, at, stretch }] : []
    }),
    openings: children.flatMap((child) =>
      (isNativeDoor(child) || isNativeWindow(child)) && child.source
        ? [{ child, source: child.source, chart: getOpeningWallPlacement(node, child, nodes) }]
        : [],
    ),
  }
}

type Attribute = BufferAttribute | InterleavedBufferAttribute
const plain = new WeakMap<Attribute, { version: number; values: Float32Array | Uint32Array }>()
/**
 * An attribute's values on their own, read once: each step of a drag sends the same ones again, and
 * a worker is sent copies of whole buffers. Shared, so never written to or transferred.
 */
function plainValues<T extends Float32Array | Uint32Array>(
  source: Attribute,
  Values: new (length: number) => T,
): T {
  const { version } = 'data' in source ? source.data : source
  const known = plain.get(source)
  if (known?.version === version) return known.values as T
  const { count, itemSize } = source
  const values = new Values(count * itemSize)
  for (let i = 0; i < count; i++)
    for (let j = 0; j < itemSize; j++) values[i * itemSize + j] = source.getComponent(i, j)
  plain.set(source, { version, values })
  return values
}

/** Resolve asset identities and opening charts on the document side. No GLTF objects cross the worker boundary. */
export function prepareScripts(
  node: AnyNode,
  places: ReturnType<typeof scriptPlaces>,
  input: { cuts?: ResolvedWallCuts; scripts?: unknown[] },
  renderer: unknown,
  materials: Map<string, Material>,
  frame: Matrix4,
  loaded?: ScriptModel[],
): void | Promise<void> {
  const readAsset = wallCompilerHooks(node.type)?.readScriptAsset
  if (!readAsset) return
  const own = (isNativeDoor(node) || isNativeWindow(node)) && node.source
  const sources = [
    ...(places?.faces ?? []).map((face) => face.script),
    ...(places?.openings ?? []).map((opening) => opening.source),
    ...(own ? [own] : []),
  ]
  const models = loaded ?? sources.map((source) => readAsset(source, renderer))
  if (models.some((model) => model instanceof Promise))
    return Promise.all(models).then((all) =>
      prepareScripts(node, places, input, renderer, materials, frame, all),
    )
  const read = (source: GeometryScriptSource) => models[sources.indexOf(source)] as ScriptModel
  const draw = (
    source: GeometryScriptSource,
    local: Matrix4,
    label: string,
    shift = 0,
    on?: WallFaceRect[],
  ) => {
    const { scene: model, animations: clips } = read(source)
    const targets = new Map<string, Object3D>()
    model.updateMatrixWorld(true)
    let sequence = 0
    const scripts: unknown[] = []
    model.traverseVisible((object) => {
      const mesh = object as Mesh
      const name = typeof mesh.userData.name === 'string' ? mesh.userData.name : mesh.name
      if (!mesh.isMesh || isCutterName(name) || name === 'collider') return
      const geometry = mesh.geometry
      const attribute = (name: string) => {
        const values = geometry.getAttribute(name)
        return values && plainValues(values, Float32Array)
      }
      const authored = Array.isArray(mesh.material) ? mesh.material : [mesh.material]
      for (const [index, material] of authored.entries()) {
        const key = `script:${label}:${sequence++}`
        targets.set(`${key}-pose`, mesh)
        const slotId = isSlotMaterialName(material.name)
          ? (deriveSlotId(material.name) ?? key)
          : key
        const materialRef = 'slots' in node ? node.slots?.[slotId] : undefined
        if (!materialRef) materials.set(key, material)
        const groups =
          authored.length === 1
            ? []
            : geometry.groups
                .filter((g) => (g.materialIndex ?? 0) === index)
                .map((g) => ({ ...g, materialIndex: 0 }))
        if (authored.length > 1 && !groups.length && geometry.groups.length) continue
        scripts.push({
          key,
          name,
          slotId,
          materialRef,
          matrix: local.clone().multiply(object.matrixWorld).toArray(),
          positions: attribute('position'),
          normals: attribute('normal'),
          uv: attribute('uv'),
          indices: geometry.index ? plainValues(geometry.index, Uint32Array) : undefined,
          on,
          shift,
          groups,
        })
      }
    })
    if (label === 'opening' && clips.length)
      animationsByFrame.set(frame, { model, local, targets, clips, source })
    return scripts
  }
  const origin = (source: GeometryScriptSource) =>
    new Matrix4().makeTranslation(0, -scriptedSize(source.manifest)[1] / 2, 0)
  if (isNativeWall(node)) {
    const surfaces = []
    for (const { face, script, at, stretch } of places?.faces ?? [])
      surfaces.push(
        ...draw(
          script,
          new Matrix4().makeScale(...at.scale).setPosition(0, at.position[1], at.position[2]),
          face,
          stretch.shift,
          stretch.on?.map(({ y0, y1, ...rect }) => ({
            ...rect,
            y0: y0 + at.position[1],
            y1: y1 + at.position[1],
          })),
        ),
      )
    if (surfaces.length) input.scripts = surfaces
    for (const { child, source, chart } of places?.openings ?? []) {
      if (!input.cuts) continue
      const { scene: model } = read(source)
      const local = new Matrix4()
        .compose(
          new Vector3(...chart.position),
          new Quaternion().setFromEuler(new Euler(...chart.rotation)),
          new Vector3(1, 1, 1),
        )
        .multiply(origin(source))
      input.cuts.cutters[child.id] = wallAssetCutters(node, child, model, local)
    }
  } else if (own) input.scripts = draw(own, origin(own), 'opening')
}
