import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createClient } from '@vercel/kv'
import { verifyAccessCode } from '../cookieAuth.js'
import { authOpen, getSessionUser } from '../auth.js'
import { isOfficeOwner } from '../office/access.js'
import { draftRoundLimitPause, externalPermissionScope, internalDraftScope, internalPlanScope } from '../office/assignment.mjs'
import { manageAssignment } from '../office/manage.mjs'
import { archivedDraftLabel, finished, needsDecision, nextStep } from '../office/dashboard.mjs'
import { GET, POST } from '../../app/api/office/route.js'

vi.mock('@vercel/kv', () => ({ createClient: vi.fn() }))

vi.mock('../auth.js', () => ({ authOpen: vi.fn(() => false), getSessionUser: vi.fn() }))

vi.mock('../cookieAuth.js', () => ({ verifyAccessCode: vi.fn() }))
vi.mock('../office/provider.mjs', () => ({ officeProviderConfigured: () => false }))

const url = 'https://preview.example/api/office'
const read = async () => (await GET(new Request(url))).json()
const post = body => POST(new Request(url, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
}))

function connectStore(state) {
  vi.stubEnv('OFFICE_OWNER_EMAIL', 'owner@example.com')
  vi.stubEnv('OFFICE_KV_REST_API_URL', 'https://storage.example')
  vi.stubEnv('OFFICE_KV_REST_API_TOKEN', 'test-token')
  vi.mocked(getSessionUser).mockResolvedValue({ email: 'owner@example.com' })
  const values = new Map([['projento:office:v1:state', state]])
  const store = {
    get: async key => values.get(key),
    set: async (key, value, { nx }) => {
      if (nx && values.has(key)) return null
      values.set(key, value)
      return 'OK'
    },
    eval: async (_, [lock, key], [token, json]) => {
      if (values.get(lock) !== token) return 0
      if (key) values.set(key, JSON.parse(json))
      values.delete(lock)
      return 1
    },
  }
  vi.mocked(createClient).mockReturnValue(store)
  return store
}

beforeEach(() => {
  vi.stubEnv('ADMIN_CODE', 'test-admin')
  vi.mocked(verifyAccessCode).mockResolvedValue(true)
})
afterEach(() => {
  vi.resetAllMocks()
  vi.unstubAllEnvs()
})

describe('owner-only office', () => {
  it('requires the designated owner account', async () => {
    vi.stubEnv('OFFICE_OWNER_EMAIL', 'owner@example.com')
    const request = new Request('https://preview.example/office', { headers: { cookie: 'estate_admin=signed-token' } })
    vi.mocked(getSessionUser).mockResolvedValue(null)
    expect(await isOfficeOwner(request)).toBe(false)
    vi.mocked(getSessionUser).mockResolvedValue({ email: 'owner@example.com' })
    expect(await isOfficeOwner(request)).toBe(true)
    vi.mocked(verifyAccessCode).mockResolvedValue(false)
    expect(await isOfficeOwner(request)).toBe(false)
    vi.mocked(verifyAccessCode).mockResolvedValue(true)
    vi.mocked(getSessionUser).mockResolvedValue({ email: 'other@example.com' })
    expect(await isOfficeOwner(request)).toBe(false)
    vi.mocked(authOpen).mockReturnValue(true)
    expect(await isOfficeOwner(request)).toBe(false)
  })

  it('denies all access when no owner is configured', async () => {
    vi.stubEnv('OFFICE_OWNER_EMAIL', '')
    vi.mocked(getSessionUser).mockResolvedValue({ email: 'owner@example.com' })
    const request = new Request('https://preview.example/api/office')
    expect((await GET(request)).status).toBe(403)
    expect((await POST(request)).status).toBe(403)
  })

  it('rejects cross-site writes before reaching storage', async () => {
    vi.stubEnv('OFFICE_OWNER_EMAIL', 'owner@example.com')
    vi.mocked(getSessionUser).mockResolvedValue({ email: 'owner@example.com' })
    const response = await POST(new Request('https://preview.example/api/office', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'cross-site' },
      body: '{}',
    }))
    expect(response.status).toBe(403)
    expect(response.headers.get('Cache-Control')).toBe('private, no-store')
  })

  it('persists an owner assignment and rejects duplicate submissions with an old revision', async () => {
    connectStore()
    const submit = () => post({ action: 'create', revision: 0, brief: 'Review a sample report.' })
    expect((await submit()).status).toBe(200)
    expect((await submit()).status).toBe(409)
    const response = await GET(new Request(url))
    expect(response.status).toBe(200)
    const office = await response.json()
    expect(office.revision).toBe(1)
    expect(office.assignments).toHaveLength(1)
    expect(office.assignments[0]).toMatchObject({ brief: 'Review a sample report.', kind: 'goal', status: 'scoping' })

    vi.mocked(getSessionUser).mockResolvedValue(null)
    expect((await GET(new Request(url))).status).toBe(403)
  })

})

