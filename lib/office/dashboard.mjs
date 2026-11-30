import { roles } from './roles.mjs'

export const strategyStageNames = {
  suggested: 'Proposed follow-up', scoping: 'With Omar', consulting: 'Team consultation', proposing: 'Preparing strategy',
  checking_strategy: 'Emma is reviewing', strategy_decision: 'Internal plan ready for approval', strategy_blocked: 'Evidence needed',
  monitoring: 'Internal draft review open', draft_review_closed: 'Internal draft review closed',
  filed: 'Historical filing', rejected: 'Declined',
}

export const pendingPermission = task => Boolean(task.approved?.permissions?.some((_,i)=>!task.clearances?.[i]))
export const needsDecision = task => ['strategy_decision','awaiting_owner_review'].includes(task.status) || pendingPermission(task)
export const archivedDraft = task => ['completed', 'draft_accepted'].includes(task.status)
export const finished = task => archivedDraft(task) || ['filed','draft_review_closed','rejected'].includes(task.status)
export const blocked = task => Boolean(task.pause) || ['blocked','quality_blocked','strategy_blocked'].includes(task.status)

export const stages = [
  { label: 'Shape the plan', accountable: 'Omar', responsible: 'Omar', consulted: 'Relevant specialists', informed: 'Nabil' },
  { label: 'Prepare the work', accountable: 'Omar', responsible: 'Assignment lead', consulted: 'Named contributors', informed: 'Emma' },
  { label: 'Check the draft', accountable: 'Emma', responsible: 'Emma', consulted: 'Assignment lead', informed: 'Omar and Nabil' },
  { label: 'Recommend a decision', accountable: 'Omar', responsible: 'Omar', consulted: 'Emma', informed: 'Nabil' },
  { label: 'Accept the draft or request changes', accountable: 'Nabil', responsible: 'Nabil', consulted: 'Omar and Emma', informed: 'Assignment lead' },
]

export function archivedDraftLabel(task) {
  if (task.status === 'draft_accepted') return 'Draft accepted for internal use'
  const action = task.history.findLast(event => event.action === 'filed' || event.action === 'accepted')?.action
  if (action === 'filed') return 'Previously auto-filed'
  if (action === 'accepted') return 'Historical owner acceptance'
  return 'Historical work record'
}

export function nextStep(task) {
  const lead = roles[task.delegation?.specialist]?.name ?? 'The lead'
  if (task.pause) return task.pause
  if (pendingPermission(task)) return 'Separate permission requested.'
  if (strategyStageNames[task.status]) return strategyStageNames[task.status]
  if (archivedDraft(task)) return archivedDraftLabel(task) + '.'
  const consult = task.delegation?.consultations?.find(item => !task.contributions?.some(done => done.role === item.role))
  switch (task.status) {
    case 'queued': return 'Omar sets the plan and appoints a lead.'
    case 'assigned':
    case 'in_progress': return consult ? roles[consult.role].name + ' advises ' + lead + '.' : lead + ' prepares the draft.'
    case 'revision_requested': return lead + ' revises the draft using the feedback.'
    case 'awaiting_quality_review': return 'Emma checks the submitted version.'
    case 'with_gm': return 'Omar prepares his recommendation.'
    case 'awaiting_owner_review': return 'Your decision is needed on the internal draft.'
    default: return task.review?.reasons || task.history.at(-1)?.note || 'Further information is needed.'
  }
}

export function officeBriefing(state) {
  const tasks = state.assignments
  const mostRecent = items => [...items].sort((a,b) => String(b.history.at(-1)?.at).localeCompare(String(a.history.at(-1)?.at)))[0]
  const groups = [
    ['Decision', mostRecent(tasks.filter(needsDecision)), 'Nothing is waiting for your decision.'],
    ['Held up', mostRecent(tasks.filter(blocked)), 'No blockers recorded.'],
    ['In progress', mostRecent(tasks.filter(t => !finished(t) && !blocked(t) && !needsDecision(t))), 'No work currently in progress.'],
    ['Latest review record', mostRecent(tasks.filter(t => archivedDraft(t) || ['filed', 'draft_review_closed'].includes(t.status))), 'No closed draft reviews recorded yet.'],
  ]
  const lines = groups.map(([label, task, empty]) => label + ' — ' + (task ? task.brief + ' ' + nextStep(task) : empty))
  return { content: lines.join('\n\n'), spokenSummary: lines.join(' '), relatedAssignments: groups.flatMap(([,task]) => task ? [task.id] : []) }
}
