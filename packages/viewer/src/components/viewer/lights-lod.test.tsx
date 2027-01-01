import { expect, test } from 'bun:test'
import { act, create } from '@react-three/test-renderer'
import { Box3, Matrix4, OrthographicCamera, Vector3 } from 'three'
import { setKeyLightDirectionOverride } from '../../lib/key-light-override'
import { boundsInView, needsVisualScan, projectedLevel } from '../../lib/visual-lod'
import { lodShadow } from '../../lib/visual-lod-shadow'
import useViewer from '../../store/use-viewer'
import { Lights } from './lights'

test('a stationary camera keeps detail only for offscreen objects that can shadow the view', async () => {
  const previous = useViewer.getState()
  useViewer.setState({ shadows: true })
  const camera = new OrthographicCamera(-256, 256, 256, -256, 0.01, 30)
  camera.zoom = 160
  camera.position.set(0, 6, 0)
  camera.up.set(0, 0, -1)
  camera.lookAt(0, 0, 0)
  camera.updateMatrixWorld()
  const bounds = new Box3(new Vector3(-0.69, 0, -0.69), new Vector3(0.69, 0.76, 0.69))
  const pose = new Matrix4().makeTranslation(-2.35, 0, 0)
  const tier = () => projectedLevel(bounds, pose, camera, 512, 2)
  const renderer = await create(<Lights />, { camera, width: 512, height: 512 })
  try {
    expect(boundsInView(bounds, pose, camera)).toBe(false)
    setKeyLightDirectionOverride([-9, 3, 0])
    await renderer.advanceFrames(1, 0.016)
    expect(tier()).toBe(0)
    expect(needsVisualScan(bounds, pose, camera)).toBe(true)
    const shadow = lodShadow(camera)
    await renderer.advanceFrames(1, 0.016)
    expect(lodShadow(camera)).toBe(shadow)
    pose.makeTranslation(-4, 0, 0)
    expect(tier()).toBe(0)
    pose.makeTranslation(-4, 0, 5)
    expect(tier()).toBe(2)
    pose.makeTranslation(-2.35, 0, 0)
    setKeyLightDirectionOverride([9, 3, 0])
    await renderer.advanceFrames(1, 0.016)
    expect(tier()).toBe(2)
    expect(needsVisualScan(bounds, pose, camera)).toBe(false)
    expect(lodShadow(camera)).not.toBe(shadow)
    setKeyLightDirectionOverride([-9, 3, 0])
    await renderer.advanceFrames(1, 0.016)
    expect(tier()).toBe(0)
    await act(async () => useViewer.setState({ shadows: false }))
    await renderer.advanceFrames(1, 0.016)
    expect(tier()).toBe(2)
    await act(async () => useViewer.setState({ shadows: true }))
    await renderer.advanceFrames(1, 0.016)
    expect(tier()).toBe(0)
  } finally {
    await renderer.unmount()
    setKeyLightDirectionOverride(null)
    useViewer.setState(previous, true)
  }
  expect(tier()).toBe(2)
})
