import { readOffice, updateOffice } from '../store.mjs'
import { company, daily, job, now } from './records.mjs'
import { agentStep } from './agents.mjs'
import { available, applyResult, claim, statusLine } from './work.mjs'
import { paidReply } from './allowance.mjs'
import { readSources } from './sources.mjs'

export async function changeCompany(store, change) {
  for (let i = 0; ; i++) {
    try {
      return await updateOffice(store, null, (state) => {
        const c = company(state)
        change(c)
        return { ...state, company: c }
      })
    } catch (e) {
      if (e.status !== 409 || i >= 12) throw e
      await new Promise((r) => setTimeout(r, 40 + i * 25))
    }
  }
}
export async function runCompany(
  store,
  { reply = (r, q, j) => paidReply(store, r, q, j), sources = readSources, clock = Date.now } = {}
) {
  const start = clock()
  const perform = async (snapshot, j) => {
    async function commit(fn) {
      await changeCompany(store, (c) => {
        const live = c.jobs.find((t) => t.id === j.id)
        if (live?.lease?.token === j.lease.token) fn(c, live)
      })
    }
    try {
      const evidence =
        j.stage === 'produce' || j.stage === 'intake' ? await sources(snapshot.agents[j.agent].tools) : {}
      const output = await agentStep(snapshot, j, (role, request) => reply(role, request, j), evidence)
      await commit((c, live) => {
        if (live.stage === 'intake') live.sources = evidence
        applyResult(c, live, output, evidence)
      })
    } catch (e) {
      await commit((c, live) => statusLine(c, live, e))
    }
  }
  while (clock() - start < 200000) {
    const state = await readOffice(store)
    if (!state.company || !available(company(state)).length) return
    let batch = []
    const saved = await changeCompany(store, (c) => {
      batch = claim(c)
    })
    if (!batch.length) return
    await Promise.all(batch.map((j) => perform(saved.company, j)))
  }
  const state = await readOffice(store)
  return Boolean(state.company && available(company(state)).length)
}
export function managementReview(c, stamp = now()) {
  daily(c, stamp)
  c.lastPulse = stamp
  if (!c.monthlyCents || (c.lastStrategy && Date.parse(stamp) - Date.parse(c.lastStrategy) < 7 * 86400000)) return
  if (c.jobs.some((j) => j.strategy && !['done', 'cancelled'].includes(j.stage))) return
  c.lastStrategy = stamp
  job(c, null, 'intake', 'omar', 'Weekly management review', {
    strategy: true,
    text: 'Review evidence, performance, outstanding decisions and trade-offs. Propose one material improvement with value, cost, risk and a success measure. If evidence supports no new action, explain why. Do not duplicate existing objectives.'
  })
}

export async function scheduledRun(store) {
  const state = await readOffice(store)
  if (!state.company) return
  await changeCompany(store, (c) => managementReview(c))
  return runCompany(store)
}

// Use the immutable deployment address so a preview always resumes on the same build.
export async function continueIfNeeded(moreWork) {
  const host = process.env.VERCEL_URL
  const secret = process.env.CRON_SECRET
  if (!moreWork || !secret || !host || !/^[a-z0-9-]+\.vercel\.app$/i.test(host)) return
  const headers = { authorization: 'Bearer ' + secret }
  const bypass = process.env.VERCEL_AUTOMATION_BYPASS_SECRET
  if (bypass) headers['x-vercel-protection-bypass'] = bypass
  try {
    const response = await fetch('https://' + host + '/api/office/pulse', {
      method: 'POST',
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(5000)
    })
    if (!response.ok) console.warn('[office] Continuation delayed until next scheduled check.')
  } catch {
    console.warn('[office] Continuation delayed until next scheduled check.')
  }
}
