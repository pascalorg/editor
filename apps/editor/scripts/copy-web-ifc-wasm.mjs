import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const publicDir = new URL('../public/', import.meta.url)
mkdirSync(publicDir, { recursive: true })
for (const name of ['web-ifc.wasm', 'web-ifc-mt.wasm']) {
  const source = fileURLToPath(import.meta.resolve(`web-ifc/${name}`))
  copyFileSync(source, new URL(name, publicDir))
}

const packageDir = new URL('.', import.meta.resolve('web-ifc'))
const { version } = JSON.parse(readFileSync(new URL('package.json', packageDir), 'utf8'))
const licence = readFileSync(new URL('LICENSE.md', packageDir), 'utf8')
writeFileSync(
  new URL('web-ifc-LICENSE.txt', publicDir),
  `web-ifc ${version}\nSource: https://github.com/ThatOpen/engine_web-ifc\n\n${licence}`,
)