it('records scoped decisions through the owner API and closes the parent only after the last internal draft', async () => {
  const plan = {
    version: 2, summary: 'Explain the survey gap and check reader understanding.', permissions: ['Publish the note on the website.'],
    objectives: [{ name: 'Clearer assumptions', actions: [
      { brief: 'Draft an evidence note', lead: 'daniel', criteria: 'Identify the outstanding survey.' },
      { brief: 'Draft a reader question', lead: 'sarah', criteria: 'Check comprehension without prompting.' },
    ] }],
  }
  const goal = { id: 'goal', kind: 'goal', status: 'strategy_decision', brief: 'Explain survey gaps', evidence: '',
    proposals: [plan], strategyReview: { version: plan.version, verdict: 'PASS' }, history: [] }
  const previous = { id: 'previous', kind: 'delivery', status: 'completed', brief: 'A pilot draft', history: [{ by: 'omar', action: 'filed' }] }
  const store = connectStore({ revision: 0, maxRounds: 1, assignments: [goal, previous], chats: {}, strategy: '' })
  const approve = { action: 'goal_decide', id: goal.id, revision: 0, decision: 'approve', version: plan.version, scope: internalPlanScope }
  expect((await post({ ...approve, version: 1 })).status).toBe(409)
  expect((await post(approve)).status).toBe(200)

  const [draft, other] = (await read()).assignments
  const generate = vi.fn(async ({ role, input }) => {
    if (role === 'emma') return { verdict: 'PASS', reasons: 'The draft meets the internal criteria.' }
    if (role === 'omar') return { content: 'Accept draft version ' + input.deliverable.version + ' for internal use.' }
    if (input.deliverable) {
      expect(input.feedback).toBe('Name the survey explicitly.')
      return { content: 'Version two identifies the measured condition survey.' }
    }
    return { content: 'First internal draft.' }
  })
  await manageAssignment(store, draft.id, generate)
  let office = await read()
  let current = office.assignments[0]
  expect(current.status).toBe('awaiting_owner_review')
  expect(needsDecision(current)).toBe(true)
  expect(nextStep(current)).toContain('internal draft')
  expect(office.assignments[2].status).toBe('monitoring')

  const decide = (revision, version, values = {}) => post({
    action: 'decide', id: draft.id, scope: internalDraftScope, accepted: true, revision, version, ...values,
  })
  vi.mocked(getSessionUser).mockResolvedValueOnce({ email: 'other@example.com' })
  expect((await decide(office.revision, 1)).status).toBe(403)
  expect((await decide(office.revision, 1, { scope: externalPermissionScope })).status).toBe(409)
  expect((await decide(office.revision, 1, { accepted: false, note: '' })).status).toBe(400)
  const requestChanges = { accepted: false, note: 'Name the survey explicitly.' }
  expect((await decide(office.revision, 1, requestChanges)).status).toBe(200)
  office = await read()
  current = office.assignments[0]
  expect(current).toMatchObject({ status: 'revision_requested', pause: draftRoundLimitPause })
  expect(current.history.at(-1)).toMatchObject({ action: 'requested_revision', version: 1, scope: internalDraftScope, note: requestChanges.note })
  expect(office.assignments[2].status).toBe('monitoring')
  await manageAssignment(store, draft.id, generate)
  expect(generate).toHaveBeenCalledTimes(3)

  expect((await post({ action: 'limits', revision: office.revision, maxRounds: 2, maxScopeCalls: 18, maxTaskCents: 100 })).status).toBe(200)
  await manageAssignment(store, draft.id, generate)
  await manageAssignment(store, other.id, generate)
  office = await read()
  current = office.assignments[0]
  expect(current.status).toBe('awaiting_owner_review')
  expect(current.history.filter(event => ['reviewed', 'recommended'].includes(event.action)).map(event => [event.by, event.version]))
    .toEqual([['emma', 1], ['omar', 1], ['emma', 2], ['omar', 2]])
  expect((await decide(office.revision, 1)).status).toBe(409)
  const results = await Promise.all([decide(office.revision, 2), decide(office.revision, 2)])
  expect(results.map(response => response.status).sort()).toEqual([200, 409])
  office = await read()
  current = office.assignments[0]
  expect(current.status).toBe('draft_accepted')
  expect(current.history.at(-1)).toMatchObject({ action: 'draft_accepted', version: 2, scope: internalDraftScope, by: 'owner' })
  expect((await decide(office.revision, 2)).status).toBe(409)
  expect(office.assignments[2].status).toBe('monitoring')

  expect((await decide(office.revision, 1, { id: other.id })).status).toBe(200)
  office = await read()
  const [, , parent, historical] = office.assignments
  expect(parent.status).toBe('draft_review_closed')
  expect(parent.clearances).toBeUndefined()
  expect(parent.history.at(-1)).toMatchObject({ action: 'draft_review_closed', version: 2, by: 'office' })
  expect(finished(parent)).toBe(true)
  expect(needsDecision(parent)).toBe(true)
  expect(archivedDraftLabel(current)).toBe('Draft accepted for internal use')
  expect(historical).toEqual(previous)
  expect(archivedDraftLabel(historical)).toBe('Previously auto-filed')

  const permission = { action: 'permission', id: parent.id, revision: office.revision,
    index: 0, decision: 'approve', version: 2, scope: externalPermissionScope }
  expect((await post({ ...permission, scope: internalDraftScope })).status).toBe(409)
  expect((await post(permission)).status).toBe(200)
  office = await read()
  expect(office.assignments[2].clearances[0]).toMatchObject({
    note: 'Publish the note on the website.', version: 2, scope: externalPermissionScope, decision: 'approve',
  })
  expect(office.assignments[2].status).toBe('draft_review_closed')
})
