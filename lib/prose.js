/**
 * lib/prose.js
 *
 * Everything to do with the AI prose call, extracted from
 * app/api/generate-report/route.js so it can be driven two ways:
 *
 *   - app/api/reports/[id]/prose/route.js calls PROSE_HALVES entries one at a
 *     time, each bounded by that request's own fresh 60s deadline (Phase 2).
 *   - generate-report's dev fallback (no KV configured) calls
 *     runProseSequential() to reproduce the old single-invocation behaviour.
 *
 * The AI never calculates a number — every figure here comes from the
 * deterministic cost/programme objects passed in.
 */
import { PROSE_MODEL, PROSE_TOOL_NARRATIVE, PROSE_TOOL_RISK, AI_SYSTEM_PROMPT, getAnthropicKey, PROSE_LIMITS, HALF_FIELDS, limitGuidance } from '@/lib/proseSchema'
import { buildUpPromptLines, fastTrackLines, officeSplitLine } from '@/lib/reportShared'
import { areaLabel } from '@/lib/labels'
import { hasSiteContext, isHigherRiskBuilding } from '@/lib/siteContext'
import { isQuestionShown, phasePlan, accessFlags, workWindow, WORK_WINDOW } from '@/lib/questionSets'
import { calcRoi, specShown, standardsList } from '@/lib/reportContent'
import { tokensIn } from '@/lib/procurementCalculator'

// The shape of a submission that is safe to send to a third-party processor:
// enough to reproduce a pipeline crash, with nothing that identifies the project
// or the client. Everything here is a category, a code or a bucket.
//
// Deliberately EXCLUDED, because the full `answers` object used to be attached
// verbatim: project name, postcode, stated budget, target date, and the three
// free-text fields (objective, additional context, custom report instructions).
// Postcode plus project name for a named UK institution is readily
// re-identifiable, and the free-text fields are wherever a colleague will paste
// something confidential. An allowlist is used rather than a denylist so a new
// question added to the questionnaire is private by default.
//
// Shared between generate-report (Phase 1 errors) and the prose route
// (Phase 2 errors) so both scrub the same way before anything reaches Sentry.
export function scrubAnswers(answers = {}) {
  const arr = v => (Array.isArray(v) ? v : v ? [v] : [])
  const gifa = Number(answers.q1_5_size)
  return {
    projectType:       answers.q1_2_projectType,
    storeys:           answers.q1_2_storeys,
    buildingUse:       answers.q1_3_buildingUse,
    buildingAge:       answers.q1_4_buildingAge,
    // Bucketed, not exact: the precise GIFA is a fingerprint, the band is not.
    gifaBand:          !Number.isFinite(gifa) ? 'invalid'
                        : gifa <= 150 ? '<=150' : gifa <= 500 ? '<=500'
                        : gifa <= 1500 ? '<=1500' : gifa <= 3000 ? '<=3000' : '>3000',
    gifaValid:         Number.isFinite(gifa) && gifa > 0,
    interventionLevel: answers.q2_3_interventionLevel,
    specLevel:         answers.q2_4_specLevel,
    scopeItemCount:    arr(answers.q2_2_scopeItems).length,
    scopeItems:        arr(answers.q2_2_scopeItems),   // element codes, not prose
    standards:         arr(answers.q2_5_standards),
    hasStandardsOther: !!answers.q2_5_standardsOther,
    knownIssues:       arr(answers.q3_1_knownIssues),
    surveys:           arr(answers.q3_3_surveys),
    accessConstraints: arr(answers.q3_5_accessConstraints),
    occupation:        answers.q3_6_occupation,
    designStage:       answers.q4_5_designStage,
    phasing:           answers.q4_6_phasing,
    phaseCount:        phasePlan(answers)?.count ?? null,
    funding:           answers.q4_7_funding,
    siteContext:       arr(answers.q3_8_siteContext),
    hasBudget:         !!answers.q4_3_budget,
    hasTargetDate:     !!answers.q4_1_targetDate,
    financialBenefit:  arr(answers.q5_1_financialBenefit),
  }
}

export const PROSE_ORDER = ['narrative', 'risk']

// Per-half minimum viable attempt window, from measured p50s. Below this there
// is no point starting the call — it would just be cancelled part-way and cost
// a wasted attempt. Replaces the old flat MIN_ATTEMPT_MS now that each half is
// checked against its own fresh deadline rather than a shared reserve.
export const PROSE_HALVES = {
  narrative: { tool: PROSE_TOOL_NARRATIVE, maxTokens: 2000, minAttemptMs: 14_000, validate: validateNarrative },
  risk:      { tool: PROSE_TOOL_RISK,      maxTokens: 2200, minAttemptMs: 20_000, validate: validateRiskProcurement },
}

const MAX_ATTEMPTS = 3
// Pause before a retry, multiplied by the attempt number. A dropped connection
// ("fetch failed", "terminated") comes back instantly, so without this the
// retries burn through in a few hundred milliseconds and all hit the same bad
// moment. A short, growing pause costs nothing against the budget and lets a
// transient reset clear.
const RETRY_BACKOFF_MS = 1_500

// One half, retried up to MAX_ATTEMPTS with the previous failure fed back.
// Bounded by `deadline` — an absolute timestamp the caller sets. Each attempt
// re-checks the remaining budget against the half's own minAttemptMs, so this
// naturally stops rather than needing a separate reserve/cap scheme: whichever
// half runs out of runway simply isn't attempted, and the caller's next
// invocation (with a fresh deadline) picks it up.
export async function requestProseHalf(half, prompt, deadline, { onShapeMiss, procurement = null, vatGuard = null } = {}) {
  const { tool, maxTokens, minAttemptMs, validate } = PROSE_HALVES[half]
  const fields = HALF_FIELDS[half]
  // The prompt is the only legitimate source of any figure in the prose, so
  // the set of figures it contains is the allow-list the output is checked
  // against — see assertNoLeakedFigures.
  const allowed = { ...extractFigures(prompt, { allowAnyInteger: true }), counts: extractCounts(prompt) }
  let lastErr
  // A payload that passed every check except the report-shape limits. Kept so
  // a report is never lost to a style rule: if no later attempt does better,
  // it is used (trimmed) instead of failing the half.
  let bestEffort = null
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const budget = deadline - Date.now()
    if (budget < minAttemptMs) break
    const attemptPrompt = attempt === 0
      ? prompt
      : `${prompt}\n\nYOUR PREVIOUS ATTEMPT FAILED VALIDATION: ${lastErr.message}\nCall the tool again with the complete, corrected payload.`
    const startedAt = Date.now()
    try {
      const out = await requestProse(attemptPrompt, budget, tool, maxTokens)
      validate(out)
      assertNoLeakedFigures(out, allowed)
      const problems = [...proseShapeProblems(out, fields), ...procurementNameProblems(out, procurement), ...procurementRepeatProblems(out), ...vatBasisProblems(out, vatGuard)]
      if (problems.length === 0) {
        console.log(`[prose] ${half} ok in ${Date.now() - startedAt}ms (attempt ${attempt + 1}, budget ${budget}ms)`)
        return out
      }
      bestEffort = out
      throw new Error(`Report shape: ${problems.join('; ')}`)
    } catch (e) {
      lastErr = e
      console.warn(`[prose] ${half} attempt ${attempt + 1} failed: ${e.message}`)
      // A request the API refuses outright (a bad key, a malformed request)
      // fails the same way every time: stop rather than pay for, and wait
      // through, the retries.
      if (e.retryable === false) break
      if (attempt < MAX_ATTEMPTS - 1) {
        await new Promise(r => setTimeout(r, RETRY_BACKOFF_MS * (attempt + 1)))
      }
    }
  }
  if (bestEffort) {
    const message = lastErr?.message || 'Report shape miss'
    console.warn(`[prose] ${half} shape miss kept after retries: ${message}`)
    onShapeMiss?.(half, message)
    return trimToLimits(bestEffort, fields)
  }
  throw lastErr || new Error(`${half}: insufficient time budget remaining (${Math.max(0, deadline - Date.now())}ms left, needs ${minAttemptMs}ms)`)
}

// Single API round-trip: forced tool call, schema-validated by the API.
// Streamed (stream: true) so the AbortController is a true wall-clock guard and
// a slow/idle connection can't silently consume the whole budget with no
// progress. The forced tool's arguments arrive as input_json_delta fragments
// which we concatenate and JSON.parse once the stream ends.
async function requestProse(prompt, timeoutMs, tool, maxTokens) {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': getAnthropicKey(),
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: PROSE_MODEL,
        max_tokens: maxTokens,
        temperature: 0.3,
        stream: true,
        system: AI_SYSTEM_PROMPT,
        tools: [tool],
        tool_choice: { type: 'tool', name: tool.name, disable_parallel_tool_use: true },
        messages: [{ role: 'user', content: prompt }],
      }),
      signal: controller.signal,
    })
    if (!res.ok) {
      const err = await res.json().catch(() => ({}))
      const e = new Error(`Claude API ${res.status}: ${JSON.stringify(err)}`)
      // Worth another attempt: timeouts, rate limits, overload and server
      // errors. Anything else (400, 401, 403, 404, 413…) will not change.
      e.retryable = [408, 409, 429].includes(res.status) || res.status >= 500
      throw e
    }
    const { toolJson, stopReason } = await readToolUseStream(res.body)
    if (!toolJson) {
      throw new Error(`Claude returned no ${tool.name} tool call (stop_reason: ${stopReason})`)
    }
    let input
    try {
      input = JSON.parse(toolJson)
    } catch {
      throw new Error('Claude tool arguments were not valid JSON (response likely truncated)')
    }
    return input
  } catch (e) {
    if (e.name === 'AbortError') throw new Error(`Claude API timed out after ${Math.round(timeoutMs / 1000)}s`)
    throw e
  } finally {
    clearTimeout(timeout)
  }
}

// Parse the Anthropic SSE stream and reassemble the forced tool_use arguments.
// We only care about the single tool_use block's input_json_delta fragments and
// the final stop_reason; everything else is ignored.
async function readToolUseStream(body) {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let toolJson = ''
  let stopReason = null
  let sawToolUse = false

  const handleData = (json) => {
    let evt
    try { evt = JSON.parse(json) } catch { return }
    if (evt.type === 'content_block_start' && evt.content_block?.type === 'tool_use') {
      sawToolUse = true
    } else if (evt.type === 'content_block_delta' && evt.delta?.type === 'input_json_delta') {
      toolJson += evt.delta.partial_json || ''
    } else if (evt.type === 'message_delta' && evt.delta?.stop_reason) {
      stopReason = evt.delta.stop_reason
    } else if (evt.type === 'error') {
      throw new Error(`Claude API stream error: ${JSON.stringify(evt.error || evt)}`)
    }
  }

  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    // SSE frames are separated by a blank line; each frame may carry a data: line.
    let sep
    while ((sep = buffer.indexOf('\n\n')) !== -1) {
      const frame = buffer.slice(0, sep)
      buffer = buffer.slice(sep + 2)
      for (const line of frame.split('\n')) {
        const trimmed = line.trimStart()
        if (trimmed.startsWith('data:')) handleData(trimmed.slice(5).trim())
      }
    }
  }
  // An empty tool_use block with no deltas should still surface as "no tool call".
  if (!sawToolUse) toolJson = ''
  return { toolJson, stopReason }
}

