import { delegate, recommendDraft, recordProgress, reviewDeliverable, submitDeliverable } from './assignment.mjs'
import { companyContext, roles } from './roles.mjs'

export async function runStage(assignment, { generate, strategy = '', officeWork = [], knowledge, now = () => new Date().toISOString() }) {
  const { brief, evidence, delegation, deliverable, history } = assignment
  const context = { brief, evidence, delegation, history: history.slice(-4).map(({ by, action, note, reasons }) => ({ by, action, note: note?.slice(0, 650), reasons: reasons?.slice(0, 650) })) }
  const ask = (role, instruction, input) => generate({
    role,
    companyContext,
    job: roles[role],
    instruction,
    input: { ...input, strategy, officeWork, knowledge },
  })

  switch (assignment.status) {
    case 'queued': {
      const plan = await ask('omar',
        'Choose Sarah, Daniel or Ahmed. Return specialist (lowercase role ID), instructions and testable criteria. Set out planSteps in order, from the first action to a deliverable ready for review. Return goal naming the strategic outcome. Tie the plan to the company strategy and explain how the lead will know it is complete. If another discipline is needed, return consultations with a different specialist role and a specific, non-overlapping question for each. The lead integrates their replies. Make a practical proposal from available evidence.',
        { ...context, strategy })
      return delegate(assignment, { ...plan, at: now() })
    }
    case 'in_progress':
    case 'assigned':
    case 'revision_requested': {
      const by = delegation.specialist
      const contributions = assignment.contributions ?? []
      const needed = delegation.consultations?.find(request => !contributions.some(item => item.role === request.role))
      if (needed) {
        const output = await ask(needed.role, 'Answer the lead’s specific consultation question within your remit. Provide useful input and any assumptions. Return content. The lead owns the final draft.', {
          ...context, lead: by, question: needed.question, contributions,
        })
        if (typeof output.content !== 'string' || !output.content.trim() || output.content.length > 4000) throw new Error('Invalid contribution.')
        const item = { ...needed, content: output.content.trim() }
        return { ...assignment, contributions: [...contributions, item], history: [...history, { by: needed.role, action: 'advised_lead', note: item.content, at: now() }] }
      }
      const ownerFeedback = history.findLast(event => event.by === 'owner' && event.action === 'requested_revision' &&
        event.version === deliverable?.version)
      const result = await ask(by,
        'Do the assigned work using the supplied evidence. Return content for a usable internal deliverable, or blocker if missing evidence prevents meaningful work. Integrate the recorded contributions and address the most recent feedback. Cite your evidence and label assumptions.',
        { ...context, deliverable, contributions, feedback: ownerFeedback?.note ?? assignment.review?.reasons })
      if (result.blocker) {
        return recordProgress(assignment, { by, note: result.blocker, blocked: true, at: now() })
      }
      return submitDeliverable(assignment, { by, content: result.content, at: now() })
    }
    case 'awaiting_quality_review': {
      const review = await ask('emma',
        'Independently review the exact submitted internal draft against the brief, evidence, criteria and any owner feedback. Return verdict (PASS, REVISE or BLOCK) and reasons. A pass sends the same draft to Omar for his recommendation before the owner can accept it for internal use.',
        { ...context, deliverable, contributions: assignment.contributions ?? [] })
      return reviewDeliverable(assignment, { ...review, version: deliverable.version, at: now() })
    }
    case 'with_gm': {
      const result = await ask('omar', 'Recommend whether Nabil should accept this version as an internal draft or return it for changes. Use Emma’s independent findings and the exact draft. Keep the recommendation to two plain sentences. Draft acceptance grants no authority to implement or take external action.', {
        brief, deliverable, review: assignment.review, contributions: assignment.contributions ?? [],
      })
      return recommendDraft(assignment, { note: result.content, at: now() })
    }
    default:
      throw new Error('This assignment is waiting for a progress update or an owner decision.')
  }
}
