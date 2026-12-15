import { SceneBridge } from '../bridge/scene-bridge'
import { createSceneOperations } from '../operations'
import { createPascalMcpServer } from '../server'
import { connectHttp } from '../transports/http'
import { cyclicAncestorScene, STORED_CYCLE_ID } from './cyclic-ancestor-scene'
import { InMemorySceneStore } from './scene-lifecycle/test-utils'

// One process, one store, a new scene per session — the same shape as `pascal-mcp --http`.
const store = new InMemorySceneStore()
await store.save({ id: STORED_CYCLE_ID, name: 'Stored cycle', graph: cyclicAncestorScene() })

const handle = await connectHttp(() => {
  const bridge = new SceneBridge()
  bridge.loadDefault()
  const operations = createSceneOperations({ bridge, store })
  return createPascalMcpServer({ bridge, operations, store })
}, 0)

console.log(`LISTENING ${handle.port}`)
