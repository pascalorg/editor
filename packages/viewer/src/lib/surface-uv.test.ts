import { expect, test } from 'bun:test'
import { BoxGeometry, Mesh, MeshStandardMaterial, Scene, Texture } from 'three'
import { renderWithSceneMatrices } from './scene-matrices'

test('late material slots supply UVs before shadow alpha, without touching shared maps or authored UVs', () => {
  const source = new BoxGeometry().deleteAttribute('uv')
  const authored = new BoxGeometry()
  const original = authored.attributes.uv
  const second = original!.clone()
  source.setAttribute('uv2', second)
  const mapped = new MeshStandardMaterial()
  const plain = new MeshStandardMaterial()
  const scene = new Scene()
  scene.add(new Mesh(source, [plain, mapped]), new Mesh(authored, mapped))
  renderWithSceneMatrices(scene, () => expect(source.attributes.uv).toBeUndefined())
  const ao = new Texture()
  mapped.aoMap = ao
  const uv = renderWithSceneMatrices(scene, () => source.attributes.uv!)
  expect(uv.count).toBe(source.attributes.position!.count)
  for (let i = 0; i < uv.count; i += 4) {
    const corners = new Set(
      Array.from({ length: 4 }, (_, j) => [uv.getX(i + j), uv.getY(i + j)].join(',')),
    )
    expect(corners.size).toBe(4)
  }
  mapped.map = mapped.normalMap = ao
  renderWithSceneMatrices(scene, () => expect(source.attributes.uv).toBe(uv))
  expect(authored.attributes.uv).toBe(original)
  expect(source.attributes.uv2).toBe(second)
  expect(mapped.aoMap).toBe(ao)
  expect(ao.channel).toBe(0)
  source.dispose()
  authored.dispose()
  mapped.dispose()
  plain.dispose()
  ao.dispose()
})
