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
  wallFaceScriptPlacement,
} from '@pascal-app/core'
import { Euler, type Material, Matrix4, type Mesh, type Object3D, Quaternion, Vector3 } from 'three'
import { animationsByFrame } from '../door/script-motion'
import { wallCompilerHooks } from './compiler-hooks'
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

/** Resolve asset identities and opening charts on the document side. No GLTF objects cross the worker boundary.
 * Tells whether there was a script to read. */
export async function prepareScripts(
  node: AnyNode,
  nodes: Readonly<Record<string, AnyNode>>,
  input: { children?: AnyNode[]; cuts?: ResolvedWallCuts; scripts?: unknown[] },
  renderer: unknown,
  materials: Map<string, Material>,
  frame: Matrix4,
): Promise<boolean> {
  const extension = wallCompilerHooks(node.type)
  const read = extension?.readScriptAsset
  if (!read) return false
  let scripted = false
  const draw = async (source: GeometryScriptSource, local: Matrix4, label: string) => {
    scripted = true
    const { scene: model, animations: clips } = await read(source, renderer)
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
        if (!values) return
        const data: number[] = []
        for (let i = 0; i < values.count; i++)
          for (let j = 0; j < values.itemSize; j++) data.push(values.getComponent(i, j))
        return data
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
          indices: geometry.index ? Array.from(geometry.index.array) : undefined,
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
    for (const face of ['a', 'b'] as const) {
      const script = node.finishScripts?.[face]
      if (!script) continue
      const at = wallFaceScriptPlacement(nodes, node.id, face)
      if (at)
        surfaces.push(
          ...(await draw(
            script,
            new Matrix4().makeScale(...at.scale).setPosition(...at.position),
            face,
          )),
        )
    }
    if (surfaces.length) input.scripts = surfaces
    for (const child of input.children ?? []) {
      if ((!isNativeDoor(child) && !isNativeWindow(child)) || !child.source || !input.cuts) continue
      scripted = true
      const { scene: model } = await read(child.source, renderer)
      const chart = getOpeningWallPlacement(node, child, nodes)
      const local = new Matrix4()
        .compose(
          new Vector3(...chart.position),
          new Quaternion().setFromEuler(new Euler(...chart.rotation)),
          new Vector3(1, 1, 1),
        )
        .multiply(origin(child.source))
      input.cuts.cutters[child.id] = wallAssetCutters(node, child, model, local)
    }
  } else if ((isNativeDoor(node) || isNativeWindow(node)) && node.source)
    input.scripts = await draw(node.source, origin(node.source), 'opening')
  return scripted
}
