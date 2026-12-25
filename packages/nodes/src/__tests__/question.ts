import { useFloorplanMode } from '@pascal-app/editor'
import { act } from '@react-three/test-renderer'

/** The question that is up has been on screen: only then is it answered. */
export const drawn = () =>
  useFloorplanMode.setState(({ notice }) => ({ drawnNotice: notice?.id ?? null }))

/** Presses the button of the question. */
export const yes = async () => {
  drawn()
  const { answer } = useFloorplanMode.getState().notice!
  await act(async () => answer!.run())
}