// Structural safety net behind the API-side schema validation — kept so a
// degenerate-but-schema-valid payload (e.g. empty risk register) still
// triggers the retry rather than producing a hollow report. One validator per
// half, so a retry only ever re-runs the call that actually came back thin.
function validateNarrative(prose) {
  if (!prose || typeof prose !== 'object')
    throw new Error('Claude narrative payload is not an object')
  if (typeof prose.executiveSummary !== 'string' || !prose.executiveSummary.trim())
    throw new Error('executiveSummary is empty')
  if (!Array.isArray(prose.keyFindings) || prose.keyFindings.length === 0)
    throw new Error('keyFindings is empty')
  if (!Array.isArray(prose.nextSteps) || prose.nextSteps.length === 0)
    throw new Error('nextSteps is empty')
}

function validateRiskProcurement(prose) {
  if (!prose || typeof prose !== 'object')
    throw new Error('Claude risk/procurement payload is not an object')
  if (!Array.isArray(prose.riskRegister) || prose.riskRegister.length === 0)
    throw new Error('riskRegister is empty')
}

// ─── Procurement names ───────────────────────────────────────────────────────
// Rule 16: the text may name only the procurement routes, commercial models,
// routes to market and contract forms in the recommendation. Checked like the
// shape limits — a miss goes back through the retry loop and, if the model
// still misses, is kept rather than losing the report (a false match on an
// ordinary word must never cost a report).
//
// Option names (e.g. "Two-stage (PCSA)", "Framework — direct award") are
// looked for in the fields that discuss procurement; contract-form tokens
// ("SBC/AQ", "Option C", "X22") everywhere, being distinctive.
const PROCUREMENT_TEXT_FIELDS = ['procurementNarrative', 'procurementConsiderations', 'procurementConflicts', 'keyFindings', 'nextSteps', 'executiveSummary']

function optionAliases(name) {
  const n = String(name || '').toLowerCase().replace(/[—–]/g, '—')
  const out = new Set([n])
  const bare = n.replace(/\s*\([^)]*\)\s*/g, ' ').trim()
  if (bare) out.add(bare)
  const afterDash = n.split('—')[1]?.trim()
  if (afterDash) out.add(afterDash)
  // RIBA route names (Procurement Reference v2.3): "&" also written "and",
  // each half of "Management Contract / Construction Management", and the
  // everyday "two-stage" for "Design & Build 2 Stage".
  if (n.includes('&')) out.add(n.replace(/\s*&\s*/g, ' and '))
  for (const part of n.split(' / ')) if (part !== n) out.add(part.trim())
  if (/\b2 stage\b/.test(n)) { out.add('two-stage'); out.add('two stage') }
  return [...out].filter(a => a.length >= 4)
}

const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// A commercial consideration that restates the procurementConflicts sentence
// (the owner saw the same price-certainty point printed twice, 29 Sept 2026).
// Both draw on the same workbook watch-out, so wording alone did not stop it.
// Measured on content words: most of the shorter sentence's words shared.
const contentWords = s => new Set(String(s || '').toLowerCase().match(/[a-z][a-z-]{3,}/g) || [])

export function procurementRepeatProblems(out) {
  const conflicts = Array.isArray(out?.procurementConflicts) ? out.procurementConflicts : []
  const considerations = Array.isArray(out?.procurementConsiderations) ? out.procurementConsiderations : []
  const problems = []
  considerations.forEach((c, i) => {
    const a = contentWords(c)
    for (const k of conflicts) {
      const b = contentWords(k)
      const shared = [...a].filter(w => b.has(w)).length
      if (Math.min(a.size, b.size) > 0 && shared / Math.min(a.size, b.size) >= 0.6) {
        problems.push(`procurementConsiderations[${i}] repeats the procurementConflicts sentence — make a different point`)
        break
      }
    }
  })
  return problems
}

export function procurementNameProblems(out, procurement) {
  if (!procurement?.vocabulary || !out || typeof out !== 'object') return []
  const chosen = [procurement.preferred, procurement.alternative].filter(Boolean)
  const chosenIds = new Set(chosen.flatMap(p => [p.route?.id, p.model?.id, p.routeToMarket?.id]))
  const chosenNames = chosen.flatMap(p => [p.route?.name, p.model?.name, p.routeToMarket?.name]).map(n => String(n || '').toLowerCase())
  const strings = v => typeof v === 'string' ? [v] : Array.isArray(v) ? v.flatMap(strings) : v && typeof v === 'object' ? Object.values(v).flatMap(strings) : []

  const problems = []
  const focused = PROCUREMENT_TEXT_FIELDS.flatMap(f => strings(out[f])).join(' \n ').toLowerCase().replace(/[—–]/g, '—')
  for (const o of procurement.vocabulary.options) {
    if (chosenIds.has(o.id)) continue
    // An alias that is part of a recommended name ("framework" in both
    // framework options) is not evidence of the other one.
    const hit = optionAliases(o.name).find(a => !chosenNames.some(c => c.includes(a)) &&
      new RegExp(`(^|[^a-z])${escapeRe(a)}([^a-z]|$)`).test(focused))
    if (hit) problems.push(`names "${o.name}", which is not one of the recommended procurement options — name only the options in PROCUREMENT SUGGESTION`)
  }

  // The risk register describes the PREFERRED route. Two-stage mechanics
  // ("second-stage pricing", PCSA) belong to the alternative, so they may not
  // appear in the register unless the preferred route is itself two-stage.
  const preferredTwoStage = /two.stage|pcsa|\b2 stage\b/i.test(`${procurement.preferred?.route?.name || ''} ${procurement.preferred?.model?.name || ''}`)
  if (!preferredTwoStage) {
    const register = strings(out.riskRegister).join(' | ')
    if (/second[- ]stage|two[- ]stage|\bPCSA\b|pre-construction services/i.test(register))
      problems.push('a risk in the register describes two-stage procurement, but the preferred route is not two-stage — risk text must follow the preferred route only')
  }

  const allowed = new Set(chosen.flatMap(p => tokensIn(`${p.contract?.jct || ''} ; ${p.contract?.nec4 || ''} ; ${p.contract?.notes || ''} ; ${p.route?.name || ''} ; ${p.model?.name || ''}`)))
  const everything = strings(out).join(' \n ')
  for (const tok of procurement.vocabulary.contractTokens) {
    if (allowed.has(tok)) continue
    if (new RegExp(`(^|[^A-Za-z0-9/])${escapeRe(tok)}([^A-Za-z0-9/]|$)`).test(everything))
      problems.push(`names the contract form "${tok}", which is not in the recommended contracts — name only the contracts in PROCUREMENT SUGGESTION`)
  }
  return problems
}

// ─── Number-leak guard ───────────────────────────────────────────────────────
// "The AI never invents a number" was enforced by the prompt alone. This is
// the deterministic backstop: every £ figure and every "N weeks" in the
// model's output must also appear in the prompt it was given (the prompt is
// the only place a legitimate figure can come from). Anything else fails
// validation and the existing retry loop feeds the offending figure back.
//
// Normalisation: "£415,000", "£415k", "£0.415m" and "£415 thousand" all become
// 415000, so a faithful restatement in a different style passes and only a
// changed or invented figure fails.
const MONEY_RE = /£\s?(\d[\d,]*(?:\.\d+)?)\s?(k|m|bn|million|thousand|billion)?\b/gi
const WEEKS_RE = /\b(\d+)(?:\s?-\s?|\s+)(?:weeks?|wks?)\b/gi

function normaliseMoney(numText, suffix) {
  const n = Number(String(numText).replace(/,/g, ''))
  if (!Number.isFinite(n)) return null
  const s = String(suffix || '').toLowerCase()
  const mult = s === 'k' || s === 'thousand' ? 1_000 : s === 'm' || s === 'million' ? 1_000_000 : s === 'bn' || s === 'billion' ? 1_000_000_000 : 1
  return Math.round(n * mult)
}

// `allowAnyInteger` — for the PROMPT side: any integer that appears anywhere
// in the prompt may legitimately be cited as a week count (a FastTrack lever's
// "8 – 30" saving, a "12-week" statutory period inside a seed, a stage
// duration). The OUTPUT side always uses the strict "N weeks" pattern, so an
// invented count still has to match some number the model was actually given.
export function extractFigures(text, { allowAnyInteger = false } = {}) {
  const money = new Set(), weeks = new Set()
  const src = String(text || '')
  for (const m of src.matchAll(MONEY_RE)) {
    const v = normaliseMoney(m[1], m[2]); if (v != null) money.add(v)
  }
  if (allowAnyInteger) {
    for (const m of src.matchAll(/\b(\d{1,3})\b/g)) weeks.add(Number(m[1]))
  } else {
    for (const m of src.matchAll(WEEKS_RE)) weeks.add(Number(m[1]))
  }
  return { money, weeks }
}

function walkStrings(obj, out = []) {
  if (typeof obj === 'string') out.push(obj)
  else if (Array.isArray(obj)) obj.forEach(v => walkStrings(v, out))
  else if (obj && typeof obj === 'object') Object.values(obj).forEach(v => walkStrings(v, out))
  return out
}

export function findLeakedFigures(payload, allowed) {
  const text = walkStrings(payload).join('\n')
  const found = extractFigures(text)
  const money = [...found.money].filter(v => !allowed.money.has(v))
  const weeks = [...found.weeks].filter(v => !allowed.weeks.has(v))
  return { money, weeks, counts: findLeakedCounts(text, allowed.counts) }
}

// ─── Count guard (October 2026) ─────────────────────────────────────────────
// The sample report said "All 20 WCs (18 standard and 3 accessible)": the
// model added two counts it was given and got the sum wrong. The money / week
// guard never saw it — counts are not money, and 20 was in the prompt anyway
// (20% VAT). So counts are checked per noun: "N <noun>" in the output must be
// a number the prompt pairs with that same noun, a priced quantity in that
// unit, or a sum of those quantities (a correct total of 18 + 3 passes).
// Only the nouns of this report's "nr …" units are checked (WCs, bathrooms,
// lifts, beds…), so ordinary numbers elsewhere in the text are untouched.
const COUNT_SYNONYMS = { toilet: 'wc' }
const canonNoun = w => {
  const s = String(w).toLowerCase()
  const base = s.endsWith('ss') ? s : s.replace(/s$/, '')
  return COUNT_SYNONYMS[base] || base
}
const countNumber = t => Number(String(t).replace(/,/g, ''))

