import { Volume2, VolumeX } from 'lucide-react'
import { Button } from '@pascal-app/viewer/ui'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '../../../../../components/ui/primitives/dialog'
import { SliderControl } from '../../../controls/slider-control'
import { useAudioSettings as useAudio } from '@pascal-app/viewer/sfx'

export function AudioSettingsDialog() {
  const {
    masterVolume,
    sfxVolume,
    radioVolume,
    muted,
    setMasterVolume,
    setSfxVolume,
    setRadioVolume,
    toggleMute,
  } = useAudio()

  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button className="w-full justify-start gap-2" variant="outline">
          {muted ? <VolumeX className="size-4" /> : <Volume2 className="size-4" />}
          Audio settings
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-[425px]">
        <DialogHeader>
          <DialogTitle>Audio settings</DialogTitle>
          <DialogDescription>
            Volume levels apply to every tab. Muting applies to this tab only.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3 py-4">
          <SliderControl
            label="Master volume"
            max={100}
            min={0}
            onChange={setMasterVolume}
            precision={0}
            restoreOnCommit={false}
            step={1}
            unit="%"
            value={masterVolume}
          />
          <SliderControl
            label="Radio volume"
            max={100}
            min={0}
            onChange={setRadioVolume}
            precision={0}
            restoreOnCommit={false}
            step={1}
            unit="%"
            value={radioVolume}
          />
          <SliderControl
            label="Sound effects"
            max={100}
            min={0}
            onChange={setSfxVolume}
            precision={0}
            restoreOnCommit={false}
            step={1}
            unit="%"
            value={sfxVolume}
          />

          {/* Mute Toggle */}
          <div className="border-t pt-4">
            <Button
              className="w-full justify-start gap-2"
              onClick={toggleMute}
              variant={muted ? 'default' : 'outline'}
            >
              {muted ? <VolumeX className="size-4" /> : <Volume2 className="size-4" />}
              {muted ? 'Unmute this tab' : 'Mute this tab'}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}
