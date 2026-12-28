import { readFileSync } from 'node:fs'
import { isBuiltin } from 'node:module'
import { dirname, relative, resolve, sep } from 'node:path'
import ts from 'typescript'

export type ImportGraph = Map<string, string[]>

/** Type-only edges cannot participate in module initialization. */
export function runtimeSpecifiers(source: string, filename: string): string[] {
  const file = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true)
  const specifiers: string[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause
      const bindings = clause?.namedBindings
      if (
        !clause?.isTypeOnly &&
        (!clause ||
          clause.name ||
          !bindings ||
          ts.isNamespaceImport(bindings) ||
          bindings.elements.length === 0 ||
          bindings.elements.some((entry) => !entry.isTypeOnly)) &&
        ts.isStringLiteral(node.moduleSpecifier)
      )
        specifiers.push(node.moduleSpecifier.text)
    } else if (ts.isExportDeclaration(node)) {
      if (
        !node.isTypeOnly &&
        node.moduleSpecifier &&
        ts.isStringLiteral(node.moduleSpecifier) &&
        (!node.exportClause ||
          !ts.isNamedExports(node.exportClause) ||
          node.exportClause.elements.length === 0 ||
          node.exportClause.elements.some((entry) => !entry.isTypeOnly))
      ) {
        specifiers.push(node.moduleSpecifier.text)
      }
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      !node.isTypeOnly &&
      ts.isExternalModuleReference(node.moduleReference) &&
      node.moduleReference.expression &&
      ts.isStringLiteral(node.moduleReference.expression)
    ) {
      specifiers.push(node.moduleReference.expression.text)
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
    ) {
      const argument = node.arguments[0]
      if (!argument || !ts.isStringLiteralLike(argument)) {
        throw new Error(`Non-literal module specifier in ${filename}: ${node.getText(file)}`)
      }
      specifiers.push(argument.text)
    }
    // Loader aliases and factories can escape local analysis. Keep dependencies explicit.
    if (
      (ts.isIdentifier(node) ||
        (ts.isStringLiteralLike(node) &&
          (ts.isElementAccessExpression(node.parent) || ts.isBindingElement(node.parent)))) &&
      (node.text === 'require' || node.text === 'createRequire') &&
      !(
        ts.isIdentifier(node) &&
        node.text === 'require' &&
        ts.isCallExpression(node.parent) &&
        node.parent.expression === node
      )
    ) {
      throw new Error(`Indirect module loader in ${filename}: use literal import() or require()`)
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return specifiers
}

export function coreImportGraph(root: string): ImportGraph {
  const configPath = resolve(root, '../tsconfig.json')
  const config = ts.readConfigFile(configPath, ts.sys.readFile)
  if (config.error) throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, '\n'))
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, dirname(configPath))
  const graph: ImportGraph = new Map()
  const cache = ts.createModuleResolutionCache(root, (path) => path, parsed.options)
  const add = (file: string): void => {
    if (graph.has(file)) return
    const edges: string[] = []
    graph.set(file, edges)
    for (const specifier of runtimeSpecifiers(readFileSync(file, 'utf8'), file)) {
      if (isBuiltin(specifier) || specifier.startsWith('bun:')) continue
      const resolved = ts.resolveModuleName(
        specifier,
        file,
        parsed.options,
        ts.sys,
        cache,
      ).resolvedModule
      if (!resolved) throw new Error(`Unresolved import ${specifier} in ${relative(root, file)}`)
      const target = resolve(resolved.resolvedFileName)
      if (resolved.isExternalLibraryImport || target.endsWith('.d.ts')) continue
      edges.push(target)
      add(target)
    }
  }
  for (const file of parsed.fileNames.sort()) add(file)
  return graph
}

/** Tarjan's components find every cycle without enumerating exponentially many paths. */
export function cyclicComponents(graph: ImportGraph): string[][] {
  let nextIndex = 0
  const indices = new Map<string, number>()
  const low = new Map<string, number>()
  const stack: string[] = []
  const active = new Set<string>()
  const cycles: string[][] = []
  const visit = (file: string): void => {
    const index = nextIndex++
    indices.set(file, index)
    low.set(file, index)
    stack.push(file)
    active.add(file)
    for (const target of graph.get(file) ?? []) {
      if (!indices.has(target)) {
        visit(target)
        low.set(file, Math.min(low.get(file)!, low.get(target)!))
      } else if (active.has(target)) {
        low.set(file, Math.min(low.get(file)!, indices.get(target)!))
      }
    }
    if (low.get(file) !== index) return
    const component: string[] = []
    let member: string
    do {
      member = stack.pop()!
      active.delete(member)
      component.push(member)
    } while (member !== file)
    if (component.length > 1 || graph.get(file)?.includes(file)) cycles.push(component.sort())
  }
  for (const file of graph.keys()) if (!indices.has(file)) visit(file)
  return cycles.sort((a, b) => a[0]!.localeCompare(b[0]!))
}

/** Neither schemas nor built-in declarations may depend on their own dispatch tables. */
export function declarationImportCycles(root: string, graph = coreImportGraph(root)): string[][] {
  const reachable = new Set<string>()
  const visit = (file: string): void => {
    if (reachable.has(file)) return
    reachable.add(file)
    for (const target of graph.get(file) ?? []) visit(target)
  }
  const directories = ['schema', 'node-behaviors'].map((name) => `${resolve(root, name)}${sep}`)
  for (const file of graph.keys()) {
    if (directories.some((dir) => file.startsWith(dir))) visit(file)
  }
  return cyclicComponents(graph)
    .filter((component) => component.some((file) => reachable.has(file)))
    .map((component) => component.map((file) => relative(root, file)))
}

if (import.meta.main) {
  const root = resolve(import.meta.dir, '../packages/core/src')
  const cycles = declarationImportCycles(root)
  console.log(JSON.stringify(cycles, null, 2))
  process.exitCode = cycles.length ? 1 : 0
}
