import { expect, test } from 'bun:test'
import { Content, Root } from '@radix-ui/react-dropdown-menu'
import { Children, type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import useViewer from '../../store/use-viewer'
import { DaylightMenu, QualityMenu } from './render-settings-menu'
import { useSkyPanel } from './sky-control'

test('the time menu preserves the existing order, with Dawn first', () => {
  function TimeEntries() {
    const timeMenu = Children.toArray(DaylightMenu({}).props.children)[0] as ReactElement<{
      children: ReactNode
    }>
    const content = Children.toArray(timeMenu.props.children)[1] as ReactElement<{
      children: [ReactNode, ReactNode]
    }>
    return content.props.children[0]
  }
  const panel = useSkyPanel.getState()
  try {
    useSkyPanel.setState({ hosts: 0 })
    const html = renderToStaticMarkup(
      <Root>
        <Content forceMount>
          <TimeEntries />
        </Content>
      </Root>,
    )
    const entries = [...html.matchAll(/role="menuitem"[^>]*>[\s\S]*?<span>([^<]*)<\/span>/g)].map(
      ([, name]) => name,
    )
    // Pins the time entry order before this change, with Dawn prepended.
    expect(entries).toEqual(['Dawn', 'Golden hour', 'Midday', 'Blue hour', 'Night'])
  } finally {
    useSkyPanel.setState(panel, true)
  }
})

test('an unknown time still falls back to Midday in the menu', () => {
  const viewer = useViewer.getState()
  const panel = useSkyPanel.getState()
  try {
    useViewer.setState({ timeOfDay: 'unknown' as never })
    useSkyPanel.setState({ hosts: 0 })
    const html = renderToStaticMarkup(
      <Root>
        <Content forceMount>
          <DaylightMenu />
        </Content>
      </Root>,
    )
    expect(html).toMatch(/>Time of day<\/span><span[^>]*>Midday<\/span>/)
  } finally {
    useViewer.setState(viewer, true)
    useSkyPanel.setState(panel, true)
  }
})

/** The entries of the last submenu of a menu, as it lists them when open. */
function entriesOf(menu: ReactElement<{ children: ReactNode }>) {
  const content = Children.toArray(menu.props.children)[1] as ReactElement<{ children: ReactNode }>
  const html = renderToStaticMarkup(
    <Root>
      <Content forceMount>{content.props.children}</Content>
    </Root>,
  )
  return [...html.matchAll(/role="menuitem"[^>]*>[\s\S]*?<span[^>]*>([^<]*)<\/span>/g)].map(
    ([, name]) => name,
  )
}

test('the quality menu has one Ultra, and no choice of look within it', () => {
  let entries: (string | undefined)[] = []
  function Entries() {
    entries = entriesOf(QualityMenu({}) as ReactElement<{ children: ReactNode }>)
    return null
  }
  renderToStaticMarkup(<Entries />)
  expect(entries).toEqual(['Auto', 'Low', 'Medium', 'High', 'Ultra'])
})

test('the quality menu names the tier auto was detected for, Ultra included', () => {
  const viewer = useViewer.getInitialState()
  const detected = viewer.detectedRenderQuality
  const quality = viewer.renderQuality
  let trigger = ''
  let auto = ''
  function Parts() {
    const [head, content] = Children.toArray(QualityMenu({}).props.children) as ReactElement<{
      children: ReactNode
    }>[]
    trigger = renderToStaticMarkup(<>{head!.props.children}</>)
    auto = renderToStaticMarkup(
      <Root>
        <Content forceMount>{Children.toArray(content!.props.children)[0]}</Content>
      </Root>,
    )
    return null
  }
  try {
    // Static markup reads the store's initial state.
    Object.assign(viewer, { detectedRenderQuality: 'ultra', renderQuality: 'ultra' })
    renderToStaticMarkup(<Parts />)
    expect(trigger).toContain('Auto (Ultra)')
    expect(auto).toContain('Picked for this device: Ultra')
  } finally {
    Object.assign(viewer, { detectedRenderQuality: detected, renderQuality: quality })
  }
})

test('the weather menu lists the same six skies as the panel', () => {
  const panel = useSkyPanel.getState()
  let entries: (string | undefined)[] = []
  function Entries() {
    const menus = Children.toArray(DaylightMenu({}).props.children)
    entries = entriesOf(menus.at(-1) as ReactElement<{ children: ReactNode }>)
    return null
  }
  try {
    useSkyPanel.setState({ hosts: 0 })
    renderToStaticMarkup(<Entries />)
    expect(entries).toEqual(['Clear', 'Fair', 'Cloudy', 'Overcast', 'Rain', 'Storm'])
  } finally {
    useSkyPanel.setState(panel, true)
  }
})
