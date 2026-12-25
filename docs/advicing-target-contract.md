# Advicing target contract

**Purpose:** Define accepted Hapsland behavior at the agent-runtime boundary.
**Audience:** Contributors, including coding agents; Product and specification owners.
**Status:** Accepted target; implementation and installed support are separately evidenced.
**Authority:** Accepted product contract.
**Expected use:** Resolve intended behavior and assess implementation against the accepted advice, work, and delivery contract.
**Lifecycle:** Maintained through explicit accepted behavior amendments. Review whenever an owner changes advicee identity, admission, review, delivery, or finish semantics; update linked implementation/support evidence without treating it as a contract amendment.

**Status: accepted target behavior, not an implementation or support claim.** This
document says what Hapsland must do at the agent-runtime boundary. The candidate
production path implements parts of it; the [implementation and evidence
status](https://github.com/dearlordylord/hapsland/blob/6d6f1617c1942faa56e39781684bf0e6c78f62f5/evidence/advicing-linux/README.md) identifies observed behavior and
remaining gaps. The distribution runtime and platform targets are summarized in
the [runtime and platform support guide](installed-release-compatibility.md); host-specific
requirements and observed limits remain in their installation guides. Terms have
their canonical meanings in the [product vocabulary](../CONTEXT.md).

## Outcome and observation boundary

An attributed agent edit can yield an actionable Jev finding, advice submitted
to that same agent, a later agent repair, and a clear follow-up evaluation. These
are separate observations. Completion of Jev work, collection by Hapsland,
submission to an agent runtime, model visibility, and a repair edit must never be
inferred from one another. A completed output write establishes submission only.
An unavailable, interrupted, or discarded evaluation is never reported as clear.

### Correctness and transient work loss

**Owner decision, 2026-10-08:** Corner-case loss of transient review work,
pending advice, or in-memory round state is acceptable as long as Hapsland
remains correct. Preserving that work is not a general business requirement.
Interruption, recovery, and resident replacement may abandon transient state.

Lost or incomplete work is never reported as a clear review or successful
delivery. Surviving output still requires valid recipient, source, freshness,
and ownership checks. Obsolete state cannot authorize work or output in a
replacement lifetime. This principle concerns Hapsland's transient review state,
not the user's source files, configuration, or credentials.

Prefer simpler correct designs over persistence, replay, migration, or seamless
handover introduced solely to prevent permitted corner-case loss. Stronger
continuity guarantees must be explicitly scoped in their owning contract.

For every agent runtime, the normal delivery boundary is Hapsland's submission;
Hapsland does not wait for an acknowledgment or reply from the agent. Internal
delivery acknowledgments are Hapsland bookkeeping, not agent replies.

The installed composed path uses the same resident delivery module for Codex CLI,
Claude Code, and Pi. Native hooks translate runtime events and response formats; they
do not own another review queue, reconstruct reviews from the filesystem, or call
Jev to produce delivery output. The resident owns admitted work, pending advice,
leases, source-free operational failure records, expiry, finish decisions, and virtual-round resources. There is
one installed delivery behavior, without a legacy/composed mode selector.

### Agent-facing sequence

In an ordinary agent-runtime cycle, the user gives an agent work to
do. Before an eligible edit tool runs, Hapsland's pre-edit hook asks the resident
to register that edit attempt. After the tool edits a file, the synchronous
post-edit hook reports the result. The first accepted edit opens the advicee's
virtual round. Review then runs in the resident; the agent can receive advice
after an edit or when it tries to finish. Codex also uses a background hook;
Claude does not install or collect advice through an asynchronous PostToolUse hook.

When the agent tries to finish, its Stop hook gives Hapsland limited time
to complete admitted reviews. A continue-with-advice response asks the agent
to work on that advice and keeps the same virtual round open. The agent can edit
and try to finish again. An allow-finish response closes the virtual round. A
round without a Stop also closes after its configured period of full
quiescence. This needs no agent runtime response.
Another runtime Stop invocation cannot reopen it. A later user message or
runtime turn change does not open a virtual round by itself; a later accepted
edit does. The runtime can still report an event after Hapsland closes its
virtual round, because the runtime's own turn boundary is separate.

### Agent response is controlled by its instructions

Hapsland submits advice and can request a continuation within the configured limit; it does not
compel the agent to implement a finding. The agent decides how to respond under
its governing instructions. A user can instruct it to follow reviews or to
ignore them. Hapsland does not override that choice. An agent's decision not to
repair is not, by itself, a delivery failure; nor does submission prove that the
agent saw the advice and chose to ignore it.

The human-readable finding message has one runtime-neutral owner. All integrated
runtime envelopes carry the same heading and response instructions: check the
findings, fix valid issues and verify, or explain a disagreement. Each finding
names its file and declaration and carries its configured message; rule IDs
and classification probabilities are internal metadata. These instructions request a
response; they do not override governing agent instructions or turn a positive
classification into mandatory acceptance. Messages containing only operational
notices do not request repairs. Runtime adapters own transport and the existing
blocking decision, not alternative response wording.

Native delivery-and-repair tests must explicitly instruct the fixture agent to
act on every actionable Hapsland finding it receives. Apply the same policy to
both before and after runs, and record the instruction mechanism with the
evidence. Repairs then demonstrate the end-to-end path under a cooperative
agent policy, not enforcement in arbitrary user sessions. Keep submission,
observed repair, and follow-up review completion as separate assertions. A
missing repair requires diagnosis, not an assumption of either refusal or
failed delivery.

## Advicee identity and admission

Advice belongs to an exact recipient: agent runtime and accepted version, session
ID, and reliably supplied subagent ID or null, independently of working root.
Native `agent_id` maps to `subagentId`. An omitted ID does not prove main-agent
origin; unreliable child attribution cannot authorize child-specific advice.
Native turn IDs are metadata, not recipient or virtual-round identity. Source
partitions retain the physical working root together with that recipient for
settings, revisions, evaluation reuse and freshness; equal relative paths in
different roots never identify the same source.

The first successfully admitted eligible attributed edit pins its virtual round
to the target's physical Git working copy. Linked worktrees and independent
repositories are distinct roots. Discovery uses the tool's actual path base,
including supported explicit directory arguments, and existing safe ancestors
for new files. Symlink resolution cannot bypass access restrictions. Failed,
rejected, out-of-policy edits and pre-edit permits cannot select a root. An
admitted eligible file edit selects the root even if it contains no applicable
declaration or rule. Mixed-root candidates retain native order: the first
admissible candidate selects the root; other roots are explicitly skipped.

Later other-root edits retire their permits and produce metadata-only
`skipped-other-root` outcomes. They do not capture source, cancel pinned work,
discard pending advice, reset continuation/request allowance, prolong quietness,
or acquire synchronous response authority. Returning to the pinned root resumes
the same round. After normal closure, a provably fresh eligible edit can select
another root; the recipient-wide closure fence still rejects delayed old edits.
Settings follow the [edit-owned snapshot contract](review-contract-compatibility.md#edit-owned-settings).
Invalid target configuration cannot fall back to cwd settings.

Collection addresses the recipient from any cwd, including outside Git. Advice
keeps freshness and inspection consent bound to its original physical source;
file references identify that source when the caller is elsewhere. Root headings
are unnecessary. Inspection records round membership and skipped target paths
without capturing other-root source. Complete simultaneous multi-root review is
deferred to [research #247](https://github.com/dearlordylord/hapsland/issues/247).
These accepted amendments come from [#246](https://github.com/dearlordylord/hapsland/issues/246).

The first accepted attributed edit opens a virtual round and receives an opaque
round ID within that recipient. At most one virtual round is open for
an advicee at a time, and at most 64 virtual rounds are open in one resident
at once. Closing a round frees its slot. Repeated notification of the same edit
does not open another round. Every admitted observation, preparation job, review
unit, Jev request, advice item, lease, waiter, and output reservation belongs
to that round. A fresh attributed edit in an active round remains in it,
including a repair edit. A prompt, poll, finish attempt, subagent notification,
native turn change, or pre-edit permit alone cannot open a new round or reset
its continuation count. After closure, only a provably fresh edit can open a
new virtual round. A round can later have no unfinished work or pending advice;
its originating edit remains the reason it was opened.

Automatic resident retirement must not discard an open virtual round or an
outstanding pre-edit permit. Resident process inactivity is not evidence that
the advicee's virtual round has ended. This rule governs normal automatic
retirement for inactivity; it does not establish general transient-state
preservation across updates, interruption, or recovery. An open round closes
without Stop only after continuous full quiescence: no unfinished review work, pending advice,
pending edit permit, active delivery, or Stop hold. The default is five minutes;
the user can configure the duration, which is captured when the round opens.
An accepted edit or renewed activity interrupts the quiet interval. Advice
already pending keeps the round open until it is delivered or reaches its
normal relevance expiry. The quiescence check runs independently of resident
IPC connections. A later fresh edit may begin another virtual round within the
same runtime turn. At the boundary, a late edit is admitted only after the old
round has closed and only if its own start is provably fresh.

Before an eligible native edit tool runs, a synchronous pre-edit hook obtains a
source-free permit bound to the advicee, native tool-use identity, resident
lifetime, original deadline, and the current closure fence. The permit proves
which edit attempt may later be accepted; it neither opens nor reserves a
virtual round. It does not capture source or call Jev. The matching post-edit
observation consumes that permit before review admission and opens or joins the
virtual round only when accepted as an attributed edit. Missing, expired, used,
wrong-agent, or stale permits mean incomplete admission, not review. Tool
failure, timeout, and round closure release unused permits. A repeated pre-edit
notification while its permit is pending returns the existing admission result
without creating another permit. A repeated post-edit notification has no
permit to consume and starts no second evaluation. The Bend reducer retains the
last 1,000 completed edit identities across all advicees; the adapter holds only
the corresponding native-to-opaque identity mapping. A pre-edit
notification matching one of those identities cannot start new work and is
recorded as a source-free diagnostic. The oldest identity is evicted when a
new one exceeds that bound. After eviction, identity alone does not establish
that a new pre-edit notification repeats a completed edit; a fresh invocation
may be admitted. The 1,000-identity window is an idempotency bound, not a
limit on accepted edits.

An invocation start used to distinguish a new edit from a delayed old hook must
cover native command startup, be strictly after the closed-round boundary, and
retain its original deadline across IPC retries and resident startup. The
resident checks that start, deadline, identity, and closed-round fence
atomically before issuing a permit. The
integrated runtime must keep the edit tool behind its synchronous pre-edit hook.
If that ordering or cancellation cannot be established, admission is incomplete;
process-start time alone is insufficient proof of native event order. Each
asynchronous result carries its originating round and resident lifetime. It
never looks up whichever round is current when the callback arrives.

## Work and finish decision

An admitted edit is unfinished while it waits for source reading, while source
is read and analyzed, while any derived review work item waits for Jev, and
while Jev evaluates that item. One observation may yield several review units.
A Jev finding completes its item and enters pending advice in the same logical
step. A clear result completes the item and can be observed as clear activity;
there is no separate stored Jev-result queue. All unfinished items in the
virtual round count, not just the first or latest edit.

A **finish attempt** is a native `Stop` or `SubagentStop` hook invocation. During
its **finish-decision wait**, Hapsland holds that hook response open while any
work in the round is unfinished, subject to its safe hook deadline. When all
work settles, it decides immediately. A deadline-reached event forces a
decision earlier. For example, with two unfinished items, the first Jev result
leaves the hook open; the second lets the policy decide. The policy considers
pending actionable advice at the decision point and selects a batch within the output limit.
Jev error behavior is not specified by this refinement beyond truthful
unavailable/incomplete status.

The wait exists to give unfinished reviews a chance to become advice before
the agent finishes. Hapsland cannot hold a runtime hook open without limit, so
it waits only within the safe hook deadline and decides with the results then
available. A result that misses that boundary is a consequence of the review deadline,
not a reason to skip the wait. When the continuation budget is exhausted,
Hapsland may allow finish immediately because it cannot present another
continue-with-advice response.

At the safe Stop deadline, Hapsland may send findings already completed for
an edit even if other review work from that edit is unfinished. The finish
decision cancels the unfinished work of that virtual round, so its late results
are not sent as another part of the edit's advice. This deadline exception
does not make a partial edit eligible during ordinary collection.

If actionable advice can be presented and a continuation remains, Hapsland
returns a **continue-with-advice response** (`block`). This asks the runtime to
let the agent work on the advice in the same virtual round. Otherwise it returns
an **allow-finish response** (`allow`) and closes the virtual round. The wait
does not itself continue the agent, and `allow` does not prove that every other
hook let the actual agent round end. Operational failures do not produce agent
output or justify a repair continuation.

**At either decision,** Hapsland selects the available advice batch, discards
queued unfinished pre-decision work, requests cancellation of pre-decision
source reading and Jev requests, and fences their late callbacks. Completed
pending advice that does not fit the batch can remain eligible for a later
finish attempt while a `block` keeps the same virtual round active. Fresh
repair edits after a `block` create new work in that round. A late result from
cancelled work cannot create advice for that repair or a later round. The pure reducer can
emit policy decisions, established canonical events, and action requests in one
ordered output stream, including output authorization and cancellation IDs. The
runtime side performs output and cancellation. No output authorization or action
request proves agent reception.

Cancellation is the current simplification at this decision boundary. It is
not the purpose of Stop: Hapsland first waits as far as the safe deadline and
the continuation budget permit. Cancellation can lose useful unfinished
reviews, but gives the decided response a definite set of eligible advice and
prevents late pre-decision work from appearing as advice after that response.

The installed Claude `PostToolUse` hook also collects current advice within its
safe synchronous deadline. If no eligible advice is ready, it returns quietly
and leaves later opportunities to another synchronous edit response or Stop.
Stop remains a safety net for late findings. The synchronous collection bound
is about 3.5 seconds (the five-second host timeout less 1.5 seconds) and does not guarantee a result. Advisory output is the
default. A synchronous `block-current-findings` response requires a user-owned
opt-in captured in the edit settings snapshot; project policy may narrow it to
advisory. For ordinary collection, findings from an accepted edit become ready
after its source preparation and all derived review work have settled. A
completed finding from that edit remains pending while sibling work is still
unfinished; a short elapsed-time window does not make it ready on its own.
This boundary follows the originating edit, not a dispatch cohort. Work from
other edits and advicees can use free preparation slots concurrently. The
collector may batch eligible findings from several completed admissions in
the same advicee and virtual round. For example, edit B's synchronous response
may include a still-current finding from edit A in that round, even when the
finding was not ready during edit A's hook.

The installed edit hook uses one admission-and-collection RPC with a deadline. Its active
response context freezes the originating tool, root, advicee, resident lifetime,
round, credential generation, edit settings snapshot, expiry, and the snapshot
user opt-in. Final handoff follows the [checks below](#handoff-reoffer-and-continuation-count)
and the [edit-owned settings contract](review-contract-compatibility.md#edit-owned-settings).
Later opt-in cannot elevate an advisory edit or response. A blocking response also
requires a retained finding whose originating edit snapshot permits blocking;
advisory findings alone cannot create a blocking response. Closing or timing out
the response releases provisional delivery leases and discards its context.
Admitted preparation and review work continue under the resident lifetime and
remain available to later synchronous collection or Stop, and to background
collection for Codex. Common work, revision, reuse, and advice
state determine readiness; no collectible ticket or per-unit outcome mirror is
retained. Operational failure records use the
same advicee scope across those opportunities, but are retained for diagnostics
instead of being included in agent output. The installed edit path
automatically starts a background advice wait with a deadline for Codex only.
Claude background invocations return without collecting or submitting advice.
CLI and resident exchange one version 1 local IPC envelope across admission,
collection, lifecycle, and delivery operations. An older peer's response cannot
establish readiness, successful review, or submission.
For Codex background collection, one waiter per advicee coalesces matching triggers, holds no advice lease while
waiting, and exits quietly if no eligible advice becomes ready. A background
wait with no reserved advice cannot prolong a settled finish decision. A
reserved background advice submission can finish during the open finish call; only
an uncertain write can then be considered for a same-round reoffer. Background
output does not interrupt an in-flight model request or tool call and does not
guarantee a later model-visible opportunity.

## Handoff, reoffer, and continuation count

Before Hapsland gives advice, it checks the original physical source root and recipient, the
current Jev credential generation, [edit-owned file settings](review-contract-compatibility.md#edit-owned-settings), each file needed by the review unit,
whether the work is still current, and the advice age. A temporary failure
of this check leaves current advice
eligible until a later valid attempt or expiry; stale or unattributed advice is
suppressed. The resident grants one tokenized lease per selected advice item.
At the final handoff to a local caller or IPC transport, the resident captures
each contributing source file through its descriptor, subject to source-size
limits, rebuilds the complete evaluated input including supporting evidence and
import resolution, and supplies its freshness as a fact to the Bend candidate
decision. A hash match alone cannot establish import resolution: a newly added
candidate can change resolution while previously captured files remain unchanged.
Shared files are captured once per selected delivery. Changed canonical input
retires its selected finding; temporarily unavailable input releases its lease
for a later attempt. There is no source reread before Jev or during advice
selection. The delivery's bounded source snapshot cache is charged to existing
advice reservations and its bytes are erased after its last selected member or
on interruption; a later delivery always starts a new cache.
Overlapping collectors cannot own that item together. The collector releases a
lease on a known pre-output failure; a completed advice submission records only
submission to the runtime. Lost acknowledgements and uncertain submissions
remain uncertain; lease recovery requires revalidation. Current self-imposed
response budget is 10 KiB of final encoded host output, including Claude-specific
wrapping. There is no separate finding-count cap. An individually oversized finding yields a size-limited
limitation rather than an endless retry.

The response-size check determines which findings enter a Stop output before
the output is reserved. Once selected, its advice records share one output
token. Bend authorizes every selected record with the Stop slot in one
transition, and records an acknowledged or uncertain result for every record
with the slot in one transition. If any member cannot make either transition,
the entire transition is refused without a partial state change. A size limit
may leave findings out of the selected output; it does not allow a subset of
that selected output to be recorded as delivered.

At most one finish collector owns an advicee's active finish attempt. A
continue-with-advice response reserves one of four continuation numbers in
resident state **before** output authorization. The output permit binds the
round, attempt, collector, and advice IDs; reuse cannot authorize another
submission. Once output may have reached the runtime, interrupted or uncertain
native writes, process death, and lost acknowledgement consume that reservation. A proven
failure before authorization may release a provisional reservation. A later
finish attempt cannot replay that attempt or spend a new slot on the same
advice. When four are reserved, the next finish attempt may allow immediately,
without waiting for work whose advice cannot be presented.

Successful stdout submission counts as delivery. Stop does not repeat a
background finding after that submission, even though the runtime does not
acknowledge model visibility. An uncertain Codex background write may be offered
**once** at a finish attempt in the same active virtual round.
This uses its existing advice identity and a fresh eligibility check, never a
second Jev evaluation. A live background advice submission keeps its lease;
the finish collector may wait within its existing deadline or revoke an output
permit that has not reached the runtime output boundary. Only resolved or
explicitly uncertain handoffs enter final selection. An uncertain advice
submission at Stop consumes the reoffer.
The resident reserves each item's one reoffer atomically with the finish output
permit.
Advice already handed to a runtime hook while its virtual round was open may
reach the advicee shortly after that round closes, even if a new virtual round
has begun. This is acceptable timely delivery to the same advicee. Closing a
round cannot recall text already in a running hook. The current flow selects no
additional advice from that closed round. Whether a later virtual round may
deliberately select earlier advice is a separate, undecided behavior.

## Pi native handoff boundary

Pi uses its awaited `tool_call`/`tool_result` boundaries for source-free admission and matching successful native `edit` observation. Missing admission is an incomplete review observation and does not block the user's edit. `write`, nested calls, and child identities are unsupported in the initial profile. Review scheduling, freshness, collection, permits, and continuation limits remain resident policy.

At native `agent_before_settle`, the extension requests the shared finish decision with the existing four-second safe wait. Actionable current advice is offered as a native `custom_message`; continuation is requested only when the shared decision permits it and the resulting native context admits continuation. The initial preview can end in an assistant message and report `canContinue: false`; the proposed custom message changes that projection before Pi performs its final continuation check. A cancelled or otherwise failed outcome closes work instead of requesting continuation.

The extension acknowledgement establishes its handler's submission attempt. Later extension handlers can replace result content or settlement entries, and final native continuation constraints or cancellation can prevent another request. Acknowledgement therefore proves neither model visibility nor repair. There is no automatic replay after acknowledged submission. Native validation must observe model-visible request input, subsequent repair, and correlated follow-up evaluation separately. This Pi translation does not amend Claude's blocking authority or Codex's background reoffer rule.

## Conditional progress

From every reachable, consistent checked state, admitted review work must
resolve when its external operations return matching facts or their deadlines
fire. Resolution records an outcome, releases transient request resources, and
retains only the resources legitimately owned by eligible advice. Clear results,
failures, cancellation and retirement are resolutions; they need not produce advice.

A finding that remains eligible must progress to an authorized agent-runtime
handoff when capacity and a permitted delivery opportunity become available.
Enabled work must eventually be scheduled, and matching authorization and
completion facts must eventually be processed. A successful host acknowledgement
must advance the handoff to recorded submission. This guarantees no agent receipt,
model visibility or use beyond the acknowledged runtime boundary. Existing
suppression and the one uncertain Codex background reoffer at Stop still apply; this
requirement does not authorize unlimited output retries.

After a finite failure period, restoring these healthy conditions must let fresh
eligible work progress without a reset. Earlier resolved failures must not leave
request permits or failure state that permanently blocks fresh admission. A
closed dispatcher, revoked eligibility, permanent capacity exhaustion, missing
external responses, or an unavailable delivery opportunity does not satisfy the
progress assumptions. No fixed wall-clock or 2,000 ms simulator deadline is imposed.

These are product requirements. The [Bend progress checks](../packages/agent-flow-bend/README.md#conditional-progress-proofs)
state the boundaries currently proved and the host obligations outside those
proofs; executable evidence does not establish complete native orchestration.

## Closure, restart, and evidence

Hapsland closes its virtual round when it issues an allow-finish response, even
if another runtime hook keeps the actual agent round going. This closure follows
the finish-decision deadline described above; the wait gives reviews their
available chance to become advice before cleanup discards unfinished work.
Before emitting `allow`, the resident fences new admission, collection, output authorization,
and queue transitions for that round and invalidates its pre-edit permits.
Then it resolves waiters, revokes leases and unreleased permits, removes queued
work, interrupts owned preparation and Jev tasks, and releases captured source,
pending advice, notices, and submitted/uncertain delivery records. Cancellation
at Jev is best effort; local late callbacks are rejected. Shared resources
owned by another round remain intact. Text already handed to a running runtime
hook cannot be recalled. If the round closes before that hook reports its write
result, the delivery result is uncertain. The current cleanup rule prevents new
work and advice selection from the closed round; it does not require the advicee
to receive already handed-off text before the instant of closure. Emit `allow`
within the original hook deadline; cleanup can finish asynchronously after the
fence takes effect, without producing new review or delivery work.

After full quiescence for the configured duration, Hapsland closes the round
without waiting for a Stop response. This uses the same admission fence and
cleanup, and records `quiescent` as the source-free closure reason. A Stop
already in progress follows its own deadline instead. The timeout begins
when the round is observed fully quiet, so a periodic check can close it later
than the configured duration. A late Stop for a closed round cannot reopen it.

Retain only a source-free closure marker and identity digests needed to reject old
events. Derive diagnostic counts and reasons from work and delivery facts rather
than retaining a ticket-wide terminal result. Count discarded queued, running,
pending, submitted, and uncertain work by lifecycle stage, without treating one
item as several completed reviews. An interrupted or dropped result is
incomplete, not clear. The marker contains no source, advice text, raw runtime
messages, or Jev payloads.

The four-request count is per virtual round **within one resident lifetime**.
Advice expiry, detail eviction, prompts, and polling cannot renew it or reopen
a closed round. If retained identity evidence becomes insufficient, reject
ambiguous admissions for that partition rather than granting fresh permission.
A resident restart deliberately resets the count; no durable four-request cap
is promised across repeated restarts. Old work and leases are lost, and old
lifetime IPC is rejected. Fresh events first seen after restart have an
explicit attribution limitation rather than assumed old-round history.

The [canonical Bend transition](../packages/agent-flow-bend/README.md) models
the resident's Stop wait, cutoff, cancellation IDs, and output decisions. The
[visualization](../packages/agent-flow-viz/README.md) replays that checked
transition from source-free examples; it does not establish native hook behavior.
The resident implements the all-work/deadline finish decision. Its earlier
implementation has a
[contract and Linux validation record](https://github.com/dearlordylord/hapsland/blob/6d6f1617c1942faa56e39781684bf0e6c78f62f5/evidence/advicing-linux/finish-decision-linux.md);
the current resident calls the checked canonical adapter at decision barriers.
Native scheduling, actual runtime visibility, and physical cancellation require
separate evidence; see the [Linux evidence index](https://github.com/dearlordylord/hapsland/blob/6d6f1617c1942faa56e39781684bf0e6c78f62f5/evidence/advicing-linux/README.md).
Owner visual review and Linux adoption were accepted on 2026-09-27 within the
recorded evidence boundary. macOS validation remains a separate follow-up.
