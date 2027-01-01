/** Points `id` at `next`, in both directions, instead of what it depended on before. */
export function replaceDependencies(
  dependencies: Map<string, Set<string>>,
  dependents: Map<string, Set<string>>,
  id: string,
  next: readonly string[],
): void {
  for (const dependency of dependencies.get(id) ?? []) {
    const users = dependents.get(dependency)
    users?.delete(id)
    if (!users?.size) dependents.delete(dependency)
  }
  if (next.length) dependencies.set(id, new Set(next))
  else dependencies.delete(id)
  for (const dependency of next) {
    let users = dependents.get(dependency)
    if (!users) {
      users = new Set()
      dependents.set(dependency, users)
    }
    users.add(id)
  }
}
