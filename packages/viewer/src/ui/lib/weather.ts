import type { PascalI18n } from '@pascal-app/core'
import { Cloud, CloudLightning, CloudRain, CloudSun, Cloudy, Sun } from 'lucide-react'
import type { Weather } from '../../lib/daylight/sky'
import useViewer, { WEATHERS } from '../../store/use-viewer'

export const WEATHER_ICON: Readonly<Record<Weather, typeof Sun>> = {
  clear: Sun,
  fair: CloudSun,
  cloudy: Cloudy,
  overcast: Cloud,
  rain: CloudRain,
  storm: CloudLightning,
}

export function weatherName(i18n: PascalI18n, id: Weather) {
  switch (id) {
    case 'clear':
      return i18n._({ id: 'viewer.daylight.weather.clear', message: 'Clear' })
    case 'fair':
      return i18n._({ id: 'viewer.daylight.weather.fair', message: 'Fair' })
    case 'cloudy':
      return i18n._({ id: 'viewer.daylight.weather.cloudy', message: 'Cloudy' })
    case 'overcast':
      return i18n._({ id: 'viewer.daylight.weather.overcast', message: 'Overcast' })
    case 'rain':
      return i18n._({ id: 'viewer.daylight.weather.rain', message: 'Rain' })
    case 'storm':
      return i18n._({ id: 'viewer.daylight.weather.storm', message: 'Storm' })
  }
}

export const nextWeather = (weather: Weather): Weather =>
  WEATHERS[(WEATHERS.indexOf(weather) + 1) % WEATHERS.length]!

export function cycleWeather() {
  const { weather, setWeather } = useViewer.getState()
  setWeather(nextWeather(weather))
}
