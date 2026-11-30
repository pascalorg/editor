import { expect, test } from 'bun:test'
import { join } from 'node:path'

/**
 * Scenes without robots, headless hosts and the plan do not pay for drawing robots: the robot's
 * three.js tree builder (`@pascal-app/nodes/robot-object`, reached by the robot renderer's lazy
 * module) and the mesh loaders only robots use (STL, Collada, OBJ; items already load glTF) stay
 * unloaded, and the builder adds a mesh loader only for a format a description names. Observed in
 * a fresh process through its module registry (`require.cache` lists every module Bun has loaded,
 * ESM included), through the package exports (`dist`). The checkpoints after the builder's own
 * import show the registry sees both kinds of module when they do load.
 */

const PACKAGE_DIR = join(import.meta.dir, '../..')

const PROBE = `
const LOADERS = /[\\\\/]three[\\\\/]examples[\\\\/]jsm[\\\\/]loaders[\\\\/]/
const builderModule = Bun.resolveSync('@pascal-app/nodes/robot-object', process.cwd())
const loaders = () => Object.keys(require.cache).filter((path) => LOADERS.test(path)).map((path) => path.split(/[\\\\/]/).pop()).sort()
let baseline = []
// The loaders robot meshes need and nothing else in the editor loads (items already load glTF).
const ROBOT_ONLY = new Set(['STLLoader.js', 'ColladaLoader.js', 'OBJLoader.js', 'MTLLoader.js'])
const state = () => ({
  robotLoaders: loaders().filter((name) => ROBOT_ONLY.has(name)),
  added: loaders().filter((name) => !baseline.includes(name)),
  builder: builderModule in require.cache,
})
const checkpoints = {}
const core = await import('@pascal-app/core')
const nodes = await import('@pascal-app/nodes')
await import('@pascal-app/nodes/render')
await core.loadPlugin(nodes.builtinPlugin)
const robot = core.AnyNode.parse({ type: 'robot', id: 'robot_probe', parentId: 'level_probe', position: [1, 0, 1] })
const level = { ...core.AnyNode.parse({ type: 'level', id: 'level_probe' }), children: [robot.id] }
const scene = { [level.id]: level, [robot.id]: robot }
if (!core.worldPose(robot.id, scene)) throw new Error('the robot has no pose')
const location = await nodes.resolveRobotDescription(robot.description)
const description = nodes.parseUrdf(location.text)
nodes.robotLinkFrames(description, { shoulder: 0.5 })
nodes.robotExtent(description, {})
nodes.resolveRobotMeshUrl('meshes/base.stl', { url: 'https://cdn.example.com/robot/robot.urdf' })
const { FloorplanPreview } = await import('@pascal-app/viewer/ui')
const { createElement } = await import('react')
const { renderToStaticMarkup } = await import('react-dom/server')
const plan = renderToStaticMarkup(createElement(FloorplanPreview, { levelId: level.id, scene: { nodes: scene }, showCompass: false, showLevelSelector: false }))
if (!plan.includes('data-floorplan-node-id="robot_probe"')) throw new Error('the plan does not draw the robot')
baseline = loaders()
checkpoints.definitions = state()
const mcp = await import('@pascal-app/mcp')
const bridge = new mcp.SceneBridge()
bridge.setScene(scene, [level.id])
mcp.createPascalMcpServer({ bridge })
checkpoints.mcp = state()
const { buildRobotObject } = await import('@pascal-app/nodes/robot-object')
const sample = buildRobotObject(description, {}, {})
await sample.ready
checkpoints.primitives = state()
// One STL mesh, at an address where nothing listens: the load fails at once, after its loader is imported.
const stl = buildRobotObject(nodes.parseUrdf('<robot name="probe"><link name="base"><visual><geometry><mesh filename="http://127.0.0.1:9/probe.stl"/></geometry></visual></link></robot>'), {}, {})
await stl.ready
checkpoints.stl = { ...state(), failed: stl.failed.length }
console.log('PROBE ' + JSON.stringify(checkpoints))
`

test("the definitions, the plan and a headless MCP load neither the robot's tree builder nor a mesh loader", () => {
  const run = Bun.spawnSync([process.execPath, '-e', PROBE], { cwd: PACKAGE_DIR })
  const stdout = run.stdout.toString()
  const stderr = run.stderr.toString()
  expect(run.exitCode, stderr).toBe(0)
  const line = stdout.split('\n').find((entry) => entry.startsWith('PROBE '))
  expect(line, stdout).toBeDefined()
  const checkpoints = JSON.parse(line!.slice('PROBE '.length))
  expect(checkpoints.definitions).toEqual({ robotLoaders: [], added: [], builder: false })
  expect(checkpoints.mcp).toEqual({ robotLoaders: [], added: [], builder: false })
  // The builder loads when asked for; primitives need no mesh loader.
  expect(checkpoints.primitives).toEqual({ robotLoaders: [], added: [], builder: true })
  // A description naming an STL brings in the STL loader and no other.
  expect(checkpoints.stl).toEqual({
    robotLoaders: ['STLLoader.js'],
    added: ['STLLoader.js'],
    builder: true,
    failed: 1,
  })
}, 120_000)
