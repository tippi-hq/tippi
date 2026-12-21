# Agent Working Principles

As of 2026-12-14 · Naveen Gupta

Living doc: https://claude.ai/artifact/LeAFJfuoNAsmR8eZ9wwNdj

**v1 builds a subset** (decided 2026-12-15; see the v1 scope in `prd-v1.md`). In v1, Release is set by the chat's permission mode (SAFE-2, SAFE-5, decided 2026-12-19): in Manual, an external effect is released by the user's approval in the chat the first time each action is used there; in Auto, the agent releases its own work and asks only when it judges an action risky. Approving an action releases it, and what it covers, for the rest of the chat or, if the user picks Always in this project, in every chat of the project: it runs then, and the agent carries on with its result. The proactive intern, the proactivity ladder, the shadow week, speculative work, and budgets are deferred after v1.

## Vision

We are building WordPress for AI agents: an open-source agent platform that SMBs and enterprises own, simple enough for non-technical teams and open enough to plug in any data or system.

- **Thesis:** LLMs get cheaper and converge in intelligence. The model becomes a commodity; the control layer becomes the value.
- **Ownership:** customers own their agents, data, memory and learned judgment, and can take them anywhere.
- **Model-agnostic:** swap models the way WordPress users swap hosts.

### Hire, don't build

Users don't draw workflows. They hire an agent and give it:

| Element | Meaning |
| --- | --- |
| Job description | What it owns and what "done" means |
| Access | Which systems and data it can touch |
| Authority | What it does alone vs. what needs sign-off |
| Manager | Who it reports and escalates to |
| Budget | Time, money and compute it may spend |

### Core vs plugins

**Core (never a plugin):** running agents, identity and permissions, approvals, audit trail, memory, scheduling, budgets. Governance lives in core so enterprises can trust it.

**Plugins:**

1. **Connectors:** data and systems (CRM, ERP, databases, files)
2. **Skills:** know-how (how *we* handle refunds, our tone)
3. **Roles:** ready-made agents, the equivalent of themes
4. **Channels:** where agents live (Slack, email, WhatsApp, web)
5. **Models:** any LLM, cloud or local

Every plugin declares the permissions it uses, and the user approves them like phone app permissions.

## Core loop: everything is a task

Every unit of agent work is a task: a chat reply, punching an invoice and watching for overdue payments all run through the same loop.

### Task anatomy

| Field | Meaning |
| --- | --- |
| Goal | What the task is trying to achieve |
| Done when | How it knows it is finished |
| Trigger | What started it: a user, a stream event, a schedule, the agent itself, or another agent |
| Owner | The human it reports and escalates to |
| Scope | What it may read and what it may do |
| Budget | Limits on attention, money and compute |
| Expiry | When its result or its data goes stale |

### The 4 stages

**Frame → Work → Check → Release**, ending with a record.

| Stage | Question it answers | Owner |
| --- | --- | --- |
| Frame | What are we doing, and what counts as done? | Human-owned, agent-drafted |
| Work | How do we do it? Plan, act, create child tasks, delegate, wait at checkpoints, adjust | Agent |
| Check | Is it right, and is the data still fresh? | Agent or independent reviewer |
| Release | May it go out? | Trust ladder or human (v1: always the user, in the chat) |

Trigger is a field in the task anatomy, not a stage: every task starts at Frame. Planning is part of Work, not a stage of its own.

Two splits stay on purpose:

- **Frame vs Work = what vs how.** The goal belongs to the human, the method to the agent. The agent can change how, never what.
- **Check vs Release = quality vs permission.** "It's good" never means "it may ship".

### The record

Every task ends by leaving a record: what was asked, what was done, the approach taken, the reaction, and a hook for the outcome. It is the only learning-related part inside the loop.

### Learning is a standing task

Learning runs outside the loop as a long-running task, like watching.

- **Input:** task records and outcomes
- **Output:** proposed rules, trust changes and workflow suggestions
- **Release gate:** every new rule goes to the human to confirm
- **Swappable:** it can be replaced or switched off without touching the core loop

It sits outside because one task is too small to learn from, outcomes arrive after the task has closed, and learning would slow every task for no gain to that task.

### States

Created → Running → Waiting → Done, or Failed, Expired or Discarded.