function countPattern(nouns) {
  const forms = new Set()
  for (const n of nouns) {
    forms.add(n); forms.add(`${n}s`)
    for (const [syn, target] of Object.entries(COUNT_SYNONYMS)) if (target === n) { forms.add(syn); forms.add(`${syn}s`) }
  }
  const alt = [...forms].sort((a, b) => b.length - a.length).map(f => f.replace(/[-]/g, '\\-')).join('|')
  // Up to two words between the number and the noun ("3 accessible WCs",
  // "18 nr WCs"); a number in that gap ends the match, so "18 standard and
  // 3 accessible WCs" reads as 3 WCs only.
  return new RegExp(`\\b(\\d{1,3}(?:,\\d{3})*|\\d+)\\s+(?:[A-Za-z-]+\\s+){0,2}?(${alt})\\b`, 'gi')
}

const subsetSums = values => {
  if (values.length > 8) return [values.reduce((t, v) => t + v, 0)]
  let sums = [0]
  for (const v of values) sums = sums.concat(sums.map(s => s + v))
  return sums.filter(s => s > 0)
}

/** Prompt side: { re, byNoun: Map<noun, Set<allowed count>> }, or null when nothing is counted. */
export function extractCounts(prompt) {
  const src = String(prompt || '')
  const quantities = new Map()
  for (const m of src.matchAll(/quantity ([\d.,]+) nr ([A-Za-z-]+)/g)) {
    const noun = canonNoun(m[2]), q = Math.round(countNumber(m[1]))
    if (!Number.isFinite(q)) continue
    if (!quantities.has(noun)) quantities.set(noun, [])
    quantities.get(noun).push(q)
  }
  if (!quantities.size) return null
  const re = countPattern(quantities.keys())
  const byNoun = new Map([...quantities].map(([n, qs]) => [n, new Set(subsetSums(qs))]))
  for (const m of src.matchAll(re)) byNoun.get(canonNoun(m[2]))?.add(countNumber(m[1]))
  return { re, byNoun }
}

function findLeakedCounts(text, counts) {
  if (!counts) return []
  const leaked = []
  for (const m of String(text).matchAll(counts.re)) {
    const noun = canonNoun(m[2]), n = countNumber(m[1])
    const ok = counts.byNoun.get(noun)
    if (ok && !ok.has(n)) leaked.push({ text: `${m[1]} ${m[2]}`, noun, n, allowed: [...ok].sort((a, b) => a - b) })
  }
  return leaked
}

// ─── VAT basis (October 2026) ───────────────────────────────────────────────
// Test batch 3: five reports compared the budget (which includes VAT) with the
// total project cost (which excludes it) — "Budget of £850,000 sits below the
// mid-point estimate of £777,000" — or called the excl.-VAT total "including
// VAT". Both are caught here and sent back through the retry loop.
// `guard` = { budget, net: [low, mid, high] excl. VAT, vatShare } from vatGuardFor().
export function vatGuardFor(answers, cost, senseCheck) {
  const budget = Number(answers?.q4_3_budget) || 0
  const t = cost?.total || {}
  return { budget, net: [t.low, t.mid, t.high].filter(Boolean), vatShare: senseCheck?.budget?.vatShare ?? 1 }
}

export function vatBasisProblems(out, guard) {
  if (!guard || !guard.net?.length) return []
  const near = (a, b) => Math.abs(a - b) <= Math.max(1000, b * 0.005)
  const problems = []
  for (const s of walkStrings(out).join('\n').split(/(?<=[.;])\s+|\n/)) {
    const money = [...extractFigures(s).money]
    const netHit = money.find(v => guard.net.some(n => near(v, n)))
    if (netHit == null) continue
    if (guard.budget && guard.vatShare > 0 && money.some(v => near(v, guard.budget)) && !/gross/i.test(s)) {
      problems.push(`"${s.trim().slice(0, 120)}" compares the budget (which includes VAT) with the excl.-VAT total £${netHit.toLocaleString('en-GB')}; compare it only as BUDGET CHECK does, with its gross figures`)
    } else if (/\b(incl.?|including)\b[^.]{0,40}\bVAT\b/i.test(s) && !/\b(excl.?|excluding)\b/i.test(s)) {
      problems.push(`"${s.trim().slice(0, 120)}" calls £${netHit.toLocaleString('en-GB')} "including VAT"; the total project cost excludes VAT`)
    }
  }
  return problems
}

// ─── Report shape (counts and word ranges) ───────────────────────────────────
// PROSE_LIMITS (lib/proseSchema.js) fixes how many items each prose slot has and
// how long each is, so every report has the same shape. Checked here, beside
// the number-leak guard; a miss is sent back through the retry loop and, if
// still out after the last attempt, kept trimmed rather than failing the half.
export const WORD_TOLERANCE = 0.1
const wordCount = s => String(s || '').trim().split(/\s+/).filter(Boolean).length
const withinWords = (n, [lo, hi]) => n >= Math.floor(lo * (1 - WORD_TOLERANCE)) && n <= Math.ceil(hi * (1 + WORD_TOLERANCE))

// The report is sold on its figures being calculated; its text must never
// present the report as machine-written. Narrow on purpose: a project that is
// itself about AI (an AI lab, a data hall for AI training) can still be
// described. Checked beside the shape limits, so a miss goes back through the
// same retry loop (a code check, not a prompt change).
const SELF_DESCRIPTION = /\b(AI|artificial intelligence|language model)[- ](generated|written|produced|drafted)\b|\b(generated|written|produced|drafted) by (an? )?(AI|artificial intelligence|language model)\b/i
const textsIn = v => typeof v === 'string' ? [v]
  : Array.isArray(v) ? v.flatMap(textsIn)
  : v && typeof v === 'object' ? Object.values(v).flatMap(textsIn)
  : []

export function proseShapeProblems(prose, fields) {
  const problems = []
  for (const f of fields) {
    const lim = PROSE_LIMITS[f]
    const v = prose?.[f]
    if (textsIn(v).some(s => SELF_DESCRIPTION.test(s))) problems.push(`${f} must not describe the report as AI-generated`)
    if (!lim || v == null) continue
    if (typeof v === 'string') {
      if (lim.optional && !v.trim()) continue
      const n = wordCount(v)
      if (lim.words && !withinWords(n, lim.words)) problems.push(`${f} has ${n} words; ${lim.words[0]}–${lim.words[1]} are required`)
      continue
    }
    if (!Array.isArray(v)) continue
    if (lim.count) {
      const [lo, hi] = lim.count
      if (v.length < lo || v.length > hi) problems.push(`${f} has ${v.length} item${v.length === 1 ? '' : 's'}; ${lo === hi ? `exactly ${lo}` : `${lo}–${hi}`} are required`)
    }
    v.forEach((item, i) => {
      if (typeof item === 'string' && lim.words) {
        const n = wordCount(item)
        if (!withinWords(n, lim.words)) problems.push(`${f}[${i + 1}] has ${n} words; ${lim.words[0]}–${lim.words[1]} are allowed`)
      } else if (item && typeof item === 'object' && lim.fields) {
        for (const [k, r] of Object.entries(lim.fields)) {
          const n = wordCount(item[k])
          if (!withinWords(n, r)) problems.push(`${f}[${i + 1}].${k} has ${n} words; ${r[0]}–${r[1]} are allowed`)
        }
      }
    })
  }
  return problems
}

/** Last-resort shape: drop items past a maximum. Never cuts a sentence. */
export function trimToLimits(prose, fields) {
  const out = { ...prose }
  for (const f of fields) {
    const max = PROSE_LIMITS[f]?.count?.[1]
    if (Array.isArray(out[f]) && max != null && out[f].length > max) out[f] = out[f].slice(0, max)
  }
  return out
}

export function limitsPromptBlock(fields) {
  return `LENGTH AND COUNT LIMITS (checked by code; a payload outside them is sent back):\n${fields.map(f => `- ${f}: ${limitGuidance(f)}`).join('\n')}`
}

export function assertNoLeakedFigures(payload, allowed) {
  const { money, weeks, counts } = findLeakedFigures(payload, allowed)
  if (money.length === 0 && weeks.length === 0 && counts.length === 0) return
  const parts = []
  if (money.length) parts.push(`money figure(s) not provided to you: ${money.map(v => `£${v.toLocaleString('en-GB')}`).join(', ')}`)
  if (weeks.length) parts.push(`week figure(s) not provided to you: ${weeks.map(v => `${v} weeks`).join(', ')}`)
  if (counts.length) parts.push(`count(s) that match no quantity you were given: ${counts.map(c => `"${c.text}" (counts you may use for ${c.noun}: ${c.allowed.join(', ')})`).join('; ')}`)
  throw new Error(`Output quotes ${parts.join('; ')}. Quote only the exact figures given in the prompt, or describe without a number.`)
}

// ─── Deterministic confidence grade ──────────────────────────────────────────
// The most important calibration signal in the report is computed from the
// answers and sense check, not chosen by the model. The AI only writes the
// sentence that states it. `senseCheck` here only needs to carry
// `clientWarnings` — see the small projection stored on the KV record by
// generate-report and reused by the prose route (lib/kv.js's getReport()).
const GRADE_LABELS = { A: 'High Confidence', B: 'Moderate Confidence', C: 'Limited Confidence', D: 'High Uncertainty' }

/**
 * Confidence grade from the workbook's ▶ confidence table (v5.15): every
 * factor that applies adds its points, the GRADE rows turn the total into
 * A–D, and the strictest cap of any applying factor is applied last. The
 * tests are fixed here (what each key means); every weight, threshold and
 * cap is the workbook's. Returns the factors so the report can show them.
 */
