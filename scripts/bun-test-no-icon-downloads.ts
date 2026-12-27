import { _api } from '@iconify/react'

// An icon that arrives after its test has closed the window draws into nothing, and the run fails
// between tests. Tests ask for no icons over the network: none is prepared, so none is sent.
_api?.setAPIModule('', { prepare: () => [], send: () => {} })