**Waiting is the key state.** A task can sleep for minutes or weeks for an approval, a reply, a date or another agent, then resume exactly where it stopped. If the human isn't available, the task waits indefinitely. On waking it re-runs Check, because its data may have gone stale. A task that stopped mid-Work for an approval resumes Work instead, from its journal, and the approved action's result is its fresh data.

### Moving between stages

Forward is the default. Backward is always allowed and always recorded with a one-line reason. A task jumps to the earliest stage the discovery affects, and no further.

| Discovery | Jump to |
| --- | --- |
| A missing fact or the wrong approach | Work |
| A wrong goal or a missing critical input | Frame; the owner confirms if the goal itself changes |
| Data changed before release | Check |
| An input only a human has | Waiting |
| An input another agent has | Ask or Assign, then Waiting |
| The user rejects the result | Wherever the rejection points: "wrong audience" → Frame, "too long" → Work |

Backward jumps:

- Nothing is thrown away. Only work that depended on what changed is redone.
- 3 bounces back to the same stage → stop and escalate to the human with what was tried.
- Jumps count against the budget.
- A child task that finds its parent's frame wrong escalates to the parent's Frame. It never overrides it.

Skipping forward:

- Planning inside Work can be minimal for single-step tasks.
- Check is never skipped. Its depth scales with the stakes.
- Release is never skipped for anything with an external effect.

### Built-in mechanics

- **Child tasks:** Work can create child tasks (same agent) and delegated tasks (another agent, within its scope and the limits given). Each runs the same loop, at any depth.
- **Checkpoints:** waiting states inside Work, placed where a wrong direction is most expensive to fix and cheapest to review.
- **Re-entry:** feedback jumps back to the stage it belongs to, never a restart.
- **Versioned outputs:** every stage leaves a saved result, so throwaway work is cheap and resuming is exact.

### Rules at every stage

- **Stoppable:** any task can be paused, resumed or killed at any stage.
- **Explainable:** every stage records what it did and why.
- **Budget-checked:** between stages, not only at the end.
- **Data, never orders:** stream content informs a task, never instructs it.
- **Children never widen:** a child or delegated task never gets more permissions than its parent.

### One loop, any task

| Stage | Chat reply | Punch invoice | Watch payments |
| --- | --- | --- | --- |
| Frame | Understand the question | Identify vendor and amount | Goal: no invoice overdue more than 7 days |
| Work | Look things up, write the reply | Extract the details, match the purchase order | Scan billing and email |
| Check | Is the answer grounded? | Do totals add up? Is it a duplicate? | Is the finding real and new? |
| Release | Send the reply (always allowed) | Post to accounts (approval until trusted) | Create a child task: "chase invoice #42" |
| Record | Was the reply useful? | The user's edits | Which findings mattered |

Proactivity is not a separate system: a watching task is a long-running task whose output is new tasks.

### Worked example: a writer agent publishing a blog article

- **Goal:** publish an article on a topic. **Done when:** published, matches the brief and brand voice, every claim sourced, SEO-ready.
- **Frame:** the brief draws on facts, voice rules, the ledger and stream data. The angle is the riskiest choice, so the agent branches into 3 angles instead of asking.
- **Work:** the agent plans child tasks, each running the full loop:
    1. Research: sources, facts, data points
    2. Angle and outline: 3 options, then a checkpoint where the user picks one
    3. Draft: section by section
    4. Review: independent critique against the brief, voice and facts
    5. Visuals: header image, diagrams
    6. SEO: title, meta description, internal links
    7. Publish: push to the CMS through the release gate
    8. Track: performance at 7 and 30 days
- **Check:** each child checks itself, and the Review child judges the draft. The agent never grades its own work.
- **Release:** publishing passes the trust ladder: draft, approve, publish. Once trusted, the agent publishes and tells the user.
- **Record:** the user's edits and the angle picked are recorded. The learning task turns edits into voice rules, and Track's traffic and rankings show which angles work.

Result: two human touches, the angle checkpoint and the publish gate.

## Multi-agent: open requests

Agents work as colleagues, with no org chart: any agent can make a request of any other, and the receiving agent decides.

### Three interactions

| Interaction | Meaning | Example |
| --- | --- | --- |
| Assign | "Please do this": creates a task for another agent | Writer asks Design for a header image |
| Ask | "What do you know?": a query, no task created | Writer asks Sales for the top customer objections this quarter |
| Announce | "This happened": a stream event for any agent listening | Writer announces "published"; Social creates its own promo task |