function scoreConfidence(model, answers, cost, senseCheck) {
  const lower = v => String(v || '').toLowerCase()
  const surveys = (Array.isArray(answers.q3_3_surveys) ? answers.q3_3_surveys : answers.q3_3_surveys ? [answers.q3_3_surveys] : []).map(lower)
  const noSurveys = surveys.length === 0 || surveys.every(s => s === 'none' || s === 'none yet')
  const type = lower(cost?.projectType || answers.q1_2_projectType)
  const existing = /refurb|fit-?out|extension|other|mixed/.test(type)
  const ageYear = /pre-1900/i.test(answers.q1_4_buildingAge || '') ? 1899 : Number((String(answers.q1_4_buildingAge || '').match(/\d{4}/) || [])[0]) || null
  const pre2000 = ageYear !== null && ageYear < 2000
  const hasCondition = surveys.some(s => s.includes('condition'))
  const hasRd = surveys.some(s => s.includes('refurbishment') && s.includes('demolition'))
  const occ = lower(answers.q3_6_occupation)
  const sevs = (senseCheck?.clientWarnings || []).map(w => w.severity)
  const lines = (cost?.lineItems || []).filter(l => l.code !== 'PS')
  const works = lines.reduce((t, l) => t + (l.lineMid || 0), 0)
  const clientShare = works > 0 ? lines.filter(l => l.qtySource === 'user').reduce((t, l) => t + (l.lineMid || 0), 0) / works : 0
  const highSeeds = countHighSeeds(answers, cost, senseCheck)
  const f = k => model[k]

  const tests = {
    STAGE_0_1: () => /stage 0|0–1|0-1/i.test(answers.q4_5_designStage || ''),
    NO_SURVEYS: () => noSurveys,
    NO_CONDITION_SURVEY: () => existing && !noSurveys && !hasCondition,
    NO_RD_SURVEY: () => existing && pre2000 && !hasRd,
    NO_CONDITION_OR_RD: () => existing && !hasCondition && !hasRd,
    CONDITION_UNKNOWN: () => (answers.q3_1_knownIssues || []).some(i => lower(i).includes('unsure')),
    PLANNING_UNSURE: () => lower(Array.isArray(answers.q3_4_planningConsents) ? answers.q3_4_planningConsents.join(' ') : answers.q3_4_planningConsents).includes('unsure'),
    EXISTING_BUILDING: () => existing,
    AGE_PRE_1980: () => existing && ageYear !== null && ageYear < 1980,
    OCCUPIED_FULL: () => existing && occ.includes('fully occupied'),
    OCCUPIED_PARTIAL: () => existing && occ.includes('partially'),
    HIGH_RISKS: () => highSeeds >= (f('HIGH_RISKS')?.threshold ?? 2),
    CLIENT_SHARE_LOW: () => works > 0 && clientShare < (f('CLIENT_SHARE_LOW')?.threshold ?? 0.25),
    SENSE_HIGH: () => sevs.includes('high'),
    SENSE_MEDIUM: () => !sevs.includes('high') && sevs.includes('medium'),
    BENCHMARK_MISSING: () => senseCheck?.benchmarkChecked === false,
    BENCHMARK_BREACH: () => (senseCheck?.benchmarkBreach?.pct || 0) > f('BENCHMARK_BREACH').threshold,
    EXCLUDED_ITEMS: () => (cost?.excludedNoQuantity || []).length > 0,
    RATIO_ESTIMATES: () => lines.some(l => l.ratioEstimate),
    SPECIALIST_UNPRICED: () => !!cost?.additionalScopeNote,
  }
  const applied = []
  for (const [key, test] of Object.entries(tests)) {
    const row = f(key)
    if (row && test()) applied.push({ key, label: row.label, points: row.points, cap: row.cap })
  }
  const points = Math.round(applied.reduce((t, a) => t + a.points, 0) * 10) / 10
  let score = points <= f('GRADE_A').points ? 'A' : points <= f('GRADE_B').points ? 'B' : points <= f('GRADE_C').points ? 'C' : 'D'
  let cappedBy = null
  for (const a of applied) {
    if (a.cap && a.cap > score) { score = a.cap; cappedBy = a.label }
  }
  // A cap-only factor (0 points) is shown only when it actually set the grade.
  const shown = a => a.points > 0 || (a.cap && a.label === cappedBy)
  const breach = applied.some(a => a.key === 'BENCHMARK_BREACH') ? senseCheck.benchmarkBreach : null
  return {
    score, label: GRADE_LABELS[score], points, cappedBy,
    factors: applied.filter(shown).map(a => ({ key: a.key, label: a.label, points: a.points })),
    reasons: applied.filter(shown).map(a => a.label),
    ...(breach && { benchmarkBreach: breach }),
  }
}

export function computeConfidence(answers, cost, senseCheck) {
  if (cost?.confidenceModel) return scoreConfidence(cost.confidenceModel, answers, cost, senseCheck)
  let deficiencies = 0
  const reasons = []

  const surveys = Array.isArray(answers.q3_3_surveys)
    ? answers.q3_3_surveys
    : (answers.q3_3_surveys ? [answers.q3_3_surveys] : [])
  if (surveys.length === 0 || surveys.includes('None') || surveys.includes('None yet')) {
    deficiencies += 1
    reasons.push('no surveys commissioned yet')
  }
  if ((answers.q3_1_knownIssues || []).some(i => String(i).toLowerCase().includes('unsure'))) {
    deficiencies += 1
    reasons.push('building condition unknown (surveys needed)')
  }
  const planning = String(Array.isArray(answers.q3_4_planningConsents)
    ? answers.q3_4_planningConsents.join(' ')
    : answers.q3_4_planningConsents || '')
  if (planning.toLowerCase().includes('unsure')) {
    deficiencies += 1
    reasons.push('planning route not yet established')
  }
  // Client-facing warnings only: the grade measures how much is unknown about
  // the client's project, so a defect in our own workbook must not downgrade it
  // (nor add "automated sense check raised warnings" to the stated reasons).
  const sevs = (senseCheck?.clientWarnings || []).map(w => w.severity)
  if (sevs.includes('high')) {
    deficiencies += 2
    reasons.push('automated sense check raised a high-severity warning')
  } else if (sevs.includes('medium')) {
    deficiencies += 1
    reasons.push('automated sense check raised warnings')
  }
  // An estimate the tool could not benchmark has not been independently checked,
  // and must not be graded A. This is deliberately NOT read from clientWarnings:
  // the underlying BENCHMARK_MISSING warning is `internal` (Sheet 8 has no row
  // for this project type / building use — our gap, not the client's), but the
  // consequence is the client's, so it is stated here as a limitation of the
  // estimate rather than as a workbook defect.
  //
  // `senseCheck` is optional at several call sites, and older stored results
  // predate this field; only an explicit `false` penalises, so an absent or
  // legacy sense check grades exactly as it did before.
  if (senseCheck && senseCheck.benchmarkChecked === false) {
    deficiencies += 1
    reasons.push('estimate could not be compared against a published cost benchmark for this project type and building use')
  }
  if ((cost.excludedNoQuantity || []).length > 0) {
    deficiencies += 1
    reasons.push('selected scope items excluded pending quantities')
  }
  // NRM1 v5.2: every ticked item prices on an estimate unless the user gives
  // the real quantity ("I know this"). Area-based estimates are the normal
  // Stage 0–1 basis; counts estimated from typical ratios (toilets from
  // occupancy, bathrooms from dwellings) are rougher, so pricing on them is a
  // limitation until they are confirmed — and entering them lifts it.
  const ratioLines = [...new Set((cost.lineItems || []).filter(li => li.ratioEstimate).map(li => li.item || li.description))]
  if (ratioLines.length > 0) {
    deficiencies += 1
    reasons.push(`quantities estimated from typical ratios, not confirmed (${ratioLines.join(', ')})`)
  }
  if (cost.additionalScopeNote) {
    deficiencies += 1
    reasons.push('specialist scope noted but not priced')
  }

  const score = deficiencies === 0 ? 'A' : deficiencies === 1 ? 'B' : deficiencies <= 3 ? 'C' : 'D'
  const labels = { A: 'High Confidence', B: 'Moderate Confidence', C: 'Limited Confidence', D: 'High Uncertainty' }
  return { score, label: labels[score], reasons }
}

// Absolute seed guarantee: any required deterministic seed the model dropped
// is appended deterministically from buildDeterministicSeeds() (the full
// wording lives in code, so no information is lost by repairing here).
// `cost` and `senseCheck` are optional so existing access-only call sites and
// tests keep working — omitting them just means only the access-constraint
// seeds are considered, as before.
export function ensureSeedRisks(prose, answers, cost, senseCheck) {
  const required = buildDeterministicSeeds(answers, cost, senseCheck)
  if (required.length === 0) return
  // The model sometimes copies a seed's Ref into `ref` but tags `seedRef` with a
  // different seed's Ref (test run: KI-ASBESTOS tagged ACC-D, KI-DAMP tagged
  // CTX-CONSERVATION). The printed register de-duplicates by seed, so the
  // mis-tagged entry collided with the real one and the client's own known
  // issue vanished. The entry's own Ref is the one that matches its text.
  const refs = new Set(required.map(s => s.ref))
  for (const r of prose.riskRegister || []) {
    if (refs.has(r.ref) && r.seedRef !== r.ref) r.seedRef = r.ref
  }
  // The model sometimes writes a seed under its own ref with seedRef NONE
  // (sample report: SCOPE-S-0039-1), which used to append the seed a second time.
  const present = new Set()
  for (const r of prose.riskRegister || []) {
    if (r.seedRef && r.seedRef !== 'NONE') present.add(r.seedRef)
    if (r.ref && !/^R\d+$/.test(r.ref)) present.add(r.ref)
  }
  for (const seed of required) {
    if (present.has(seed.ref)) continue
    console.warn(`[prose] Seed ${seed.ref} missing from riskRegister — appended deterministically`)
    prose.riskRegister.push({
      ref: `R${String(prose.riskRegister.length + 1).padStart(2, '0')}`,
      category: seed.category,
      description: seed.description,
      likelihood: seed.likelihood,
      impact: seed.impact,
      rating: seed.rating,
      mitigation: seed.mitigation,
      seedRef: seed.ref,
    })
  }
}

// Q3.5 access constraint → deterministic risk seed
const ACCESS_RISK_SEEDS = [
  {
    flag: 'deliveries',
    ref: 'ACC-A',
    category: 'Technical',
    description: 'Restricted deliveries or no vehicle access constrain materials, plant and waste removal; productivity loss and double-handling.',
    likelihood: 'Medium', impact: 'High', rating: 'High',
    mitigation: 'Confirm offload and storage strategy; craneage or hoist plan; logistics method statement required at tender.',
  },
  {
    flag: 'periods',
    ref: 'ACC-B',
    category: 'Programme',
    description: 'Construction is limited to set periods, so works are split across windows; overrunning into a blocked period stops work and adds cost.',
    likelihood: 'High', impact: 'High', rating: 'High',
    mitigation: 'Agree the work windows with the client now; plan packages to finish inside each window; hold float before blocked periods.',
  },
  {
    flag: 'road',
    ref: 'ACC-C',
    category: 'Regulatory',
    description: 'Site fronts a public road or pavement: hoarding, scaffold or crane licences have lead times and conditions; delay can hold the start.',
    likelihood: 'Medium', impact: 'Medium', rating: 'Medium',
    mitigation: 'Apply for licence early; confirm pavement/road licence period and inspection regime with the authority before tender.',
  },
  {
    flag: 'hours',
    ref: 'ACC-D',
    category: 'Programme',
    description: 'Restricted working hours extend construction duration and may attract premium or out-of-hours rates.',
    likelihood: 'Medium', impact: 'Medium', rating: 'Medium',
    mitigation: 'Confirm permitted hours with the client; price out-of-hours working where programme-critical; reflect in Prelims.',
  },
  {
    flag: 'shared',
    ref: 'ACC-E',
    category: 'Programme',
    description: 'Access routes are shared with occupiers, neighbours or the public; risk of access disputes and need to protect shared circulation routes.',
    likelihood: 'Medium', impact: 'Medium', rating: 'Medium',
    mitigation: 'Agree access protocol, signage, and routes/times with neighbouring occupiers before works commence.',
  },
  {
    flag: 'tight',
    ref: 'ACC-F',
    category: 'Technical',
    description: 'Tight site with little storage space, headroom or weight limits: smaller plant, off-site storage and more frequent deliveries are needed.',
    likelihood: 'Medium', impact: 'Medium', rating: 'Medium',
    mitigation: 'Survey the access route and storage space; confirm vehicle size and weight limits; plan just-in-time deliveries or an off-site compound.',
  },
]

