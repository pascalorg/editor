import ts from '@typescript/typescript6'

/** Read the declared contract, including hooks; a runtime vocabulary table can drift. */
export function placementContractCounts(source: string) {
  const file = ts.createSourceFile('placement.ts', source, ts.ScriptTarget.Latest, true)
  const aliases = new Map(
    file.statements.filter(ts.isTypeAliasDeclaration).map((node) => [node.name.text, node.type]),
  )
  const unwrap = (node: ts.TypeNode): ts.TypeNode => {
    if (ts.isParenthesizedTypeNode(node) || ts.isTypeOperatorNode(node)) return unwrap(node.type)
    if (ts.isTypeReferenceNode(node) && aliases.has(node.typeName.getText(file)))
      return unwrap(aliases.get(node.typeName.getText(file))!)
    return node
  }
  const values = (raw: ts.TypeNode): number => {
    const node = unwrap(raw)
    if (ts.isArrayTypeNode(node)) return values(node.elementType)
    if (ts.isUnionTypeNode(node)) return node.types.reduce((sum, type) => sum + values(type), 0)
    if (node.kind === ts.SyntaxKind.BooleanKeyword) return 2
    if (ts.isLiteralTypeNode(node)) return 1
    throw new Error(`Unbounded family option: ${node.getText(file)}`)
  }
  let options = 0,
    valueCount = 0
  const hooks = new Set<string>()
  const visit = (raw: ts.TypeNode) => {
    const node = unwrap(raw)
    if (ts.isUnionTypeNode(node) || ts.isIntersectionTypeNode(node)) {
      node.types.forEach(visit)
      return
    }
    if (!ts.isTypeLiteralNode(node)) throw new Error('Expected placement contract members')
    for (const member of node.members) {
      if (!ts.isPropertySignature(member) || !member.type)
        throw new Error('Uncounted placement member')
      const name = member.name.getText(file)
      // What a kind goes on is data, in the closed list of its surfaces.
      if (name === 'family' || name === 'goesOn') continue
      if (ts.isFunctionTypeNode(unwrap(member.type))) {
        hooks.add(name)
        continue
      }
      if (name !== 'options') {
        options++
        valueCount += values(member.type)
        continue
      }
      const fields = unwrap(member.type)
      if (!ts.isTypeLiteralNode(fields)) throw new Error('Expected options object')
      for (const field of fields.members) {
        if (!ts.isPropertySignature(field) || !field.type) throw new Error('Uncounted option')
        options++
        valueCount += values(field.type)
      }
    }
  }
  const definition = aliases.get('PlacementDefinition')
  if (!definition) throw new Error('Missing PlacementDefinition')
  visit(definition)
  return { options, values: valueCount, hooks: [...hooks].sort() }
}
