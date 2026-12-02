import { expect, it, vi } from 'vitest'
import { action } from '../office/company/actions.mjs'
import { readSources } from '../office/company/sources.mjs'
import { changeCompany, managementReview, runCompany } from '../office/company/worker.mjs'

vi.mock('@vercel/kv', () => ({ createClient: vi.fn(), kv: {} }))

// Exercise the worker's normal read/lock/commit interface without paid model or Redis calls.
function memoryStore() {
  let state = { revision: 0, assignments: [], monthlyBudgetCents: 300 }
  let lock
  return {
    get: async () => structuredClone(state),
    set: async (_key, token) => {
      if (lock) return null
      lock = token
      return 'OK'
    },
    eval: async (_script, keys, [token, json]) => {
      if (lock !== token) return 0
      if (keys.length === 2) state = JSON.parse(json)
      lock = null
      return 1
    }
  }
}
const task = (owner, title, dependsOn = []) => ({
  owner,
  title,
  dependsOn,
  outputs: [title],
  permission: 'internal',
  criteria: 'Cite the source',
  deadline: 'Pilot'
})

it('uses the published report across two objectives, preserves QA corrections and reopens dependent work', async () => {
  const store = memoryStore()
  const send = (b) => changeCompany(store, (c) => action(c, { ...b, requestId: crypto.randomUUID() }))
  const report = (await readSources(['sampleReport'])).sampleReport
  const trace = []
  let earlier = []
  let challenged = false
  const run = () =>
    runCompany(store, {
      sources: () => Promise.resolve({ sampleReport: report }),
      reply: async (role, { input }, job) => {
        trace.push({ role, stage: job.stage, input })
        if (job.stage === 'intake')
          return {
            kind: 'objective',
            summary: job.text,
            evidenceRefs: ['Report basis'],
            priorOutputs: earlier,
            tasks: earlier.length
              ? [task('sarah', 'Check claim'), task('ahmed', 'Assess implementation', [1])]
              : [task('daniel', 'Check report')]
          }
        if (job.stage === 'produce')
          return {
            items: [{ body: job.feedback || 'Evidence from ' + report.project + ' · ' + report.generatedAt }]
          }
        if (!challenged && role === 'emma' && job.agent === 'sarah') {
          challenged = true
          return { verdict: 'REVISE', reason: 'State the source date explicitly.' }
        }
        return { verdict: 'PASS', reason: role === 'emma' ? 'Source checked.' : 'Ready for owner decision.' }
      }
    })
  const decide = async (gate) => {
    const state = await store.get()
    const output = state.company.outputs.find((o) => o.gate === gate && o.status === 'Awaiting my approval')
    await send({ action: 'decision', decision: 'approve', ids: [output.id] })
  }
  await send({ action: 'evidence', source: 'Report basis', fact: report.generatedAt })
  for (const goal of ['Check a report assumption', 'Assess a related customer claim']) {
    await send({ action: 'message', text: goal })
    await run()
    await decide('plan')
    await run()
    await decide('result')
    if (!earlier.length) earlier = [(await store.get()).company.outputs.find((o) => o.author === 'daniel').id]
  }
  expect((await store.get()).company.objectives.map((o) => o.status)).toEqual(['Accepted', 'Accepted'])
  const technical = trace.find((t) => t.role === 'ahmed')
  expect(technical.input.reviewedResults.map((o) => o.author)).toEqual(['daniel', 'sarah'])
  expect(technical.input.reviewedResults.at(-1).body).toBe('State the source date explicitly.')
  expect(new Set(trace.map((t) => t.role)).size).toBe(5)
  await send({ action: 'evidence', source: 'Report basis', fact: 'Revised source date' })
  expect((await store.get()).company.objectives.map((o) => o.status)).toEqual(['Replanning', 'Replanning'])
  expect((await store.get()).company.jobs.filter((j) => j.stage === 'intake')).toHaveLength(2)
})

it('schedules one strategic review per week within the office allowance', async () => {
  const store = memoryStore()
  const check = (stamp) => changeCompany(store, (c) => managementReview(c, stamp))
  await check('2026-12-01T07:00:00Z')
  await check('2026-12-02T07:00:00Z')
  expect((await store.get()).company.jobs).toHaveLength(1)
  await changeCompany(store, (c) => {
    c.jobs[0].stage = 'done'
    c.monthlyCents = 0
  })
  await check('2026-12-09T07:00:00Z')
  expect((await store.get()).company.jobs).toHaveLength(1)
})