// Q3.8 site/building context → deterministic risk seed. `contextKey` is the
// SITE_CONTEXT key in lib/siteContext.js that hasSiteContext() tests.
const CONTEXT_RISK_SEEDS = [
  {
    contextKey: 'higherRisk',
    ref: 'CTX-HRB',
    category: 'Regulatory',
    description: 'Higher-risk building under the Building Safety Act 2022: Gateway 2 approval is needed before construction starts, and determinations often exceed the statutory 12 weeks.',
    likelihood: 'High', impact: 'High', rating: 'High',
    mitigation: 'Confirm HRB status with the Regulator now; appoint a competent principal designer early; treat Gateway 2 as a programme milestone.',
  },
  {
    contextKey: 'partyWall',
    ref: 'CTX-PARTYWALL',
    category: 'Regulatory',
    description: 'Works adjoining or within 3 m of a neighbouring building need Party Wall etc. Act 1996 notices and awards, and objections can delay the start.',
    likelihood: 'Medium', impact: 'Medium', rating: 'Medium',
    mitigation: 'Appoint a party wall surveyor at Stage 2; serve notices at least two months ahead; allow for adjoining-owner surveyor fees.',
  },
  {
    contextKey: 'conservation',
    ref: 'CTX-CONSERVATION',
    category: 'Regulatory',
    description: 'Site is in a conservation area or under an Article 4 direction: external alterations are likely to need full planning, with enhanced materials and detailing.',
    likelihood: 'Medium', impact: 'Medium', rating: 'Medium',
    mitigation: 'Seek pre-application advice from the conservation officer; assume full planning for external works; allow for enhanced materials when costing.',
  },
  {
    contextKey: 'ecology',
    ref: 'CTX-ECOLOGY',
    category: 'Programme',
    description: 'Ecological features (roof voids, mature trees, water, bat roost potential) need an ecological appraisal; bat surveys run only May to September, and licences add months.',
    likelihood: 'Medium', impact: 'High', rating: 'High',
    mitigation: 'Commission a preliminary ecological appraisal now; programme emergence surveys inside the May–September window; hold a licence contingency.',
  },
]

// Q3.1 known issue → deterministic risk seed, keyed by the exact option text in
// lib/questionSets.js. These were left to the model, which dropped some of them
// (test reports EX-1, FO-2 asbestos, NB-1 structures to demolish, NB-2 made
// ground): an issue the client told us about must always reach the register.
const KNOWN_ISSUE_RISK_SEEDS = {
  'Asbestos known or suspected': {
    ref: 'KI-ASBESTOS', category: 'Health & Safety', likelihood: 'High', impact: 'High', rating: 'High',
    description: 'Asbestos is known or suspected: licensed removal, notification periods and air testing add cost and time, and finds during strip-out can stop work.',
    mitigation: 'Commission a refurbishment and demolition asbestos survey before Stage 2 design; carry a provisional sum for removal until it reports.',
  },
  'Structural concerns': {
    ref: 'KI-STRUCTURE', category: 'Technical', likelihood: 'Medium', impact: 'High', rating: 'High',
    description: 'Structural concerns are reported: repairs, temporary works or strengthening may be needed before or alongside the planned works, and their extent is unknown until investigated.',
    mitigation: 'Appoint a structural engineer to inspect and report at Stage 1–2; hold a repair allowance until the findings are priced.',
  },
  'Ageing or inadequate M&E': {
    ref: 'KI-MANDE', category: 'Technical', likelihood: 'Medium', impact: 'High', rating: 'High',
    description: 'Ageing or inadequate mechanical and electrical services: capacity, condition and compliance of existing plant and distribution are uncertain and may need more replacement than assumed.',
    mitigation: 'Commission an M&E condition and capacity survey at Stage 2; confirm supply capacity with the utility early.',
  },
  'Damp or water ingress': {
    ref: 'KI-DAMP', category: 'Technical', likelihood: 'Medium', impact: 'Medium', rating: 'Medium',
    description: 'Damp or water ingress is reported: the source may be roof, walls or drainage, and new finishes will fail unless it is traced and fixed.',
    mitigation: 'Survey to find the source before specifying finishes; include remedial works in the scope once identified.',
  },
  'Drainage issues': {
    ref: 'KI-DRAINAGE', category: 'Technical', likelihood: 'Medium', impact: 'Medium', rating: 'Medium',
    description: 'Drainage issues are reported: defects in below-ground drainage are hidden and can widen the scope once investigated.',
    mitigation: 'Carry out a CCTV drainage survey at Stage 2 and price the findings before tender.',
  },
  'Fire safety deficiencies': {
    ref: 'KI-FIRE', category: 'Regulatory', likelihood: 'Medium', impact: 'High', rating: 'High',
    description: 'Fire safety deficiencies are reported: compartmentation, fire stopping, alarm or escape routes may need upgrading to satisfy Building Regulations and the fire risk assessment.',
    mitigation: 'Commission a fire strategy and a fire-stopping survey at Stage 2; agree the upgrade scope with building control before tender.',
  },
  'Contaminated land': {
    ref: 'KI-CONTAM', category: 'Technical', likelihood: 'Medium', impact: 'High', rating: 'High',
    description: 'Contaminated land is known or suspected: remediation, disposal of hazardous material and regulator agreement can add significant cost and time.',
    mitigation: 'Commission Phase 1 and Phase 2 contamination surveys before Stage 2; hold a remediation allowance until the extent is known.',
  },
  'Made ground or fill': {
    ref: 'KI-MADEGROUND', category: 'Technical', likelihood: 'Medium', impact: 'Medium', rating: 'Medium',
    description: 'Made ground or fill is present: bearing capacity is uncertain and foundations may need to be deeper or piled.',
    mitigation: 'Carry out a ground investigation at Stage 2 and confirm the foundation design before fixing the cost plan.',
  },
  'High water table': {
    ref: 'KI-WATERTABLE', category: 'Technical', likelihood: 'Medium', impact: 'Medium', rating: 'Medium',
    description: 'A high water table can require dewatering, waterproofing and changes to foundation and drainage design.',
    mitigation: 'Confirm groundwater levels through the ground investigation; allow for dewatering in the construction method.',
  },
  'Underground services or obstructions': {
    ref: 'KI-SERVICES', category: 'Technical', likelihood: 'Medium', impact: 'Medium', rating: 'Medium',
    description: 'Underground services or obstructions may need diverting or protecting, with statutory undertakers setting the timescale.',
    mitigation: 'Commission a utilities search and survey at Stage 1–2; contact statutory undertakers early for diversion quotes and lead times.',
  },
  'Trees or hedgerow on site': {
    ref: 'KI-TREES', category: 'Regulatory', likelihood: 'Medium', impact: 'Medium', rating: 'Medium',
    description: 'Trees or hedgerow may be protected (tree preservation order or conservation area), and root protection areas constrain layout, foundations and working space.',
    mitigation: 'Commission an arboricultural survey to BS 5837 before layout design; check for tree preservation orders with the local authority.',
  },
  'Existing structures on site to demolish': {
    ref: 'KI-DEMOLISH', category: 'Cost', likelihood: 'Medium', impact: 'Medium', rating: 'Medium',
    description: 'Existing structures must be demolished first: asbestos, services disconnection and hidden foundations can add cost and delay the start.',
    mitigation: 'Commission a demolition asbestos survey and arrange service disconnections early; confirm the demolition scope before tender.',
  },
  'Existing hardstanding to break out': {
    ref: 'KI-HARDSTANDING', category: 'Cost', likelihood: 'Medium', impact: 'Medium', rating: 'Medium',
    description: 'Existing hardstanding must be broken out and removed: thickness, reinforcement and any contamination beneath are unknown.',
    mitigation: 'Trial-pit the hardstanding at Stage 2 to confirm build-up and disposal route before pricing.',
  },
  'Structures attached to neighbouring buildings': {
    ref: 'KI-ATTACHED', category: 'Technical', likelihood: 'Medium', impact: 'High', rating: 'High',
    description: 'Structures are attached to neighbouring buildings: separation needs temporary support and weatherproofing of the exposed wall, and party wall procedures apply.',
    mitigation: 'Appoint a structural engineer to design the separation and temporary works; serve party wall notices in good time.',
  },
}

// Every fixed seed, for the test that holds their wording to the register's
// word limits (PROSE_LIMITS.riskRegister) — the model is told to include seeds
// as written, so a seed longer than the limit fails the shape check on every
// report that raises it, costing a retry and printing an over-long row.
export const FIXED_SEEDS = Object.freeze([
  ...ACCESS_RISK_SEEDS, ...CONTEXT_RISK_SEEDS, ...Object.values(KNOWN_ISSUE_RISK_SEEDS),
])

// Severity (as already computed by senseCheck.js) drives L/I/Rating uniformly,
// so a warning's risk-register weight always matches how seriously senseCheck
// itself treated it — no separate judgement call duplicated here.
const SEVERITY_TO_LIR = {
  high:   { likelihood: 'High',   impact: 'High',   rating: 'High' },
  medium: { likelihood: 'Medium', impact: 'Medium', rating: 'Medium' },
  low:    { likelihood: 'Low',    impact: 'Low',     rating: 'Low' },
}

// clientWarnings code → fixed risk-register category + mitigation. Ratings
// come from the warning's own severity (SEVERITY_TO_LIR), not chosen here.
const WARNING_SEED_META = {
  COST_LOW:          { ref: 'WARN-COST_LOW',        category: 'Cost',      mitigation: 'Re-check that every applicable scope item has been selected and priced before relying on this estimate for budget approval.' },
  COST_HIGH:         { ref: 'WARN-COST_HIGH',        category: 'Cost',      mitigation: 'Check the scope for double-counting and confirm project-specific factors explain the high rate before relying on the figure.' },
  BUDGET_SHORTFALL:  { ref: 'WARN-BUDGET_SHORTFALL', category: 'Cost',      mitigation: 'Revisit scope, specification, or the stated budget with the client before proceeding to Stage 2.' },
  PROG_SHORT:        { ref: 'WARN-PROG_SHORT',       category: 'Programme', mitigation: 'Confirm no survey, design, or procurement period has been omitted; extend the programme accordingly before it is relied upon.' },
  PROG_LONG:         { ref: 'WARN-PROG_LONG',        category: 'Programme', mitigation: 'Confirm the extended programme is intentional (e.g. phased or complex delivery) and acceptable to the client.' },
}
// For the same word-limit test (the descriptions are senseCheck's own messages).
export const WARNING_SEED_MITIGATIONS = Object.freeze(Object.fromEntries(Object.entries(WARNING_SEED_META).map(([k, v]) => [k, v.mitigation])))

