import { copyFileSync, mkdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const publicDir = new URL('../public/', import.meta.url)
mkdirSync(publicDir, { recursive: true })
for (const name of ['web-ifc.wasm', 'web-ifc-mt.wasm']) {
  const source = fileURLToPath(import.meta.resolve(`web-ifc/${name}`))
  copyFileSync(source, new URL(name, publicDir))
}
