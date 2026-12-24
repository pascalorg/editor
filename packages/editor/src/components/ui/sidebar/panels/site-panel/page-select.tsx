import { usePascalI18n } from '@pascal-app/core'

export function PageSelect({
  page,
  last,
  onChange,
}: {
  page: number
  last: number
  onChange: (page: number) => void
}) {
  const i18n = usePascalI18n()
  return (
    <select
      aria-label={i18n._({ id: 'editor.objects.page', message: 'Page' })}
      className="w-14 rounded border border-border bg-background px-1 text-center text-foreground"
      value={page}
      onChange={(event) => onChange(Number(event.currentTarget.value))}
    >
      {Array.from({ length: last + 1 }, (_, index) => (
        <option key={index} value={index}>
          {index + 1}
        </option>
      ))}
    </select>
  )
}