// Every deterministic risk seed this report can generate, from every source —
// Q3.5 access constraints, excluded (unpriced) scope items, clientWarnings
// codes, and surveys not yet commissioned. Extends the original access-only
// seeding (café fit-out brief item 9): "any item in excludedNoQuantity", "any
// clientWarnings code", and "any Q3.3 survey listed as required but
// unavailable" must each become a seed whose category and rating are fixed in
// code, not left to the model — which is exactly why identical inputs used to
// produce differently-composed, differently-rated risk registers.
// Seed mitigations are written for a Stage 0–1 project ("at Stage 2", "before
// Stage 2 design"). A project already past Stage 2 read advice for a stage it
// had finished (batch-2 test run, OM-5 and OM-6), so the wording follows Q4.5.
function restageSeed(seed, answers) {
  const ds = String(answers?.q4_5_designStage || '').toLowerCase()
  const next = /stage 4|technical/.test(ds) ? ['tender', 'pre-tender']
    : /stage 3|developed/.test(ds) ? ['Stage 4 design', 'Stage 4']
    : /stage 2|concept complete/.test(ds) ? ['Stage 3 design', 'Stage 3']
    : null
  if (!next) return seed
  const fix = s => String(s || '').replace(/Stage 2 design/g, next[0]).replace(/Stage 1–2|Stage 2/g, next[1])
  return { ...seed, description: fix(seed.description), mitigation: fix(seed.mitigation) }
}

// The procurement Risk driver (Procurement Reference '1. Drivers'): how many
// of this report's seeds are rated High. Seeds and their ratings are fixed in
// code above, never by the model, so Phase 1 can count them before any prose.
// Counted by Ref, as the printed register de-duplicates by seed.
export function countHighSeeds(answers, cost, senseCheck) {
  return new Set(buildDeterministicSeeds(answers, cost, senseCheck).filter(s => s.rating === 'High').map(s => s.ref)).size
}

function buildDeterministicSeeds(answers, cost, senseCheck) {
  return buildStage01Seeds(answers, cost, senseCheck).map(s => restageSeed(s, answers))
}

function buildStage01Seeds(answers, cost, senseCheck) {
  const seeds = []

  const access = accessFlags(answers)
  seeds.push(...ACCESS_RISK_SEEDS.filter(s => access[s.flag]))

  for (const issue of answers.q3_1_knownIssues || []) {
    const seed = KNOWN_ISSUE_RISK_SEEDS[issue]
    if (seed) seeds.push(seed)
  }

  const excluded = cost?.excludedNoQuantity || []
  if (excluded.length > 0) {
    seeds.push({
      ref: 'EXC-COST',
      category: 'Cost',
      description: `Selected but unpriced scope: ${excluded.map(e => e.description).join(', ')} — excluded from the estimate pending a confirmed quantity, rate, or code match, so the true cost is understated by an unknown amount.`,
      likelihood: 'High', impact: 'High', rating: 'High',
      mitigation: 'Confirm quantities/details for each excluded item at Stage 2 and re-run the estimate before relying on the total for budget approval.',
    })
  }

  for (const w of senseCheck?.clientWarnings || []) {
    const meta = WARNING_SEED_META[w.code]
    if (!meta) continue
    const lir = SEVERITY_TO_LIR[w.severity] || SEVERITY_TO_LIR.medium
    seeds.push({
      ref: meta.ref,
      category: meta.category,
      description: w.message,
      ...lir,
      mitigation: meta.mitigation,
    })
  }

  // Q3.8 site/building context seeds (September 2026). Fixed category and
  // rating like the access seeds — which risks appear, and how they are
  // rated, is decided here; the model only writes around them.
  for (const s of CONTEXT_RISK_SEEDS) {
    // Higher-risk status has been derived from Section 1 (height/storeys/use)
    // rather than ticked in Q3.8 since September 2026 — isHigherRiskBuilding()
    // is the single source of truth the cost and programme engines also read,
    // and its own legacy branch still honours a Q3.8 tick stored on an older
    // report. The other three context seeds are still plain Q3.8 ticks.
    const fires = s.contextKey === 'higherRisk'
      ? isHigherRiskBuilding(answers)
      : hasSiteContext(answers, s.contextKey)
    if (fires) seeds.push(s)
  }

  // NRM1 v5.2 'When selected' RISK effects. Which risks appear is decided by
  // the workbook row the user's choice priced at (a heat pump raises the DNO
  // capacity check), never by the model. Category and rating are fixed here
  // like every other seed: the workbook carries the risk, not its scoring.
  const perItem = new Map()
  for (const r of cost?.scopeEffects?.risks || []) {
    const n = (perItem.get(r.itemId) || 0) + 1
    perItem.set(r.itemId, n)
    const text = String(r.text || '').trim()
    seeds.push({
      ref: `SCOPE-${r.itemId}-${n}`,
      category: 'Technical',
      description: `${r.item}: ${text.charAt(0).toUpperCase()}${text.slice(1)} — raised by the selected scope.`,
      likelihood: 'Medium', impact: 'Medium', rating: 'Medium',
      mitigation: 'Investigate and confirm during Stage 2 design, and carry the outcome into the cost plan.',
    })
  }

  const surveys = Array.isArray(answers.q3_3_surveys) ? answers.q3_3_surveys : (answers.q3_3_surveys ? [answers.q3_3_surveys] : [])
  if (surveys.length === 0 || surveys.includes('None') || surveys.includes('None yet')) {
    // Worded by what there is to survey (test batch 3: a brand-new Cat A shell
    // was told its "building condition and latent defects remain unconfirmed",
    // rated High). New build and external works have a site, not a building;
    // a post-2000 building is a lower risk than an older one.
    const pt = String(answers.q1_2_projectType || '')
    const siteOnly = pt === 'New Build' || pt === 'External works only'
    const recent = /post-2000/i.test(String(answers.q1_4_buildingAge || ''))
    seeds.push(siteOnly ? {
      ref: 'SURV-MISSING',
      category: 'Technical',
      description: 'No site surveys yet (topographic, ground investigation, utilities): ground conditions and buried services remain unconfirmed.',
      likelihood: 'Medium', impact: 'High', rating: 'High',
      mitigation: 'Commission the site surveys before Stage 2 design proceeds; treat foundation and external works figures as provisional until they report.',
    } : recent ? {
      ref: 'SURV-MISSING',
      category: 'Technical',
      description: 'No surveys of the existing building yet; it is post-2000, but services capacity and as-built details still need confirming.',
      likelihood: 'Low', impact: 'Medium', rating: 'Low',
      mitigation: 'Obtain the as-built and O&M information and a services capacity check before Stage 2 design proceeds.',
    } : {
      ref: 'SURV-MISSING',
      category: 'Technical',
      description: 'No condition, structural, or other surveys have yet been commissioned — building condition and any latent defects remain unconfirmed.',
      likelihood: 'Medium', impact: 'High', rating: 'High',
      mitigation: 'Commission the surveys identified as required before Stage 2 design proceeds; treat all condition-dependent figures as provisional until they report.',
    })
  }

  return seeds
}

// The Procurement Reference recommendation — the only procurement source the
// prose is given (rule 16). Levels and the workbook's own text, no £ value:
// the drivers are printed with the table, and the prose has no need to quote them.
export function procurementPromptBlock(procurement) {
  if (!procurement?.preferred) return ''
  const opt = o => o && { name: o.name, whatItIs: o.whatItIs, bestWhen: o.bestWhen, watchOuts: o.watchOuts }
  const side = s => s && {
    procurementRoute: opt(s.route),
    commercialModel: opt(s.model),
    contract: { jct: s.contract.jct, nec4: s.contract.nec4, notes: s.contract.notes },
    routeToMarket: opt(s.routeToMarket),
  }
  const d = procurement.drivers
  const json = {
    drivers: {
      value: d.valueLevel, duration: d.durationLevel, risk: `${d.riskLevel} (${d.highRisks} risks rated High)`,
      clientTopPriority: d.priority || 'not stated',
      publicClient: d.publicClient === true ? 'yes' : d.publicClient === false ? 'no' : 'not stated',
    },
    preferred: side(procurement.preferred),
    alternative: side(procurement.alternative),
  }
  return `\nPROCUREMENT SUGGESTION (selected deterministically from the Procurement Reference workbook — the ONLY source for the procurement section; see rule 16):\n${JSON.stringify(json, null, 1)}\n`
}

function buildDeterministicSeedsBlock(answers, cost, senseCheck) {
  const seeds = buildDeterministicSeeds(answers, cost, senseCheck)
  if (seeds.length === 0) return ''
  const lines = seeds.map(s =>
    `- Ref: ${s.ref} | Category: ${s.category} | ${s.description} | L: ${s.likelihood} | I: ${s.impact} | RAG: ${s.rating} | Mitigation: ${s.mitigation}`
  ).join('\n')
  return `\nDETERMINISTIC RISK SEEDS — include ALL of these in riskRegister exactly as seeded (do not alter L/I/Rating; set the entry's seedRef to the given Ref). Any further risks you add must be NEW risks: never add a second entry that restates a seeded risk in other words:\n${lines}\n`
}

