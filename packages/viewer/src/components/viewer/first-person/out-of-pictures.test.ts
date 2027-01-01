import { expect, test } from 'bun:test'
import { emitter } from '@pascal-app/core'
import { Group } from 'three'
import { keepOutOfPictures } from './out-of-pictures'

const before = () => emitter.emit('thumbnail:before-capture', undefined)
const after = () => emitter.emit('thumbnail:after-capture', undefined)

test('what only its owner sees is out of a picture, and back as it was after it', () => {
  const [shown, unseen] = [new Group(), new Group()]
  unseen.visible = false
  let posed = 0
  const stop = keepOutOfPictures([shown, unseen], () => void posed++)
  const seen = () => [shown.visible, unseen.visible]

  before()
  expect(seen()).toEqual([false, false])
  // A picture in tiles is set up more than once.
  before()
  after()
  expect(seen()).toEqual([true, false])
  expect(posed).toBe(2)

  before()
  stop()
  expect(seen()).toEqual([true, false])
  before()
  expect(seen()).toEqual([true, false])
})
