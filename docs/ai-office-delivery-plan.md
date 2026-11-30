# Projento AI Office — delivery plan and Sol handover

**30 November 2026 • Engineering baseline** [pilot PR #77 at bebda6b](https://github.com/MNKayali/estates-ai-tool/pull/77). Build on the pilot branch. The office is private. Keep real business records and customer information out of the repository.

## The owner experience

Nabil gives Omar an outcome by voice or text. Omar maintains one company business plan and explains how each specialist's work contributes to it. At each review Nabil can see what changed, what is blocked, what needs his decision, and what actually happened after he authorised action. One conversation and one decision inbox should be enough for an ordinary visit.

## What the pilot already does

- The strategy flow consults specialists, asks Omar for a proposal and sends it to Emma. Approval creates internal assignments. Within an assignment, later stages can use earlier contributions. Across assignments, agents generally see short summaries. Sources: lib/office/goals.mjs, run-stage.mjs and roles.mjs.
- In lib/office/manage.mjs a delivery reaching owner review is immediately filed. The existing owner decision records acceptance as completion. These behaviours collapse draft acceptance, permission to implement and acceptance of an implemented result.
- app/api/office/route.js selects the first three eligible assignments per scheduling pass. A started run can continue after the page closes, but app/office/Office.jsx asks the server to resume every eight seconds. Repeated unattended runs need a durable trigger.
- Voice and typing exist in teammate chat. On this commit the home goal form is text-only. The work board, approvals and team views already exist. Reuse them. The office provider can return structured text but has no live research tool.

## Build in this order

### 1. Make approvals trustworthy — first coding handover

Stop auto-filing a newly reviewed internal draft. For each version, capture Emma's independent PASS, Omar's recommendation, and Nabil's explicit decision. A change request returns to the lead with feedback, creates a new version, and requires both checks again. Bind each decision to the version and scope displayed, reject stale or repeated decisions, and update parent status consistently. Continue supporting older records and distinguish previously auto-filed items from owner-accepted work. Preserve earlier audit history.

Use explicit wording for plan approval (internal preparation), draft acceptance, authority to implement the identified action, and final acceptance of the actual result. The first increment must fix draft review and must never confer implementation authority. In the later implementation flow, record the authorised action, exact version, destination and executor. A changed proposal needs fresh authority. Keep a result or link, date and verification against the agreed criteria. Only then offer final acceptance or a request for adjustments. Initially the executor can be a person who records the evidence. External publishing, sending, purchasing and production deployment each require an explicitly supported and authorised action.

**First increment passes when** a new draft waits on Nabil's desk after Emma and Omar finish, requesting changes produces a fresh review, acceptance records the exact version, a duplicate or stale decision has no effect, and accepting an internal draft cannot imply that anything was implemented. Existing records still open. Exercise the real owner API path and truthful dashboard labels, including the parent's status.

**Follow-on increment for implementation:** require an explicit positive Emma sign-off and positive Omar sign-off for the exact proposed action, followed by Nabil’s “Authorise implementation”. A written recommendation alone is insufficient. Test a changed proposal, a refusal by either reviewer, a declined owner decision and a duplicate execution request. Each must prevent execution. For an authorised trial, record a verifiable result and present “Accept result” and “Request adjustment”. Measure business impact separately. For example, an approved LinkedIn post, a published post with a link and a completed feasibility report attributable to that post are three different facts.

### 2. Keep several workstreams progressing while the office is closed

Reuse current persisted office state, worker locks and usage accounting. Add a server-side wake-up and a fair queue of eligible work. Keep the browser responsible for displaying progress. Handle interruptions, duplicates, expired claims, evidence blockers and manual pause. Configurable limits must cover simultaneous workers, paid calls and spend; separate a planned pause from a failure and reserve capacity for owner conversation. Verify host schedule availability and account cost before enabling it. Use isolated test storage and scripted replies before any paid pilot.

**Acceptance:** submit five eligible assignments, close every browser, interrupt one worker and issue a duplicate wake-up. All eligible assignments eventually advance within configured limits. Blocked work and owner decisions stay put. Reopening the office shows genuine saved handovers.

### 3. Give the team research evidence and shared deliverables

Give Sarah a bounded, read-only public research capability, with dated source links and short evidence notes attached to a finding. Daniel and Ahmed can reference that same finding and exact deliverable version. A dependent task can wait for the finding or flag that its source changed. Mark claims as observed, inferred or still unknown. Record provider failure and missing sources honestly. Require explicit configuration and a usage allowance for paid searches. Protect the existing workbook-driven figures in Projento reports.

**Acceptance:** Sarah files a sourced competitor finding. Daniel uses that exact source in a report improvement proposal without Nabil copying it across. Emma can open the evidence, challenge a claim and send it for revision. When research is unavailable, the team records the gap.

### 4. Make Omar accountable for the whole business

Omar owns one versioned 90-day company plan. Cover the first UK customer segment and buyer, how they handle RIBA Stage 0–1 feasibility today, alternatives, why Projento would be chosen, routes to market, product priorities, free-to-paid proposition, likely costs and capacity, risks, owners and success measures. Link each task to a plan objective and keep proposals, approved changes and observed results visible. A plan for the whole company can have more workstreams than the pilot's three-objective input box.

Opening brief: reuse the existing visit and report aggregates behind app/api/admin/overview/route.js and lib/visits.js. Give Omar only dated totals and measurement coverage. Keep individual account records out of his inputs. Verify what each total counts before interpreting it. Where traffic is reported as low, test that hypothesis against coverage and available observations. Unknown and measured zero must stay distinct. Sarah researches demand and channels, Daniel reviews report value against a genuine sample, Ahmed checks measurement and delivery effort. Omar recommends one initial customer segment, one affordable acquisition experiment, its decision rule and what to defer. Emma challenges evidence and assumptions before Nabil approves any implementation.

Every few days, Omar reviews all workstreams together, identifies one priority opportunity or intervention, and recommends continuing, changing or stopping work. Proposed starting cadence: every three days, configurable. Save a briefing only once per review window, even after retries. Use a no-change summary when there is no meaningful new evidence. Check for an existing management review before enabling notifications, to avoid duplicate reports.

**Acceptance:** with sparse analytics, Omar produces a company-wide proposal with explicit gaps, assigns connected actions and returns one consolidated briefing. No invented visits, conversions, revenue, customer feedback or success claims.

### 5. Make the dashboard the front door

Home should answer four questions: what changed since my last review, who is doing what and why, what needs my decision, and what has been delivered? Put a single editable voice/text input for Omar on home. Make a discussion distinguishable from a request to create a goal. Dictation produces editable text before submission. Provide typing when microphone access is unavailable.

Each workstream shows the business objective, accountable lead, current step, most recent meaningful update, next milestone and blocker. Open its source, draft or direct conversation with the responsible teammate in one action. The decision screen shows the exact item/version, Emma's finding, Omar's recommendation and what each button authorises. Put meetings, usage and organisation behind secondary navigation. Display filed drafts, implemented work and owner-accepted results under accurate labels.

**Acceptance:** on a phone, Nabil can dictate or type a goal, find a specialist's objective, see a change since the last review, inspect a blocked task, request a revision and later accept an evidenced result. Verify with an actual mobile browser and distinguish scripted speech checks from a real microphone trial.

## Release and handover

Sol Medium starts with package 1 on a separate review branch based on the pinned pilot. Read repository instructions, run the office regression tests and test changed UI/API behaviour. Preserve unrelated work. Submit a reviewable change with the passing checks, exact limitations and the next package. Keep integrations, production deployment, spending and provider credentials under owner control. Subsequent increments follow this plan; test the full chain with five workstreams in an isolated environment before proposing release.