One agent's output is another agent's data stream, so no hard-wired coordination is needed.

### Principles

1. **The task anatomy is the protocol.** An assigned task carries the same fields as any task: goal, done when, owner, scope, budget, expiry.
2. **Every task traces back to a human.** Each task carries its chain of reasons back to a human at the root. A task with no human root does not run.
3. **Requests, not commands.** The receiving agent judges a request against its own role and scope, then accepts, declines, negotiates ("by Friday, not today") or escalates. Only humans give orders.
4. **Delegation never increases authority.** An action is allowed only if both the requester's chain and the receiver's own scope allow it.
5. **The requester pays, and budgets shrink.** Delegated work draws on the requester's budget, and every hand-off passes on less than it received, so work cannot bounce forever or explode into tasks.
6. **Shared facts, owned judgment.** Facts about customers, orders and other entities are readable by every agent. Judgment belongs to the agent that owns the domain: read the data, ask the owner.

### Discovery

Agents find each other through a capability directory: what each agent does and which requests it accepts. It is a directory, not a hierarchy.

### Conflicts

When agents disagree (Sales wants a discount, Finance says no), the conflict goes to the human at the root of the task chain, with both positions side by side. Agents never overrule each other.

### Blog example, multi-agent

Writer asks SEO for keywords, assigns the header image to Design, asks Sales for objections, publishes through the release gate, then announces "published". Social creates a promo task on its own, and Analytics reports 30-day performance back into Writer's learning. Five agents, two human touches.

## Proactive intern *(deferred after v1)*

The agent behaves like a good intern: it notices things, shows up with work already started, and earns more freedom over time. Chat is one channel, not the operating mode.

**Watching loop (every vertical, runs as a long-running task):** Watch → Notice → Decide → Act or propose. Each pass is an ordinary task through Frame → Work → Check → Release; findings become new tasks. Learning happens in the separate learning task, not inside this loop.

1. **Anchored to goals.** The agent holds standing goals, for example "no lead goes cold for more than 48 hours". Everything it notices is checked against them.
2. **Missing things are signals.** An unpaid invoice, a reply that never came, a promise nobody kept.
3. **Worth-raising test.** Raise something only if it is relevant, actionable, timely and new. Otherwise stay silent.
4. **Bring answers, not questions.** Every flag comes with a draft, an option or a recommendation.
5. **Proactivity ladder, per action type.** Each type climbs or drops on its own track record.
6. **Attention budget.** Digests by default (morning brief, end of day). Interrupt only for urgent and important. Respect quiet hours.
7. **Closes loops.** Tracks promises made in conversations by the user, team or customers, and follows up.
8. **Feeds the learning task.** Each item's reaction (accepted, edited, rejected or ignored) goes into its record. The learning task turns repeated patterns into proposed rules that the owner confirms. Every proactive item shows why it was raised.

### Proactivity ladder

1. Notice
2. Suggest
3. Draft
4. Do it, then tell
5. Do it quietly

A payment reminder can reach step 4 while a refund stays at step 2.

### Onboarding like a real intern

- **Week 1, shadow mode:** the agent watches and reports what it *would* have done. Nothing executes.
- **Week 2 onward, drafts:** the user approves with one tap.
- **Later, routine work alone:** earned trust unlocks autonomy one action type at a time.

### Failure modes to design against

| Failure | Guard |
| --- | --- |
| Too many low-value nudges | Worth-raising test and attention budget |
| Feels creepy | Show what it watches; sensors can be turned off |
| Overreach | Ladder plus declared scope |
| Stale nudges | Re-check before raising |

## Autonomous high-value work *(deferred after v1)*

Proactive means the agent understands the data and does high-value work without being asked, then wows the user with results drawn from several data streams.

### Work freely, release carefully

- **Internal work is fully autonomous:** analysis, research, drafts, prep, plans. It is reversible and nothing leaves the building.
- **External effects go through the ladder:** sending, paying, changing records, contacting customers.

### Finding high-value work

1. **Link entities across streams.** Recognize the same customer, deal, product or person in CRM, email, support, billing and analytics.
2. **Look for six patterns that work in any vertical:**
    - **Contradictions:** CRM says happy, support says angry
    - **Combined signals:** usage down, tickets up, renewal in 30 days
    - **Dropped follow-ups:** a promise in email, no action in the system
    - **Trends:** slow drift nobody noticed
    - **Anomalies:** sudden breaks from normal
    - **Opportunities:** demand in one stream, supply in another
