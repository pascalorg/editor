import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { FloorplanCompassButton } from './floorplan-compass-button'

describe('FloorplanCompassButton', () => {
  test('turns the needle by the view rotation and the site north together', () => {
    const markup = renderToStaticMarkup(
      <FloorplanCompassButton
        northRotationDeg={30}
        onAlignNorth={() => {}}
        siteNorthRotation={Math.PI / 2}
      />,
    )

    expect(markup).toContain('transform:rotate(30deg)')
    expect(markup).toContain('transform="rotate(90 24 24)"')
  })

  test('keeps plan up as north when the site sets none', () => {
    const markup = renderToStaticMarkup(
      <FloorplanCompassButton northRotationDeg={0} onAlignNorth={() => {}} />,
    )

    expect(markup).toContain('transform="rotate(0 24 24)"')
  })
})
