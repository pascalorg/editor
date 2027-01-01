import { emitter } from '@pascal-app/core'
import type { Object3D } from 'three'

/**
 * Leaves `roots` out of the pictures taken of the scene, such as the thumbnail that is saved while
 * somebody walks: they are only there for whoever looks through these eyes. `posing` is called
 * before each picture, for what has to look different in it.
 */
export function keepOutOfPictures(roots: readonly Object3D[], posing?: () => void): () => void {
  const hidden = new Set<Object3D>()
  const hide = () => {
    for (const root of roots) if (root.visible) hidden.add(root)
    for (const root of hidden) root.visible = false
    posing?.()
  }
  const show = () => {
    for (const root of hidden) root.visible = true
    hidden.clear()
  }
  emitter.on('thumbnail:before-capture', hide)
  emitter.on('thumbnail:after-capture', show)
  return () => {
    emitter.off('thumbnail:before-capture', hide)
    emitter.off('thumbnail:after-capture', show)
    show()
  }
}