3. **Rank by value:** impact × confidence × human time saved, weighed against standing goals.
4. **Spend cheap compute to save expensive human time.**

### The wow

Every finding has the same shape: **a finding + evidence from more than one stream + work already done + one decision for the human.**

**Time to wow:** within the first hour of connecting data, the agent delivers a discovery report of 3 to 5 findings, each with the work done. It is the demo, the pitch and the hook.

### Guardrails

- **Precision over recall,** especially early. One false finding costs more trust than five good ones earn.
- **Evidence for every claim,** linked to the source.
- **Confidence shown;** low-confidence findings are framed as questions.
- **Re-check before presenting,** since the data may have changed.
- **Compute budget** for work done ahead of time.

## Speculative work *(deferred after v1)*

The agent does the work before it knows the approach is right. Cheap compute makes being wrong cheap; only the user's attention is expensive.

- **Work first, ask later:** do the task, then show the result.
- **Branch when unsure:** if the user's preference is unclear, build 2 to 3 approaches, show the best, keep the others one tap away.
- **Narrow as it learns:** three options early, one once taste is known.
- **Rejecting is free:** one tap to discard, no reason required.

### Freshness

Speculative work expires. Work done on stale data is worse than no work.

- Every piece of work records **when its input data was read**.
- Each data stream has a **staleness window** (a bank balance goes stale in hours, a contract in months).
- Before presenting, the agent **re-checks its inputs**. If they changed materially, it re-runs or discards the work.
- Work past its expiry is never shown as current.

## Cost hierarchy

User attention is the most expensive resource, then real money, then compute.

1. **User attention:** every interruption, review and decision
2. **Real money:** purchases, paid services, refunds
3. **Compute:** model calls, speculative work

**Rule:** spend compute to save money; spend money (with permission) to save attention; never the reverse.

## Taste ledger

The taste ledger is the agent's memory of experience: a record of every piece of work and how the user reacted. It sits alongside the other memory layers:

- **Facts:** what is true about the business and its people
- **Experience (the ledger):** what was tried and how it landed
- **Rules:** patterns from the ledger that the user confirmed

### What each entry records

| Field | Example |
| --- | --- |
| Task | Overdue invoice reminder |
| Approach | Firm tone, mentions late fee |
| Reaction | Accepted / edited / rejected / ignored |
| Reason (optional, one tap) | "Too aggressive for long-time clients" |
| Context | Client of 3+ years, first time late |

### Why it is the moat

- **Customer-owned:** it captures the company's unwritten rules, which fits the own-your-stack positioning.
- **Model-independent:** swap the LLM and the ledger stays. If models converge, the ledger is the asset.
- **Compounding:** the agent improves every week without configuration.
- **Explains itself:** "I didn't suggest a discount because you turned that down 3 times in March."
- **Feeds the ladder:** approvals move an action type up; rejections teach taste.

### Traps

- **Ignored is not rejected.** Silence is weak evidence.
- **No rule from one example.** A rule needs a repeated pattern.
- **Recency matters.** Recent signals outweigh old ones; users can see and delete what was learned.
- **Retention policy.** Rejected drafts may hold sensitive data.
- **Branch only when unsure.** Cheap is not free.

## Open questions

| Question | Current lean |
| --- | --- |
| Standing goals: derived from installed plugins and data, or set at hiring? | Agent proposes during shadow week, user confirms |
| High-value work backlog: visible and steerable, or agent-owned? | Visible and steerable |
| Learned rules: explained, or applied quietly? | Explain and confirm |
| First wedge: one killer role, or platform with templates? | Undecided |
| Chat: one task per message, or one per conversation? | One task per message; the conversation is shared context |
| Is Check required for every task? | Yes, with depth scaled to the stakes |
| Who places checkpoints inside a task? | Role template sets defaults; earned trust removes them over time |
| Backward jumps: shown to the user live, or only in the task history? | History only, plus surfacing jumps back to Frame and escalations |
| Plugin system: how plugins extend the core | In discussion |
| Data streams: what counts as a stream and how streams feed the core | In discussion, to be added |
