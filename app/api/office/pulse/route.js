import { after } from 'next/server'
import { timingSafeEqual } from 'node:crypto'
import { continueIfNeeded, runCompany, scheduledRun } from '@/lib/office/company/worker.mjs'
import { officeStore } from '@/lib/office/store.mjs'

export const maxDuration = 300
function authorised(request) {
  const secret = process.env.CRON_SECRET
  const presented = Buffer.from(request.headers.get('authorization') || '')
  const expected = Buffer.from('Bearer ' + secret)
  return Boolean(secret && presented.length === expected.length && timingSafeEqual(presented, expected))
}

export async function POST(request) {
  if (!authorised(request)) return new Response(null, { status: 403 })
  after(async () => continueIfNeeded(await runCompany(officeStore())))
  return new Response(null, { status: 202 })
}

export async function GET(request) {
  if (!authorised(request)) return new Response(null, { status: 403 })
  await continueIfNeeded(await scheduledRun(officeStore()))
  return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } })
}
