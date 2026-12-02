import { describe, it, expect, vi } from 'vitest'
import { company, daily, clientState, job } from '../office/company/records.mjs'
import { action } from '../office/company/actions.mjs'
import { applyResult, claim, statusLine } from '../office/company/work.mjs'
import { agentStep } from '../office/company/agents.mjs'
vi.mock('@vercel/kv', () => ({ createClient: vi.fn(), kv: {} }))
const make = () => company({ assignments: [], monthlyBudgetCents: 300 })
const send = (c, text, key = text) => action(c, { action: 'message', text, requestId: key })
const allocation = (title, owner) => ({
  kind: 'objective',
  summary: title,
  priority: 'normal',
  tasks: [
    {
      owner,
      title,
      titles: [title],
      outputs: [title],
      deadline: 'Today',
      criteria: 'A complete document',
      permission: 'publish',
      scope: 'Company page'
    }
  ]
})
const pass = (c, j) => applyResult(c, j, { verdict: 'PASS', reason: 'Evidence verified.' }, {})
function approveGate(c, j) {
  pass(c, j)
  expect(j.stage).toBe('endorse')
  pass(c, j)
  const output = c.outputs.at(-1)
  action(c, { action: 'decision', decision: 'approve', ids: [output.id], requestId: output.id })
}
describe('the GM’s portfolio', () => {
  it('runs independent objectives in parallel only after each plan is reviewed and approved', () => {
    const c = make()
    for (const [title, owner] of [
      ['First brief', 'sarah'],
      ['Second brief', 'daniel']
    ]) {
      send(c, title)
      applyResult(c, c.jobs.at(-1), allocation(title, owner), {})
      const gate = c.jobs.at(-1)
      expect(c.jobs.some((j) => j.stage === 'produce' && j.objective === gate.objective)).toBe(false)
      approveGate(c, gate)
    }
    expect(claim(c).map((j) => j.agent)).toEqual(['sarah', 'daniel'])
    expect(claim(c)).toHaveLength(0)
  })
  it('returns only reviewed bodies, pins decisions to versions and checks edits again', async () => {
    const c = make()
    send(c, 'Prepare a post')
    applyResult(c, c.jobs[0], allocation('Post', 'sarah'), {})
    approveGate(c, c.jobs.at(-1))
    const t = c.jobs.find((j) => j.stage === 'produce' && !j.summary)
    applyResult(c, t, { items: [{ body: 'A usable project note.' }] }, {})
    expect(JSON.stringify(clientState({ company: c }))).not.toContain('A usable project note.')
    pass(c, t)
    const summary = c.jobs.find((j) => j.summary)
    applyResult(c, summary, { items: [{ body: 'One draft is ready for review.' }] }, {})
    approveGate(c, summary)
    const out = c.outputs.find((o) => o.jobId === t.id)
    action(c, { action: 'decision', requestId: 'edit1', decision: 'edit', ids: [out.id], text: 'Revised draft' })
    expect(out.status).toBe('Draft')
    expect(() =>
      action(c, { action: 'decision', requestId: 'stale', decision: 'approve', ids: [out.id] })
    ).toThrow('changed')
    const edit = c.jobs.at(-1)
    applyResult(c, edit, { verdict: 'PASS', reason: 'Rechecked edit.' }, {})
    expect(edit.stage).toBe('endorse')
    pass(c, edit)
    const revised = c.outputs.at(-1)
    expect(revised.version).toBe(2)
    action(c, { action: 'decision', requestId: 'approve2', decision: 'approve', ids: [revised.id] })
    expect(revised.status).toBe('Approved')
    expect(revised.decision.scope).toBe('Company page')
  })
  it('guards identity even if the reviewer incorrectly passes and never inserts unreviewed material', async () => {
    const c = make()
    vi.stubEnv('OFFICE_OWNER_EMAIL', 'alexa.sample12@example.invalid')
    const j = job(c, 'o', 'qa', 'sarah', 'Post', {
      drafts: [{ title: 'Private project', body: 'Contact Alexa for details.' }]
    })
    expect((await agentStep(c, j, async () => ({ verdict: 'PASS', reason: 'OK' }), {})).verdict).toBe('REVISE')
  })
  it('records one visible failure, honours its reset, preserves successful work and suppresses duplicate messages', () => {
    const c = make()
    send(c, 'New work')
    send(c, 'New work')
    daily(c)
    daily(c)
    expect(c.messages.filter((m) => m.type === 'daily')).toHaveLength(1)
    expect(c.jobs).toHaveLength(1)
    const j = c.jobs[0],
      time = Date.now()
    statusLine(
      c,
      j,
      { message: 'Allowance reached', budget: true, resume: new Date(time + 80000).toISOString() },
      time
    )
    statusLine(
      c,
      j,
      { message: 'Allowance reached', budget: true, resume: new Date(time + 80000).toISOString() },
      time
    )
    expect(claim(c, time)).toHaveLength(0)
    expect(claim(c, time + 80001)).toHaveLength(1)
    expect(c.messages.filter((m) => m.failure)).toHaveLength(1)
  })
  it('retains legacy reviewed work without starting or publishing old assignments', () => {
    const c = company({
      assignments: [
        {
          id: 'old',
          brief: 'Old plan',
          review: { version: 1, verdict: 'PASS', reasons: 'OK' },
          deliverable: { version: 1, content: 'Filed text' },
          history: [{ at: '2025-01-01' }]
        }
      ]
    })
    expect(c.outputs[0].body).toBe('Filed text')
    expect(c.objectives[0].status).toBe('historical')
    expect(c.jobs).toHaveLength(0)
  })
})

