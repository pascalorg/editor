import { expect, test } from 'bun:test'
import { createTerrainField, encodeTerrainField, SiteNode } from '@pascal-app/core'
import { Box3, BoxGeometry, Group, Mesh } from 'three'
import { expandBySiteGround, siteFraming } from './framing'

test('the ground of a site is framed without its horizon, its water and what is hidden', () => {
  const ground = new Mesh(new BoxGeometry(20, 4, 20))
  const horizon = new Mesh(new BoxGeometry(6000, 1, 6000))
  horizon.userData.pascalExport = 'strip'
  const hidden = new Mesh(new BoxGeometry(80, 1, 80))
  hidden.visible = false
  const site = new Group().add(ground, horizon, hidden)
  site.position.set(100, 0, 0)
  const bounds = new Box3()
  expandBySiteGround(bounds, site)
  expect(bounds.min.toArray()).toEqual([90, -2, -10])
  expect(bounds.max.toArray()).toEqual([110, 2, 10])
})

test('a site stands for itself where its ground is sculpted', () => {
  const flat = SiteNode.parse({ type: 'site' })
  const field = createTerrainField({ origin: [-2, -2], cols: 5, rows: 5, spacing: 1 })
  const sculpted = SiteNode.parse({ type: 'site', terrain: encodeTerrainField(field) })
  expect(siteFraming!.stands!(flat)).toBe(false)
  expect(siteFraming!.stands!(sculpted)).toBe(true)
})
