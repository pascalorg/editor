import { mock } from 'bun:test'

// Radix decides once, when it is first imported, whether there is a DOM, and its effects throw when
// there was none. Tests open their window after that import, so here it is asked every time.
mock.module('@radix-ui/utils/can-use-dom', () => ({
  get canUseDOM() {
    return typeof window !== 'undefined' && !!window.document?.createElement
  },
}))
