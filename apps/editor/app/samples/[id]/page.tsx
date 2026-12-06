import { notFound } from 'next/navigation'
import { SampleClient } from './sample-client'

export const dynamic = 'force-dynamic'

const SAMPLE_IDS = new Set(['rack-hall', 'colosseum-arc'])

/**
 * `/samples/<id>`, development only: saves one of the general element's proof fragments
 * (`rack-hall`, `colosseum-arc`) as a new project and opens it, so the element can be
 * checked in the app with the same scene the benches measure.
 */
export default async function SamplePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  if (process.env.NODE_ENV === 'production' || !SAMPLE_IDS.has(id)) notFound()
  return <SampleClient id={id as 'rack-hall' | 'colosseum-arc'} />
}
