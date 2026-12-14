import type { Object3D } from 'three'

/**
 * Visits a tree of objects, each before its children, without recursion: however deep a loaded
 * file nests its nodes, walking it cannot exhaust the stack.
 */
export function forEachObject(root: Object3D, visit: (object: Object3D) => void): void {
  const stack: Object3D[] = [root]
  while (stack.length > 0) {
    const object = stack.pop()!
    visit(object)
    for (let index = object.children.length - 1; index >= 0; index--)
      stack.push(object.children[index]!)
  }
}