// Builds both half-prompts. Everything above the field guidance is byte-identical
// between the two, so the halves share a cacheable prefix and — more importantly —
// see exactly the same facts, which is what keeps the two outputs consistent
// without either waiting on the other.
export function buildProsePrompts(answers, cost, programme, senseCheck, confidence, procurement = null) {
  const f1k = n => `£${(Math.round((n || 0) / 1000) * 1000).toLocaleString('en-GB')}`
  const f = n => `£${Math.round(n || 0).toLocaleString('en-GB')}`

  const q5_1 = Array.isArray(answers.q5_1_financialBenefit)
    ? answers.q5_1_financialBenefit.join(' | ')
    : (answers.q5_1_financialBenefit || '')
  // One rule for whether a Financial Case exists, shared with both renderers.
  const roi = calcRoi(answers, cost)
  const isROI = !!roi

  // Deterministic authority for term-time wording (item 6 of the café fit-out brief):
  // Q3.7 is free text the AI interprets, and each prose half used to reach its
  // own (sometimes contradictory) conclusion about whether works fall inside
  // or outside term-time from the same ambiguous wording. Q3.5's checkbox is
  // the one structured, unambiguous signal for this, so it — not the free
  // text — is what both halves are told to treat as authoritative. Since
  // October 2026 the signal is Q4.2a / Q4.2b (construction blackouts), which
  // the programme resolves against the workbook's Restrictions sheet.
  const workWin = programme && 'workWindow' in programme ? programme.workWindow : workWindow(answers)
  const windowLine = !workWin
    ? 'None — construction may run at any time of year. Do not describe the works as confined to holidays, vacations or term-time anywhere in the report, regardless of how the additional context below reads.'
    : `Yes — ${workWin.type === 'blackout' ? 'no work on site ' + workWin.labels.map(l => l.charAt(0).toLowerCase() + l.slice(1)).join('; ')
        + (workWin.periods.length ? ' (' + workWin.periods.map(p => p.from + ' to ' + p.to).join(', ') + ')' : '')
        : workWin.type === 'holidays' ? WORK_WINDOW.holidays.toLowerCase()
        : workWin.type === 'except' ? 'any time except ' + workWin.periods.map(p => p.from + ' to ' + p.to).join(', ')
        : 'only within ' + workWin.periods.map(p => p.from + ' to ' + p.to).join(', ')}. ${programme.workWindowNote || ''}`

  // Pre-calculated so the AI never computes a number — the same figures the
  // Financial Case box prints (calcRoi).
  const roiAnnual  = roi?.annual || 0
  const roiMid     = roi?.mid || 0
  const roiPayback = roi?.paybackYears || 0

  // Ground-truth quantities for every priced element. The AI uses these (and only
  // these) when it describes "how many" of anything — it must never guess a count.
  // Each line says where its quantity came from: the client's own figure, or
  // the workbook's estimate from the floor area and typical ratios.
  const qtyNote = li => li.qtySource === 'user' ? " (client's figure)" : ' (estimated)'
  const scopeLineBlock = (cost.lineItems || [])
    .filter(li => li.code !== 'PS')
    .map(li => `- ${li.description}: quantity ${li.qty} ${li.unit}${qtyNote(li)}`)
    .join('\n') || '- (no priced line items)'
  const belowLineBlock = (cost.belowLine?.items || []).length
    ? `\nPRICED BELOW THE CONSTRUCTION TOTAL (NRM1 group 12, other development costs — added to the project total, not the works):\n` +
      cost.belowLine.items.map(li => `- ${li.description}: quantity ${li.qty} ${li.unit}${qtyNote(li)}`).join('\n') + '\n'
    : ''

  // Items the user selected that were not costed, with the engine's reason.
  // The AI must note these in the scope assumptions so they are not lost.
  const excludedBlock = (cost.excludedNoQuantity || []).length
    ? `\nSELECTED BUT NOT COSTED (each is excluded from the estimate for the reason given — state in scopeAssumptions that it was selected but not priced, and why; do NOT invent a count or a rate):\n` +
      cost.excludedNoQuantity.map(e => `- ${e.description} (${e.reason})`).join('\n') + '\n'
    : ''

  // 'When selected' assumptions from the workbook rows the scope priced at.
  const scopeAssumptionBlock = (cost.scopeEffects?.assumptions || []).length
    ? `\nSCOPE ASSUMPTIONS FROM THE WORKBOOK (state each one in scopeAssumptions, in your own words, without adding figures):\n` +
      cost.scopeEffects.assumptions.map(a => `- ${a.item}: ${a.text}`).join('\n') + '\n'
    : ''

  // Item names, not Scope IDs — the codes mean nothing to a reader.
  const scopeNames = [...new Set([
    ...(cost.lineItems || []).filter(li => li.code !== 'PS').map(li => li.item || li.description),
    ...(cost.belowLine?.items || []).map(li => li.item || li.description),
    ...(cost.excludedNoQuantity || []).map(e => e.description),
  ])]

  const context = `Generate prose sections for a RIBA Stage 1 Feasibility Report by calling the tool you have been given.

CONFIDENCE GRADE (pre-computed deterministically — do NOT choose your own): Grade ${confidence.score} (${confidence.label})${confidence.reasons.length ? ` — drivers: ${confidence.reasons.join('; ')}` : ''}. State this grade in the executive summary.

PROJECT CONTEXT:
Name: ${answers.q1_0_projectName}
Type: ${answers.q1_2_projectType} | Postcode: ${answers.q1_1_postcode} | ${areaLabel(answers.q1_2_projectType)}: ${answers.q1_5_size} m²
Building use: ${answers.q1_3_buildingUse || 'Not stated'}${answers.q1_3_buildingUse === 'Other' && answers.q1_3_buildingUseOther ? ` (${answers.q1_3_buildingUseOther})` : ''} | Age: ${answers.q1_4_buildingAge || (!isQuestionShown('q1_4_buildingAge', answers.q1_2_projectType) ? 'N/A (no existing building)' : 'Not stated')}${answers.q1_2_storeys ? ` | Storeys: ${answers.q1_2_storeys}` : ''}
Specification level: ${specShown(answers, cost) ? cost.specLevel : 'Not asked for this project type — do not state one'} | Standards required: ${standardsList(answers).join(', ') || 'None stated'} | Level of intervention: ${cost.interventionLevel || 'Not applicable (not asked for this project type)'}${cost.constructionMethod === 'Modular' ? ' | Construction method: Modular' : ''}
Objective: ${answers.q2_1_objective || 'Not stated'}
Scope items: ${scopeNames.join(', ') || 'None specified'}

PRICED SCOPE LINE ITEMS (the exact quantities being costed — use these and ONLY these when describing how many of anything there is; do NOT quote the rates or line totals, those live in the table):
${scopeLineBlock}
${belowLineBlock}${excludedBlock}${scopeAssumptionBlock}Specialist / additional scope notes: ${typeof answers.q2_2_additionalScope === 'object' ? (answers.q2_2_additionalScope?.text || 'None') : (answers.q2_2_additionalScope || 'None')}
Standards and compliance requirements: ${answers.q2_5_standards || 'None stated'}${answers.q2_5_standardsOther ? ` (other, in the client's own words: ${answers.q2_5_standardsOther})` : ''}
Known issues: ${(answers.q3_1_knownIssues || []).join(', ') || 'None identified'}
Previous works and building history: ${answers.q3_2_recentWorks || answers.q3_2_previousWorks || 'Not stated'}
Surveys: ${Array.isArray(answers.q3_3_surveys) ? answers.q3_3_surveys.join(', ') : (answers.q3_3_surveys || 'Not stated')}${answers.q3_3_surveysOther ? ` (other: ${answers.q3_3_surveysOther})` : ''} | Planning: ${answers.q3_4_planningConsents || 'Not stated'}
Access constraints: ${(answers.q3_5_accessConstraints || []).join(', ') || 'None'}${answers.q3_5_accessConstraintsOther ? ` (other: ${answers.q3_5_accessConstraintsOther})` : ''}
Site and building context (Q3.8): ${(answers.q3_8_siteContext || []).join(', ') || 'Not stated'}
Construction window (authoritative — see system rule on construction windows): ${windowLine}
Occupation during works: ${answers.q3_6_occupation || 'Not stated'}
Additional context (supplementary detail only — must not contradict the authoritative construction window line above): ${answers.q3_7_additionalContext || 'None'}
Target date: ${answers.q4_1_targetDate || 'None specified'} | Budget (incl. fees & VAT): ${answers.q4_3_budget ? f(answers.q4_3_budget) : 'Not stated'}${senseCheck?.budget?.vatReason ? ` (VAT basis for the budget check: ${senseCheck.budget.vatReason})` : ''}
Client priorities, in the client's order of importance: ${(answers.q4_4_priorities || []).map((p, i) => `${i + 1}. ${p}`).join('; ') || 'Not stated'}
Funding source: ${answers.q4_7_funding || 'Not stated'}${answers.q4_7_funding === 'Other' && answers.q4_7_fundingOther ? ` (${answers.q4_7_fundingOther})` : ''}
Delivery: ${(() => { const plan = phasePlan(answers); return plan ? `Construction in ${plan.count} phases, ${plan.gapWeeks} week(s) between phases (client's figures; design, planning and tender run once)` : (answers.q4_6_phasing || 'Single phase') })()}
Design stage reached: ${answers.q4_5_designStage || 'Stage 0–1'}
Financial benefit: ${q5_1 || 'None'}
Annual benefit: ${answers.q5_2_annualBenefit ? f(answers.q5_2_annualBenefit) : 'N/A'}

PRE-CALCULATED COST DATA (do not change any of these figures):
BCIS region: ${cost.bcisRegion} | Factor: ${cost.bcisFactor}
Works cost mid: ${f1k(cost.works.mid)} (range: ${f1k(cost.works.low)} – ${f1k(cost.works.high)})
Construction cost mid: ${f1k(cost.construction.mid)}
${cost.belowLine?.mid > 0 ? `Other development costs below the construction total (NRM1 group 12, included in the total below): ${f1k(cost.belowLine.mid)}\n` : ''}Total project cost mid, EXCLUDING VAT: ${f1k(cost.total.mid)} (range: ${f1k(cost.total.low)} – ${f1k(cost.total.high)}) — always say "excluding VAT" with these figures, and never compare the budget with them: the budget comparison is BUDGET CHECK below, on its own figures
VAT (reference): ${cost.vatZeroRated ? 'none — new-build homes are zero-rated' : f1k(cost.vat)}
CLIENT-ENTERED QUANTITIES (the only figures you may call the client's own; every other quantity is estimated): ${(cost.lineItems || []).filter(l => l.qtySource === 'user').map(l => `${l.item || l.description}${l.option && l.option !== 'Standard' ? ` (${l.option})` : ''}: ${l.qty} ${l.unit || ''}`.trim()).join('; ') || 'none'}${officeSplitLine(cost) ? `
FLOOR SPLIT (state it as an assumption, in these terms): ${officeSplitLine(cost)}` : ''}
Prelims: ${cost.percentages.prelims}% | OH&P: ${cost.percentages.ohp}%
Professional fees: ${cost.percentages.fees}% | Dev costs: ${cost.percentages.devCosts}%
${cost.percentages.riskCategories
  ? `Risk allowance: ${cost.percentages.risk}% of base cost in the four NRM1 categories (${Object.values(cost.percentages.riskCategories).map(c => `${c.name.toLowerCase()} ${c.pct}%`).join(', ')}); there is no separate contingency — call it the risk allowance, never "contingency"`
  : `Risk allowance: ${cost.percentages.risk}% | Contingency: ${cost.percentages.contingency}%`}
Inflation: ${cost.percentages.inflation}% | Risk level: ${cost.percentages.riskLevel}
Estimate base date: ${cost.baseDate || 'the workbook issue date'}${cost.rangeApplied?.fromWorkbook ? ` | Range width set by confidence grade ${cost.rangeApplied.grade} (−${(Math.round((1 - cost.rangeApplied.low) * 1000) / 10)}% / +${(Math.round((cost.rangeApplied.high - 1) * 1000) / 10)}%)` : ''}
${buildUpPromptLines(cost).length
  ? `PERCENTAGE BUILD-UP (the workbook rules that produced each percentage above — you may cite a rule by its trigger to explain a percentage, but never restate, recompute or question the arithmetic):\n${buildUpPromptLines(cost).map(l => `- ${l}`).join('\n')}`
  : ''}
${senseCheck?.budget && senseCheck.budget.status !== 'none'
  ? `BUDGET CHECK (pre-computed — do NOT recompute; the only budget comparison you may make, using only these figures): ${senseCheck.budget.note}${senseCheck.budget.grossMid ? ` Gross mid-point as compared with the budget: ${f(senseCheck.budget.grossMid)}.` : ''}`
  : 'BUDGET CHECK: No budget figure was provided.'}

PRE-CALCULATED PROGRAMME DATA (do not change any of these figures):
Total weeks: ${programme.totalWeeks}${programme.floatWeeks > 0 ? ` (headline, including ${programme.floatWeeks} weeks programme float; best case without float ${programme.totalWeeksBestCase} weeks — always quote the ${programme.totalWeeks}-week headline as the programme)` : ''}
Surveys: ${programme.surveyWeeks} wks | Design: ${programme.designWeeks} wks | Tender: ${programme.tenderWeeks} wks
Construction: ${programme.constructionWeeks} wks | Handover: ${programme.handoverWeeks} wks
${procurement
  ? `Tender period: follows the preferred route to market in PROCUREMENT SUGGESTION below${programme.procurementNote ? ` — ${programme.procurementNote}` : ''}`
  : `Procurement route: ${programme.procurementRoute}${programme.procurementNote ? ` — ${programme.procurementNote}` : ''}\nContract form: ${programme.contractForm || 'not stated'} | Tender type: ${programme.tenderType || 'not stated'} | Design responsibility: ${programme.designResponsibility || 'not stated'}${programme.procurementRationale ? `\nProcurement rationale (from the decision table): ${programme.procurementRationale}` : ''}`}
Target status: ${programme.targetStatus} | ${programme.targetNote}${programme.programmeStartNote ? `\nProgramme start point: ${programme.programmeStartNote}` : ''}${programme.phasingNote ? `\nPhasing: ${programme.phasingNote}` : ''}${(programme.fastTrackOptions || []).length ? `\nPROGRAMME ACCELERATION OPTIONS (offered, NOT applied to the headline — you may recommend them in nextSteps or procurementConsiderations, always with their trade-off; never restate the headline as if one had been applied):\n${fastTrackLines(programme).map(l => `- ${l}`).join('\n')}` : ''}
${procurementPromptBlock(procurement)}${buildDeterministicSeedsBlock(answers, cost, senseCheck)}${answers.q6_2_instructions || answers.q6_2_reportInstructions ? `\nCUSTOM INSTRUCTIONS FROM CLIENT (apply these to your prose writing — tone, emphasis, audience focus):\n${answers.q6_2_instructions || answers.q6_2_reportInstructions}` : ''}
${senseCheck?.hasClientWarnings
  ? `\nSENSE CHECK WARNINGS (automatically detected — respond to these in your prose):\n` +
    senseCheck.clientWarnings.map(w =>
      `[${w.severity.toUpperCase()} / ${w.code}] ${w.message}`
    ).join('\n') +
    `\n\nInstructions for warnings:\n- HIGH warnings: flag prominently in the Executive Summary (the pre-computed confidence grade already reflects them).\n- MEDIUM warnings: include as a cost or programme risk entry in riskRegister with a verification recommendation.\n- LOW warnings: mention briefly in the costNarrative or procurementNarrative as a programme note.\n`
  : `\nSENSE CHECK: All automated checks passed — no anomalies detected.\n`
}
`

  // ── Call A: narrative ──────────────────────────────────────────────────────
  // Where this half would otherwise need the other's output (the headline risk,
  // the procurement route) it is pointed at the deterministic source instead, so
  // the two calls agree without either one blocking on the other.
  const narrativeGuidance = `Populate the tool arguments following this field guidance:
{
  "executiveSummary": "3 to 4 sentences. State project name, type, location, GIFA, objective. Quote total cost as ${f1k(cost.total.low)} to ${f1k(cost.total.high)} (excluding VAT). State the pre-computed confidence grade and target date status. Name the single most material risk in one phrase, taken from the known issues, access constraints, DETERMINISTIC RISK SEEDS and SENSE CHECK WARNINGS above — do not introduce a risk that none of those support.",
  "keyFindings": [
    "One sentence. Start with the single most important cost or programme finding.",
    "One sentence. State whether the target date appears achievable on this indicative programme, with reason, using the target status and wording given (appears achievable / is unlikely to be achievable).",
    ${senseCheck?.budget && senseCheck.budget.status !== 'none'
      ? `"One sentence. State whether the stated budget appears sufficient against the indicative estimate, using the BUDGET CHECK verdict (${senseCheck.budget.status}) in its measured wording and citing the pre-computed margin or shortfall — do NOT recompute it.",`
      : `"One sentence. State the most important scope, specification or building-condition point.",`}
    "One sentence. Name the most significant risk or survey gap.",
    ${procurement
      ? `"One sentence. Name the preferred procurement option from PROCUREMENT SUGGESTION (route '${procurement.preferred.route.name}' with '${procurement.preferred.model.name}') as an option for the client to consider, and the single driver that most favours it."`
      : `"One sentence. State the recommended procurement route — use exactly '${programme.procurementRoute}' — and why it suits this project."`}
  ],
  "scopeAssumptions": [
    "Assumption 1 — one sentence. Ground it in the provided inputs; where you cite a quantity, use the exact figure from PRICED SCOPE LINE ITEMS.",
    "Assumption 2 — one sentence. Do not state that any scoped item is already complete, recently replaced, or unnecessary, and do not invent dates or prior works.",
    "Assumption 3 — one sentence."
  ],
  "costNarrative": "3 short sentences, about 55 words (never more than 65), placed directly above the works cost table: explain what drives the works cost for this project. Do not quote any number — the numbers are in the table.",
  "roiNarrative": "${!isROI ? 'No ROI analysis applies to this project — return an empty string for this field and write nothing else in it.'
    : roiPayback ? `Write 2 sentences. Use these pre-calculated figures verbatim — do NOT recompute: project cost mid-point ${f1k(roiMid)}, annual benefit ${f(roiAnnual)}, simple payback ${roiPayback} years. State the simple payback, then identify the key financial risk.`
    : `Write 2 sentences. The client expects ${roi.benefits.join(' and ').toLowerCase()} but gave no annual figure, so no payback can be calculated. Say what that benefit depends on for this project, and that an annual figure is needed at Stage 2 to test the payback against the project cost mid-point of ${f1k(roiMid)}. Quote no other figure.`}",
  "constraints": [
    {"category": "Planning|Access|Programme|Technical|Financial|Regulatory", "title": "Short title", "text": "One-sentence impact statement."}
  ],
  "nextSteps": [
    "Next step 1 — most urgent action",
    "Next step 2",
    "Next step 3",
    "Next step 4",
    "Next step 5"
  ]
}`

  // ── Call B: risk register + procurement ────────────────────────────────────
  const riskGuidance = `Populate the tool arguments following this field guidance:
{
  "riskRegister": [
    {
      "ref": "R01",
      "category": "Cost|Programme|Technical|Procurement|Regulatory|Health & Safety",
      "description": "One sentence describing the risk. Name the triggering answer in words, never a question number.",
      "likelihood": "High|Medium|Low",
      "impact": "High|Medium|Low",
      "rating": "High|Medium|Low",
      "mitigation": "One sentence specific mitigation action.",
      "seedRef": "The seed's Ref code (e.g. ACC-B) for entries from DETERMINISTIC RISK SEEDS; NONE for all other risks."
    }
  ],
${procurement ? `  "procurementNarrative": "2 sentences, using only PROCUREMENT SUGGESTION. First: why the preferred option (route, commercial model, route to market) fits this project's drivers, drawing on its 'Best when' text. Second: when the alternative would be the better choice. Present both as options for the client to consider with their advisers, never as a decision or a recommendation.",
  "procurementConsiderations": ["One watch-out for the preferred option, from the 'Watch-outs' of its route, commercial model or route to market", "A second, from a different one of those three", "A third: the contract notes, or the alternative's main watch-out. Each consideration makes a different point, and none repeats the procurementConflicts sentence"],
  "procurementConflicts": ["Only where a characteristic of the preferred option bears on one of the client's lower-ranked priorities (${(answers.q4_4_priorities || []).slice(1).join(', ') || 'none'}): one sentence stating that characteristic neutrally and why it arises, in measured words (can, typically, may) — in the style of 'Two-stage procurement can provide less price certainty at the point of entering the second stage, as the final contract price is typically developed and agreed later.' That example shows the style only: write about the preferred option actually given, and reuse its wording only if that option is two-stage. Never say it conflicts with, contradicts or undermines the client's priorities. Otherwise an empty array."]`
  : `  "procurementNarrative": "2 sentences. Explain why the route '${programme.procurementRoute}' suits this project's type, value and programme, AND how it serves the client's stated priorities (${(answers.q4_4_priorities || []).join(', ') || 'not stated'}).",
  "procurementConsiderations": ["Commercial consideration 1", "Commercial consideration 2", "Commercial consideration 3"],
  "procurementConflicts": []`}
}`

  return {
    narrativePrompt: `${context}\n${narrativeGuidance}\n\n${limitsPromptBlock(HALF_FIELDS.narrative)}`,
    riskPrompt: `${context}\n${riskGuidance}\n\n${limitsPromptBlock(HALF_FIELDS.risk)}`,
    isROI,
  }
}

// Merges the two completed halves into the single flat `aiProse` object that
// reportBuilder.js and ReportRenderer.jsx expect — unchanged from before the
// two-phase split. The schemas are disjoint so the merge is order-independent.
export function finaliseProse(parts, isROI, confidence, answers, cost, senseCheck) {
  const prose = Object.assign({}, parts.narrative, parts.risk)

  // Whether an ROI section exists is decided in code, not by the model. The
  // schema requires the key, so a non-ROI project asks for an empty string —
  // and a model that fills it anyway would put an ROI section in the report
  // that the deterministic data does not support. Blank it rather than trust it.
  if (!isROI) prose.roiNarrative = ''

  ensureSeedRisks(prose, answers, cost, senseCheck)
  prose.confidenceScore = confidence.score
  prose.confidenceLabel = confidence.label
  return prose
}

// Dev-only fallback used by generate-report when KV is not configured (so the
// two-phase split has no shared state channel to resume across requests).
// Reproduces the old single-invocation behaviour: both halves run one after
// the other inside this same request, bounded by one shared deadline.
export async function runProseSequential(answers, cost, programme, senseCheck, deadline, procurement = null) {
  const confidence = computeConfidence(answers, cost, senseCheck)
  const { narrativePrompt, riskPrompt, isROI } = buildProsePrompts(answers, cost, programme, senseCheck, confidence, procurement)
  const prompts = { narrative: narrativePrompt, risk: riskPrompt }
  const parts = {}
  for (const half of PROSE_ORDER) {
    parts[half] = await requestProseHalf(half, prompts[half], deadline, { procurement, vatGuard: vatGuardFor(answers, cost, senseCheck) })
  }
  return finaliseProse(parts, isROI, confidence, answers, cost, senseCheck)
}