it('keeps a clarification attached to the original objective when unrelated work arrives', () => {
  const c = make()
  send(c, 'Assess the other report')
  applyResult(c, c.jobs[0], { kind: 'clarify', summary: 'Which report should the team assess?' }, {})
  const pending = c.questions[0]
  send(c, 'Draft the visitor guide')
  applyResult(c, c.jobs.at(-1), allocation('Visitor guide', 'daniel'), {})
  expect(c.objectives[0].brief).toBe('Draft the visitor guide')
  expect(c.questions[0].id).toBe(pending.id)
  send(c, 'The handover report')
  applyResult(c, c.jobs.at(-1), { ...allocation('Handover assessment', 'ahmed'), answersQuestion: pending.id }, {})
  expect(c.objectives[1].brief).toContain('Assess the other report')
  expect(c.questions).toEqual([])
})

it('replaces a conflicting target without cancelling unrelated work or losing the previous result', () => {
  const c = make()
  for (const name of ['Earlier target', 'Unrelated objective']) {
    send(c, name)
    applyResult(c, c.jobs.at(-1), allocation(name, 'sarah'), {})
  }
  const [old, other] = c.objectives
  c.outputs.push({ id: 'saved', body: 'Earlier copy', objective: old.id, status: 'Awaiting my approval' })
  send(c, 'Use the latest target instead')
  applyResult(c, c.jobs.at(-1), { ...allocation('Updated target', 'sarah'), kind: 'amend', target: old.id }, {})
  expect(old.status).toBe('superseded')
  expect(other.status).toBe('Reviewing plan')
  expect(c.outputs[0]).toMatchObject({ body: 'Earlier copy', status: 'Draft' })
})

it('delivers full reviewed evidence to a dependent specialist and requires separate result acceptance', async () => {
  const c = make()
  send(c, 'Check a claim against the report')
  const plan = allocation('Report finding', 'daniel')
  plan.tasks.push({ ...allocation('Assess claim', 'sarah').tasks[0], dependsOn: [1] })
  applyResult(c, c.jobs[0], plan, {})
  approveGate(c, c.jobs.at(-1))
  const [first, dependent, summary] = c.jobs.slice(-3)
  expect(claim(c).map((j) => j.id)).toEqual([first.id])
  const body = 'Report detail. '.repeat(40) + 'Clarify the base date.'
  applyResult(c, first, { items: [{ body }] }, { report: { source: 'Test report page 2' } })
  pass(c, first)
  expect(claim(c).map((j) => j.id)).toEqual([dependent.id])
  const spy = vi.fn(async () => ({ items: [{ body: 'Verified the base date.' }] }))
  applyResult(c, dependent, await agentStep(c, dependent, spy, {}), {})
  expect(spy.mock.calls[0][1].input.reviewedResults[0]).toMatchObject({
    body,
    version: 1,
    sources: ['Test report page 2']
  })
  pass(c, dependent)
  applyResult(c, summary, { items: [{ body: 'Claim corrected.' }] }, {})
  pass(c, summary)
  pass(c, summary)
  expect(c.objectives[0].status).toBe('Awaiting result acceptance')
  const result = c.outputs.at(-1)
  action(c, { action: 'decision', decision: 'reject', ids: [result.id], requestId: 'reject-result' })
  expect(c.objectives[0].status).toBe('Declined')
  expect(c.outputs.some((o) => o.status === 'Awaiting my approval')).toBe(false)
})

it('supersedes a plan and blocks stale approval when a cited reference changes', () => {
  const c = make()
  const evidence = { action: 'evidence', source: 'Project report page 2', fact: 'Original extract' }
  action(c, { ...evidence, requestId: 'source1' })
  send(c, 'Check report')
  applyResult(c, c.jobs.at(-1), allocation('Check report', 'daniel'), {})
  const gate = c.jobs.at(-1)
  pass(c, gate)
  pass(c, gate)
  const old = c.outputs.at(-1)
  action(c, { ...evidence, fact: 'Corrected extract', requestId: 'source2' })
  expect(() => action(c, { action: 'decision', decision: 'approve', ids: [old.id], requestId: 'stale' })).toThrow()
  expect(c.jobs.at(-1).feedback).toContain('Project report page 2')
})

it('pauses an interrupted call for charge reconciliation before retry', () => {
  const c = make()
  send(c, 'Interrupted work')
  const [started] = claim(c, 1000)
  expect(claim(c, started.lease.until + 1)).toEqual([])
  expect(c.jobs[0].reservation).toBe(started.lease.token)
  expect(() => action(c, { action: 'retry', jobId: started.id, requestId: 'retry' })).toThrow()
})
