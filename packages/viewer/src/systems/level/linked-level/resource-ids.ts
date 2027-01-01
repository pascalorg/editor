const resourceIds = new WeakMap<object, number>()
let nextResourceId = 0
export function resourceId(resource: object | null | undefined) {
  if (!resource) return 0
  let id = resourceIds.get(resource)
  if (id === undefined) {
    id = ++nextResourceId
    resourceIds.set(resource, id)
  }
  return id
}
