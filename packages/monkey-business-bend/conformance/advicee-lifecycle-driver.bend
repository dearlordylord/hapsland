import Base
import ../Engine.bend as Engine
import ../Types.bend as Types
import ../Driver.bend as Driver
import ../Numeric.bend as Numeric
import ../StopScenario.bend as StopScenario
import ../OutputScenario.bend as OutputScenario
import ../Advicees.bend as Advicees
import ../AdviceeScope.bend as Scope
import ../AdviceeLifecycle.bend as Lifecycle
import ../AdviceeLifecycleCleanup.bend as Cleanup
import ../Scheduler.bend as Scheduler
import ../Callbacks.bend as Callbacks
import ../TreeFacts.bend as TreeFacts
import ../PreparationScenario.bend as Preparation
import ../Workload.bend as Workload
import ../Session.bend as Session
import ../CacheRuntime.bend as CacheRuntime
import ../CollectorScenario.bend as Collector
import ../SharingRuntime.bend as SharingRuntime
import ../../agent-flow-bend/Canonical.bend as Canonical
import ../../agent-flow-bend/ImportGraph.bend as Graph
import ../../agent-flow-bend/Ledger.bend as Ledger
import ../../agent-flow-bend/Dispatch.bend as Dispatch
import ./minimal-scenario.bend as Minimal

# One source-free input stream, resident, queue and clock. Job facts are payload
# storage only; actual Driver actions and Canonical outputs own the lifecycle.
type Job is Data:
  Job{
    partition: Nat,
    lifetime: Nat,
    bytes: Nat,
    units: List<&2, Nat>,
    outcome: Maybe<&2, Canonical.ReviewServiceRequestOutcome>
  }
  NoJob{partition: Nat, lifetime: Nat}
  Unbound{source: Driver.SourceJob}
type Stored is Data:
  Stored{operation: Nat, job: Job}
type EmissionContext is Data:
  EmissionContext{context: Driver.Context, receipt: Maybe<&2, Driver.OutcomeReceipt>}
type Issuance is Data:
  Environmental{output: Maybe<&2, OutputScenario.Capture>}
  CanonicalFeedback{}
  RawInput{}
type Input is Data:
  Edit{job: Job}
  SourceEdit{
    partition: Nat,
    activity: Nat,
    bytes: Nat,
    units: List<&2, Nat>,
    outcome: Maybe<&2, Canonical.ReviewServiceRequestOutcome>
  }
  Finish{input: StopScenario.Input}
  FinishIntent{partition: Nat, started: Nat, cutoff: Nat, recurring: Bool}
  Event{action: Driver.Action, job: Job, context: Maybe<&2, EmissionContext>, issuance: Issuance}
  FitEvent{
    action: Driver.Action,
    job: Job,
    attempt: Nat,
    context: Maybe<&2, EmissionContext>,
    issuance: Issuance
  }
  Fact{
    partition: Nat,
    lifetime: Nat,
    round: Nat,
    operation: Nat,
    position: Nat,
    event: Graph.GraphEvent
  }
  Arrival{event: Workload.Emission, lifetime: Nat}
  Cache{fact: CacheRuntime.Fact, job: Job}
  Missing{}
type Item is Data:
  Item{at: Nat, order: Nat, input: Input}
type Queue is Data:
  Queue{items: List<&2, Item>, sequence: Nat, synced: Nat}
type Stage is Data:
  Started{}
  Departed{}
  Resumed{}
type Runtime is Data:
  Runtime{state: Types.State, queue: Queue, jobs: List<&2, Stored>, delay: Nat}

# Candidate transport boundary: carry shared state behind a recursive list
# through scheduler continuations. Lowering benefit is unvalidated.
# Edge.Runtime remains unchanged for external fixture consumers.
type Carrier is Data:
  Carrier{states: List<&2, Types.State>, queue: Queue, jobs: List<&2, Stored>, delay: Nat}

def carrier(runtime: Runtime) -> Carrier:
  match runtime:
    case Runtime{state, queue, jobs, delay}: Carrier{[state], queue, jobs, delay}

type Initialized is Data:
  Initialized{state: Types.State, queue: Queue}

def job_partition(job: Job) -> Nat:
  match job:
    case Job{partition, _, _, _, _}: partition
    case NoJob{partition, _}: partition
    case Unbound{Driver.SourceJob{partition, _, _, _, _}}: partition

def maybe_owner(owner: Maybe<&2, Nat>) -> Nat:
  match owner:
    case Some{partition}: partition
    case None{}: 0n

def found_job(found: Bool, job: Job, tail: Job) -> Job:
  match found:
    case True{}: job
    case False{}: tail

def forget_job_entry(remove: Bool, item: Stored, tail: List<&2, Stored>) -> List<&2, Stored>:
  match remove:
    case True{}: tail
    case False{}: item <> tail

def forget_job(jobs: List<&2, Stored>, +operation: Nat) -> List<&2, Stored>:
  match jobs:
    case Nil{}: []
    case Stored{+id, job} <> tail:
      forget_job_entry(Nat.is_eq(id, operation), Stored{id, job}, forget_job(tail, operation))

def preparation_parent(work: Maybe<&2, Canonical.ReviewWorkRecord>) -> Nat:
  match work:
    case Some{Canonical.ReviewWorkRecord{_, _, _, _, _, _, parent}}: parent
    case None{}: 0n

def retained_finding(work: Maybe<&2, Canonical.ReviewWorkRecord>) -> Bool:
  match work:
    case Some{Canonical.ReviewWorkRecord{_, _, _, _, _, Canonical.PendingFinding{_}, _}}: True{}
    case _: False{}

def settled_jobs(retained: Bool, jobs: List<&2, Stored>, operation: Nat) -> List<&2, Stored>:
  match retained:
    case True{}: jobs
    case False{}: forget_job(jobs, operation)

def event_jobs(event: Canonical.CanonicalEvent, before: Canonical.State, after: Canonical.State,
    jobs: List<&2, Stored>) -> List<&2, Stored>:
  match event:
    case Canonical.PreparationCompleted{_, _, _, +operation, _}:
      forget_job(
        forget_job(jobs, operation),
        preparation_parent(Driver.find_operation(Driver.work_list(before), operation))
      )
    case Canonical.ReviewServiceRequestSettled{_, _, _, +operation, _, _, _}:
      settled_jobs(
        retained_finding(Driver.find_operation(Driver.work_list(after), operation)),
        jobs,
        operation
      )
    case Canonical.ReviewObserved{_, _, _, +operation, _, _}:
      settled_jobs(
        retained_finding(Driver.find_operation(Driver.work_list(after), operation)),
        jobs,
        operation
      )
    case Canonical.ReviewCompleted{_, _, _, +operation, _}:
      settled_jobs(
        retained_finding(Driver.find_operation(Driver.work_list(after), operation)),
        jobs,
        operation
      )
    case Canonical.RetireReview{_, _, _, +operation}:
      settled_jobs(
        retained_finding(Driver.find_operation(Driver.work_list(after), operation)),
        jobs,
        operation
      )
    case _: jobs

def put_job_selected(
  equal: Bool,
  existing: Stored,
  tail: List<&2, Stored>,
  operation: Nat,
  job: Job,
  next: List<&2, Stored>
) -> List<&2, Stored>:
  match equal:
    case True{}: Stored{operation, job} <> tail
    case False{}: existing <> next

def put_job(jobs: List<&2, Stored>, +operation: Nat, +job: Job) -> List<&2, Stored>:
  match jobs:
    case Nil{}: [Stored{operation, job}]
    case Stored{+id, existing} <> +tail:
      put_job_selected(Nat.is_eq(id, operation), Stored{id, existing}, tail, operation, job,
        put_job(tail, operation, job))

def remember(command: Canonical.Output, jobs: List<&2, Stored>, job: Job) -> List<&2, Stored>:
  match command:
    case Canonical.EventEstablished{Canonical.ObservationAdmitted{+operation}}: put_job(
      jobs,
      operation,
      job
    )
    case Canonical.ResidentActionRequested{Canonical.Prepare{+operation, _}}: put_job(
      jobs,
      operation,
      job
    )
    case Canonical.EventEstablished{Canonical.UnitAdmitted{+operation, _, _, _, _}}: put_job(
      jobs,
      operation,
      job
    )
    case _: jobs

def append(queue: Queue, at: Nat, input: Input) -> Queue:
  match queue:
    case Queue{items, +sequence, synced}:
      Queue{
        List.append(&2, Item, items, [Item{at, sequence, input}]),
        Nat.add(sequence, 1n),
        synced
      }

def round_value(round: Maybe<&2, Canonical.Round>) -> Nat:
  match round:
    case Some{Canonical.Round{_, _, id, _, _, _, _, _}}: id
    case None{}: 0n

def graph_limits() -> Graph.Limits:
  Graph.Limits{1n, 262144n, 20480n, 8n, 1572864n, 16n, 4n, 128n}

def tree_profile() -> TreeFacts.Profile:
  TreeFacts.Profile{1n, 1n, 0n, 3n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 100n, 100n, 20n, 20n}

def state_counts(state: Canonical.State) -> List<&2, Nat>:
  match state:
    case Canonical.State{
      Ledger.Ledger{_, _, +charges},
      _,
      _,
      _,
      _,
      _,
      Dispatch.State{_, running, _, _, requests},
      _,
      _
    }:
      List.append(
        &2,
        Nat,
        Minimal.usage_counts(Ledger.total(charges)),
        List.append(
          &2,
          Nat,
          Minimal.usage_counts(Ledger.partition_usage(charges, 1n)),
          List.append(
            &2,
            Nat,
            Minimal.usage_counts(Ledger.partition_usage(charges, 2n)),
            [
              Dispatch.preparation_count(running),
              List.length(&2, Dispatch.ReviewServiceRequestRecord, requests)
            ]
          )
        )
      )

def event_code(event: Canonical.CanonicalEvent) -> Nat:
  match event:
    case Canonical.RetirePartition{_, _, _}: 27n
    case Canonical.DiscardDispatch{_}: 28n
    case Canonical.ClosePermitRound{_, _, _, _}: 29n
    case Canonical.ForgetAdmission{_, _}: 30n
    case Canonical.StopPolled{_, _, _, _}: 26n
    case Canonical.ReviewServiceRequestInterrupted{_, _, _, _, _}: 25n
    case event: Minimal.event_code(event)

def identity(event: Canonical.CanonicalEvent) -> List<&2, Nat>:
  match event:
    case Canonical.RetirePartition{p, l, r}: [p, l, r, 0n, 0n, 0n, 0n]
    case Canonical.DiscardDispatch{_}: [0n, 0n, 0n, 0n, 0n, 0n, 0n]
    case Canonical.ClosePermitRound{p, l, r, _}: [p, l, r, 0n, 0n, 0n, 0n]
    case Canonical.ForgetAdmission{p, l}: [p, l, 0n, 0n, 0n, 0n, 0n]
    case Canonical.StopPolled{p, l, r, _}: [p, l, r, 0n, 0n, 0n, 0n]
    case Canonical.ReviewServiceRequestInterrupted{p, l, r, o, request}: [
      p,
      l,
      r,
      o,
      request,
      0n,
      0n
    ]
    case event: Minimal.event_identity(event)

def event_facts(event: Canonical.CanonicalEvent) -> List<&2, Nat>:
  match event:
    case Canonical.StopPolled{_, _, _, deadline}: [
      Bool.pick(Nat, deadline, 1n, 0n),
      0n,
      0n,
      0n,
      0n,
      0n
    ]
    case event: Minimal.event_facts(event)

def command_code(command: Canonical.Output) -> Nat:
  match command:
    case Canonical.EventEstablished{Canonical.PartitionRetired{_}}: 34n
    case Canonical.EventEstablished{Canonical.DispatchDiscarded{_, _}}: 35n
    case Canonical.EventEstablished{Canonical.PermitRoundClosed{_}}: 36n
    case Canonical.EventEstablished{Canonical.PermitReleased{}}: 37n
    case Canonical.EventEstablished{Canonical.AdmissionForgotten{}}: 38n
    case Canonical.PolicyDecided{Canonical.ReviewServiceRequestObservationIgnored{}}: 31n
    case Canonical.EventEstablished{Canonical.FinishReady{}}: 32n
    case Canonical.ResidentActionRequested{Canonical.CancelWork{_}}: 33n
    case Canonical.PolicyDecided{Canonical.ReviewServiceRequestUnavailable{}}: 29n
    case Canonical.EventEstablished{Canonical.ReviewServiceRequestInterruptionRecorded{}}: 30n
    case command: Minimal.command_code(command)

def command_id(command: Canonical.Output) -> Nat:
  match command:
    case Canonical.EventEstablished{Canonical.CacheDiscarded{ids}}: Minimal.first(ids)
    case Canonical.EventEstablished{Canonical.PartitionRetired{id}}: id
    case Canonical.EventEstablished{Canonical.DispatchDiscarded{id, _}}: id
    case Canonical.EventEstablished{Canonical.PermitRoundClosed{id}}: id
    case Canonical.ResidentActionRequested{Canonical.CancelWork{id}}: id
    case Canonical.EventEstablished{Canonical.RoundStarted{id}}: id
    case Canonical.EventEstablished{Canonical.ObservationAdmitted{id}}: id
    case Canonical.EventEstablished{Canonical.DispatchStarted{id, _}}: id
    case Canonical.ResidentActionRequested{Canonical.Prepare{id, _}}: id
    case Canonical.EventEstablished{Canonical.UnitAdmitted{id, _, _, _, _}}: id
    case Canonical.EventEstablished{Canonical.ReviewServiceRequestIssued{_, _, _, _, id}}: id
    case Canonical.EventEstablished{Canonical.PreparationReleased{id, _}}: id
    case Canonical.EventEstablished{Canonical.ReservationReleased{id}}: id
    case _: 0n

def lookup_if(found: Bool, input: Input, tail: Input) -> Input:
  match found:
    case True{}: input
    case False{}: tail

def keep(found: Bool, item: Item, tail: List<&2, Item>) -> List<&2, Item>:
  match found:
    case True{}: tail
    case False{}: item <> tail

def sync_if(fresh: Bool, state: Types.State, at: Nat, order: Nat) -> Types.State:
  match fresh:
    case True{}: Engine.enqueue(state, at, order)
    case False{}: state

def declared(declared: Engine.AdviceeDeclared) -> Types.State:
  match declared:
    case Engine.AdviceeDeclared{state, _, _}: state

def profile(seed: U32, bytes: Nat, units: List<&2, Nat>) -> Workload.Profile:
  Workload.Profile{Session.Settings{1000000, 0, 1000, 500, 0, 300}, seed, [], bytes, units, None{}}


def lookup_job(jobs: List<&2, Stored>, +operation: Nat, +fallback: Job) -> Job:
  match jobs:
    case Nil{}: fallback
    case Stored{id, job} <> tail:
      found_job(Nat.is_eq(id, operation), job, lookup_job(tail, operation, fallback))

def captured_individual(
  event: Canonical.CanonicalEvent,
  context: Driver.Context,
  now: Nat
) -> Maybe<&2, OutputScenario.Capture>:
  match event context:
    case Canonical.SubmissionTerminal{advice, token, _} Driver.Context{
      _,
      _,
      _,
      _,
      _,
      _,
      _,
      _,
      _,
      _,
      _,
      _,
      _,
      _,
      _,
      _,
      certain,
      delay,
      lease,
      _,
      _
    }:
      Some{
        OutputScenario.Capture{
          OutputScenario.Individual{advice, token},
          now,
          Driver.output_outcome(certain),
          delay,
          lease
        }
      }
    case Canonical.SubmissionExpiryCheck{advice, token, _, _} Driver.Context{
      _,
      _,
      _,
      _,
      _,
      _,
      _,
      _,
      _,
      _,
      _,
      _,
      _,
      _,
      _,
      _,
      certain,
      delay,
      lease,
      _,
      _
    }:
      Some{
        OutputScenario.Capture{
          OutputScenario.Individual{advice, token},
          now,
          Driver.output_outcome(certain),
          delay,
          lease
        }
      }
    case _ _: None{}

def captured_emission(
  source: Maybe<&2, EmissionContext>,
  event: Canonical.CanonicalEvent,
  now: Nat
) -> Maybe<&2, OutputScenario.Capture>:
  match source:
    case Some{EmissionContext{context, _}}: captured_individual(event, context, now)
    case None{}: None{}

def action_job(binding: Bool, job: Job) -> Job:
  match binding job:
    case False{} Job{p, l, bytes, units, outcome}: Unbound{
      Driver.SourceJob{p, l, bytes, units, outcome}
    }
    case _ job: job

def action_append(action: Driver.Action, queue: Queue,
    +now: Nat, job: Job, +source: Maybe<&2, EmissionContext>, ih: Queue -> Queue) -> Queue:
  match action:
    case Driver.Action{+event, +delay, candidate, +binding, expiry}:
      ih(
        append(
          queue,
          Nat.add(now, delay),
          Event{
            Driver.Action{event, delay, candidate, binding, expiry},
            action_job(binding, job),
            source,
            Environmental{captured_emission(source, event, now)}
          }
        )
      )

def round(state: Canonical.State, partition: Nat) -> Nat:
  match state:
    case Canonical.State{_, rounds, _, _, _, _, _, _, _}:
      round_value(Canonical.find_round(partition, rounds))

def facts_with(events: List<&2, Graph.GraphEvent>, queue: Queue, +partition: Nat, +lifetime: Nat,
    +round: Nat, +operation: Nat, +now: Nat, +position: Nat, +count: Nat, +delay: Nat) -> Queue:
  match events:
    case []: queue
    case event <> tail:
      facts_with(
        tail,
        append(
          queue,
          Nat.add(now, Engine.preparation_fact_time(delay, position, count)),
          Fact{partition, lifetime, round, operation, position, event}
        ),
        partition,
        lifetime,
        round,
        operation,
        now,
        Nat.add(position, 1n),
        count,
        delay
      )

def facts(events: List<&2, Graph.GraphEvent>, queue: Queue, partition: Nat, lifetime: Nat,
    round: Nat, operation: Nat, now: Nat, position: Nat, count: Nat) -> Queue:
  facts_with(events, queue, partition, lifetime, round, operation, now, position, count, 2n)

def command_rows(list: List<&2, Canonical.Output>, +before: Types.State, +after: Types.State,
    +provided: Nat) -> List<&2, Nat>:
  match list:
    case Nil{}: []
    case +head <> tail:
      command_code(head) <> maybe_owner(Engine.scope_command(before, after, head, Some{provided})) <>
        command_id(head) <> command_rows(tail, before, after, provided)

def graph_result(transition: Types.GraphTransition, queue: Queue, jobs: List<&2, Stored>,
    +partition: Nat, +operation: Nat, now: Nat, delay: Nat,
    ih: Runtime -> List<&2, List<&2, Nat>>) -> List<&2, List<&2, Nat>>:
  match transition:
    case Types.GraphTransition{+state, _, Graph.BoundedStep{graph, command}}:
      (21n <> now <> partition <> operation <> List.append(
        &2,
        Nat,
        Minimal.graph_row(graph, command, 0n),
        state_counts(Engine.canonical(state))
      )) <>
        ih(Runtime{state, queue, jobs, delay})
    case Types.GraphRejected{_}: [[97n]]

def retry_edit(retry: Bool, queue: Queue, now: Nat, job: Job) -> Queue:
  match retry:
    case True{}: append(queue, now, Edit{job})
    case False{}: queue

def lookup(items: List<&2, Item>, +order: Nat) -> Input:
  match items:
    case Nil{}: Missing{}
    case Item{_, id, input} <> tail: lookup_if(Nat.is_eq(id, order), input, lookup(tail, order))

def remove(items: List<&2, Item>, +order: Nat) -> List<&2, Item>:
  match items:
    case Nil{}: []
    case Item{at, +id, input} <> tail:
      keep(Nat.is_eq(id, order), Item{at, id, input}, remove(tail, order))

def sync(items: List<&2, Item>, state: Types.State, +synced: Nat) -> Types.State:
  match items:
    case Nil{}: state
    case Item{at, +order, _} <> tail: sync(
      tail,
      sync_if(Nat.is_le(synced, order), state, at, order),
      synced
    )

def configured() -> Types.State:
  Engine.configure_workload(
    Engine.configure_workload(
      declared(
        Engine.declare_advicee(
          declared(
            Engine.declare_advicee(
              Engine.configure_seed(Engine.initial(Ledger.Limits{32n, 100000n, 16n, 50000n}), 7n),
              Nat.add(U32.to_nat(4294967295), 18n),
              11n
            )
          ),
          99n,
          12n
        )
      ),
      1n,
      profile(11, 10n, [5n])
    ),
    2n,
    profile(12, 20n, [7n])
  )


def command_job(command: Canonical.Output, jobs: List<&2, Stored>, fallback: Job) -> Job:
  match command:
    case Canonical.EventEstablished{Canonical.DispatchStarted{operation, _}}: lookup_job(
      jobs,
      operation,
      fallback
    )
    case Canonical.EventEstablished{Canonical.ReviewServiceRequestIssued{_, _, _, operation, _}}: lookup_job(
      jobs,
      operation,
      fallback
    )
    case _: fallback

def actions(list: List<&2, Driver.Action>, queue: Queue, +now: Nat, +job: Job) -> Queue:
  match list:
    case Nil{}: queue
    case action <> tail:
      continuation: Queue -> Queue = q => actions(tail, q, now, job)
      action_append(action, queue, now, job, None{}, continuation)

# Captured environment facts for the same interpreter. These are transport,
# timing and tree inputs, never review/admission/routing eligibility decisions.
type StopProfile is Data:
  StopProfile{outcome: OutputScenario.Outcome, bytes: Maybe<&2, Nat>}
  FitProfile{outcome: OutputScenario.Outcome, bytes: Maybe<&2, Nat>, attempt: Nat}
type Environment is Data:
  Environment{
    seed: Nat,
    tree: TreeFacts.Profile,
    graph: Graph.Limits,
    preparation_delay: Nat,
    output_delay: Nat,
    output_lease: Nat,
    stop_profile: Maybe<&2, StopProfile>,
    outcomes: Driver.OutcomeEnvironment
  }

def outcome_weights() -> List<&2, Numeric.Words>:
  [Numeric.Words{0n, 0n}, Numeric.Words{1078525952n, 0n}, Numeric.Words{1078525952n, 0n},
    Numeric.Words{0n, 0n}, Numeric.Words{0n, 0n}, Numeric.Words{0n, 0n}]

def outcome_environment(
  outcome: Maybe<&2, Canonical.ReviewServiceRequestOutcome>
) -> Driver.OutcomeEnvironment:
  Driver.OutcomeEnvironment{outcome, outcome_weights()}

def default_environment() -> Environment:
  Environment{7n, tree_profile(), graph_limits(), 2n, 0n, 30n, None{}, outcome_environment(None{})}

def environment_graph(environment: Environment) -> Graph.Limits:
  match environment:
    case Environment{_, _, graph, _, _, _, _, _}: graph

def output_certain(outcome: OutputScenario.Outcome) -> Bool:
  match outcome:
    case OutputScenario.Certain{}: True{}
    case _: False{}

def output_allowed(
  outcome: OutputScenario.Outcome,
  bytes: Maybe<&2, Nat>,
  delay: Nat,
  lease: Nat
) -> Bool:
  match outcome bytes:
    case OutputScenario.Failed{} _: False{}
    case _ Some{_}: False{}
    case _ None{}: Nat.is_lt(delay, lease)

def profile_certain(profile: Maybe<&2, StopProfile>) -> Bool:
  match profile:
    case None{}: True{}
    case Some{StopProfile{outcome, _}}: output_certain(outcome)
    case Some{FitProfile{outcome, _, _}}: output_certain(outcome)

def profile_automatic(profile: Maybe<&2, StopProfile>, +delay: Nat, +lease: Nat) -> Bool:
  match profile:
    case None{}: Nat.is_lt(delay, lease)
    case Some{StopProfile{outcome, bytes}}: output_allowed(outcome, bytes, delay, lease)
    case Some{FitProfile{outcome, bytes, _}}: output_allowed(outcome, bytes, delay, lease)

def context_with(environment: Environment, +state: Types.State, job: Job, delay: Nat,
    candidate: Maybe<&2, Driver.Candidate>) -> Driver.Context:
  match environment job:
    case Environment{_, _, _, _, +output_delay, +output_lease, +profile, _} Job{
      +partition,
      +lifetime,
      bytes,
      _,
      outcome
    }:
      Driver.Context{
        partition,
        lifetime,
        round(Engine.canonical(state), partition),
        bytes,
        True{},
        delay,
        None{},
        True{},
        True{},
        True{},
        True{},
        600000n,
        candidate,
        Bool.not(
          Engine.collector_configured(state)
        ) && Bool.not(Engine.stop_active(state, partition)),
        True{},
        profile_automatic(profile, output_delay, output_lease),
        profile_certain(profile),
        output_delay,
        output_lease,
        Engine.workload_configured(state, partition),
        True{}
      }
    case Environment{_, _, _, _, +output_delay, +output_lease, +profile, _} NoJob{
      +partition,
      +lifetime
    }:
      Driver.Context{
        partition,
        lifetime,
        round(Engine.canonical(state), partition),
        0n,
        False{},
        delay,
        None{},
        True{},
        True{},
        True{},
        True{},
        600000n,
        candidate,
        Bool.not(
          Engine.collector_configured(state)
        ) && Bool.not(Engine.stop_active(state, partition)),
        True{},
        profile_automatic(profile, output_delay, output_lease),
        profile_certain(profile),
        output_delay,
        output_lease,
        Engine.workload_configured(state, partition),
        True{}
      }
    case Environment{_, _, _, _, +output_delay, +output_lease, +profile, _} Unbound{
      Driver.SourceJob{+partition, +lifetime, _, _, _}
    }:
      Driver.Context{
        partition,
        lifetime,
        round(Engine.canonical(state), partition),
        0n,
        False{},
        delay,
        None{},
        True{},
        True{},
        True{},
        True{},
        600000n,
        candidate,
        Bool.not(
          Engine.collector_configured(state)
        ) && Bool.not(Engine.stop_active(state, partition)),
        True{},
        profile_automatic(profile, output_delay, output_lease),
        profile_certain(profile),
        output_delay,
        output_lease,
        Engine.workload_configured(state, partition),
        True{}
      }

def source_job(job: Job) -> Maybe<&2, Driver.SourceJob>:
  match job:
    case Job{p, l, bytes, units, outcome}: Some{Driver.SourceJob{p, l, bytes, units, outcome}}
    case NoJob{_, _}: None{}
    case Unbound{source}: Some{source}

def environment_outcomes(environment: Environment) -> Driver.OutcomeEnvironment:
  match environment:
    case Environment{_, _, _, _, _, _, _, outcomes}: outcomes


def context(
  state: Types.State,
  job: Job,
  delay: Nat,
  candidate: Maybe<&2, Driver.Candidate>
) -> Driver.Context:
  context_with(default_environment(), state, job, delay, candidate)

def canonical_row(+before: Types.State, +after: Types.State, +event: Canonical.CanonicalEvent,
    +provided: Nat, now: Nat, rejected: Nat, outputs: List<&2, Canonical.Output>) -> List<&2, Nat>:
  event_code(event) <> now <> maybe_owner(Engine.scope_event(before, after, event, Some{provided})) <>
    List.append(
      &2,
      Nat,
      identity(event),
      List.append(
        &2,
        Nat,
        event_facts(event),
        List.append(
          &2,
          Nat,
          state_counts(Engine.canonical(after)),
          rejected <> command_rows(outputs, before, after, provided)
        )
      )
    )


def issued(
  result: Engine.IssuedActions,
  queue: Queue,
  jobs: List<&2, Stored>,
  now: Nat,
  job: Job,
  delay: Nat
) -> Runtime:
  match result:
    case Engine.IssuedActions{state, events}: Runtime{
      state,
      actions(events, queue, now, job),
      jobs,
      delay
    }

def handled(
  result: Driver.Handled,
  state: Types.State,
  queue: Queue,
  jobs: List<&2, Stored>,
  now: Nat,
  job: Job,
  delay: Nat
) -> Runtime:
  match result:
    case Driver.Handled{_, events}: issued(
      Engine.issue_actions(state, events),
      queue,
      jobs,
      now,
      job,
      delay
    )


def generated_with(generated: Preparation.Generated, queue: Queue, +now: Nat,
    +operation: Nat, +round: Nat, job: Job, +preparation_delay: Nat) -> Queue:
  match generated job:
    case Preparation.Generated{_, +events, _, True{}, _, _} Job{
      +partition,
      +lifetime,
      bytes,
      +units,
      outcome
    }:
      actions(
        [
          Engine.preparation_completed(
            partition,
            lifetime,
            round,
            operation,
            units,
            preparation_delay
          )
        ],
        facts_with(
          events,
          queue,
          partition,
          lifetime,
          round,
          operation,
          now,
          0n,
          List.length(&2, Graph.GraphEvent, events),
          preparation_delay
        ),
        now,
        Job{partition, lifetime, bytes, units, outcome}
      )
    case _ _: queue

def generated(generated: Preparation.Generated, queue: Queue, now: Nat,
    operation: Nat, round: Nat, job: Job) -> Queue:
  generated_with(generated, queue, now, operation, round, job, 2n)

def continued(
  runtime: Runtime,
  +before: Types.State,
  +event: Canonical.CanonicalEvent,
  +job: Job,
  +now: Nat,
  +delay: Nat,
  +list: List<&2, Canonical.Output>,
  ih: Runtime -> List<&2, List<&2, Nat>>
) -> List<&2, List<&2, Nat>>:
  match runtime:
    case Runtime{+state, queue, jobs, _}: canonical_row(
      before,
      state,
      event,
      job_partition(job),
      now,
      0n,
      list
    ) <>
      ih(
        Runtime{
          state,
          actions(
            Collector.completed_payload(
              Minimal.submission_recorded(list),
              event,
              Engine.canonical(state)
            ),
            actions(Engine.after(before, state, event), queue, now, job),
            now,
            job
          ),
          jobs,
          delay
        }
      )

def edit_plan(
  attempt: Engine.EditAttempt,
  queue: Queue,
  jobs: List<&2, Stored>,
  +job: Job,
  +now: Nat,
  delay: Nat,
  ih: Runtime -> List<&2, List<&2, Nat>>
) -> List<&2, List<&2, Nat>>:
  match attempt:
    case Engine.EditAttempt{state, Driver.EditPlan{retry, emitted}}:
      ih(
        Runtime{state, retry_edit(retry, actions(emitted, queue, now, job), now, job), jobs, delay}
      )

# Invoke the supplied owner once before factual transport. Prepare's generated
# tree remains the existing environmental fallback only for an unhandled command.
def handled_actions(value: Driver.Handled) -> List<&2, Driver.Action>:
  match value:
    case Driver.Handled{_, actions}: actions

def command_issuance(
  command: Canonical.Output,
  event: Canonical.CanonicalEvent,
  source: Maybe<&2, EmissionContext>,
  now: Nat
) -> Issuance:
  match command:
    case Canonical.PolicyDecided{Canonical.SubmissionExpired{}}: CanonicalFeedback{}
    case _: Environmental{captured_emission(source, event, now)}

def command_action_append(command: Canonical.Output, action: Driver.Action, queue: Queue, +now: Nat,
    job: Job, +source: Maybe<&2, EmissionContext>, ih: Queue -> Queue) -> Queue:
  match action:
    case Driver.Action{+event, +delay, candidate, +binding, expiry}:
      ih(
        append(
          queue,
          Nat.add(now, delay),
          Event{
            Driver.Action{event, delay, candidate, binding, expiry},
            action_job(binding, job),
            source,
            command_issuance(command, event, source, now)
          }
        )
      )

def command_actions_prepared(list: List<&2, Driver.Action>, queue: Queue, +now: Nat, +job: Job,
    +source: Maybe<&2, EmissionContext>, +command: Canonical.Output) -> Queue:
  match list:
    case Nil{}: queue
    case action <> tail: command_action_append(command, action, queue, now, job, source,
      q => command_actions_prepared(tail, q, now, job, source, command))

def interpreted_with(result: Driver.Handled, environment: Environment, value: Canonical.Output,
    +state: Types.State, queue: Queue, jobs: List<&2, Stored>, +now: Nat, +job: Job, delay: Nat,
    source: Maybe<&2, EmissionContext>) -> Runtime:
  match result environment value:
    case Driver.Handled{False{}, Nil{}} Environment{
      seed,
      tree,
      graph,
      preparation_delay,
      _,
      _,
      _,
      _
    } Canonical.ResidentActionRequested{Canonical.Prepare{+operation, _}}:
      Runtime{
        state,
        generated_with(
          Engine.generate_tree(seed, operation, 0n, tree, graph),
          queue,
          now,
          operation,
          round(Engine.canonical(state), job_partition(job)),
          job,
          preparation_delay
        ),
        jobs,
        delay
      }
    case result _ command:
      Runtime{
        state,
        command_actions_prepared(handled_actions(result), queue, now, job, source, command),
        jobs,
        delay
      }

def collector_combined(first: Driver.Handled, second: Driver.Handled) -> Driver.Handled:
  match first second:
    case Driver.Handled{handled, actions} Driver.Handled{following, rest}:
      Driver.Handled{handled || following, List.append(&2, Driver.Action, actions, rest)}

def stop_item_input(item: Item) -> Input:
  match item:
    case Item{_, _, input}: input

def stop_poll_owned(input: Input, finish: StopScenario.Finish) -> Bool:
  match input finish:
    case Event{Driver.Action{Canonical.StopPolled{p, l, r, _}, _, _, _, _}, _, _, issuance}
      StopScenario.Finish{owner, generation, round, _, _, _, _, _, _, _, _, _, _}:
      Nat.is_eq(p, owner) && Nat.is_eq(l, generation) && Nat.is_eq(r, round)
    case _ _: False{}

def stop_poll_cancel(cancel: Bool, state: Types.State, order: Nat) -> Types.State:
  match cancel:
    case True{}: Engine.cancel(state, order)
    case False{}: state

def stop_poll_keep(keep: Bool, item: Item, tail: List<&2, Item>) -> List<&2, Item>:
  match keep:
    case True{}: item <> tail
    case False{}: tail

def stop_poll_items(items: List<&2, Item>, +finish: StopScenario.Finish) -> List<&2, Item>:
  match items:
    case Nil{}: []
    case +item <> tail:
      stop_poll_keep(
        Bool.not(stop_poll_owned(stop_item_input(item), finish)),
        item,
        stop_poll_items(tail, finish)
      )

def stop_poll_orders(
  items: List<&2, Item>,
  state: Types.State,
  +finish: StopScenario.Finish
) -> Types.State:
  match items:
    case Nil{}: state
    case Item{_, order, input} <> tail:
      stop_poll_orders(tail, stop_poll_cancel(stop_poll_owned(input, finish), state, order), finish)

def stop_cancelled(
  state: Types.State,
  queue: Queue,
  jobs: List<&2, Stored>,
  delay: Nat,
  +finish: StopScenario.Finish
) -> Runtime:
  match queue:
    case Queue{+items, sequence, synced}: Runtime{
      stop_poll_orders(items, state, finish),
      Queue{stop_poll_items(items, finish), sequence, synced},
      jobs,
      delay
    }

# Stop completion cancels only the actual expiry-advice slots named by its
# genuine CollectionRetireAdvice actions, matching the public command owner.
def expiry_advice_matches(input: Input, advice: Nat) -> Bool:
  match input:
    case Event{Driver.Action{_, _, _, _, Some{owner}}, _, _, _}: Nat.is_eq(owner, advice)
    case FitEvent{Driver.Action{_, _, _, _, Some{owner}}, _, _, _, _}: Nat.is_eq(owner, advice)
    case _: False{}

def stop_expiry_keep(remove: Bool, item: Item, tail: List<&2, Item>) -> List<&2, Item>:
  match remove:
    case True{}: tail
    case False{}: item <> tail

def stop_expiry_items(items: List<&2, Item>, +advice: Nat) -> List<&2, Item>:
  match items:
    case Nil{}: []
    case +item <> tail:
      stop_expiry_keep(
        expiry_advice_matches(stop_item_input(item), advice),
        item,
        stop_expiry_items(tail, advice)
      )

def stop_expiry_cancel(remove: Bool, state: Types.State, order: Nat) -> Types.State:
  match remove:
    case True{}: Engine.cancel(state, order)
    case False{}: state

def stop_expiry_orders(items: List<&2, Item>, state: Types.State, +advice: Nat) -> Types.State:
  match items:
    case Nil{}: state
    case Item{_, order, +input} <> tail:
      stop_expiry_orders(
        tail,
        stop_expiry_cancel(expiry_advice_matches(input, advice), state, order),
        advice
      )

def stop_expiry_runtime(runtime: Runtime, +advice: Nat) -> Runtime:
  match runtime:
    case Runtime{state, Queue{+items, sequence, synced}, jobs, delay}:
      Runtime{
        stop_expiry_orders(items, state, advice),
        Queue{stop_expiry_items(items, advice), sequence, synced},
        forget_job(jobs, advice),
        delay
      }

def stop_ended_actions(actions: List<&2, Driver.Action>, runtime: Runtime) -> Runtime:
  match actions:
    case Nil{}: runtime
    case Driver.Action{Canonical.CollectionRetireAdvice{advice}, _, _, _, _} <> tail:
      stop_ended_actions(tail, stop_expiry_runtime(runtime, advice))
    case _ <> tail: stop_ended_actions(tail, runtime)

def stop_ended_runtime(ended: Maybe<&2, StopScenario.Ended>, state: Types.State, queue: Queue,
    jobs: List<&2, Stored>, delay: Nat, actions: List<&2, Driver.Action>) -> Runtime:
  match ended:
    case Some{StopScenario.Ended{finish, _}}:
      stop_ended_actions(actions, stop_cancelled(state, queue, jobs, delay, finish))
    case None{}: Runtime{state, queue, jobs, delay}

# The public ordinary handler coalesces its own effects before collector/Stop
# actions are appended; nonordinary retirement must not enter PendingEffects.
def stop_ordinary_issued(issued: Engine.IssuedActions, handled: Bool, first: Driver.Handled,
    following: Driver.Handled, environment: Environment, value: Canonical.Output,
    queue: Queue, jobs: List<&2, Stored>, now: Nat, job: Job, delay: Nat,
    source: Maybe<&2, EmissionContext>) -> Runtime:
  match issued:
    case Engine.IssuedActions{state, actions}:
      interpreted_with(
        collector_combined(first, collector_combined(Driver.Handled{handled, actions}, following)),
        environment,
        value,
        state,
        queue,
        jobs,
        now,
        job,
        delay,
        source
      )

def stop_ordinary_runtime(result: Driver.Handled, +state: Types.State, first: Driver.Handled,
    following: Driver.Handled, environment: Environment, value: Canonical.Output,
    queue: Queue, jobs: List<&2, Stored>, now: Nat, job: Job, delay: Nat,
    source: Maybe<&2, EmissionContext>) -> Runtime:
  match result:
    case Driver.Handled{handled, actions}:
      stop_ordinary_issued(
        Engine.issue_actions(state, actions),
        handled,
        first,
        following,
        environment,
        value,
        queue,
        jobs,
        now,
        job,
        delay,
        source
      )

def stop_ordinary_handled(
  first: Driver.Handled,
  state: Types.State,
  event: Canonical.CanonicalEvent,
  value: Canonical.Output,
  context: Driver.Context,
  handler: Types.State -> Canonical.CanonicalEvent -> Canonical.Output -> Driver.Context -> Driver.Handled
) -> Driver.Handled:
  match first:
    case Driver.Handled{True{}, _}: Driver.Handled{False{}, []}
    case _: handler(state, event, value, context)

def stop_hook_runtime(
  runtime: Runtime,
  +first: Driver.Handled,
  following: Driver.Handled,
  +environment: Environment,
  +value: Canonical.Output,
  +event: Canonical.CanonicalEvent,
  now: Nat,
  +job: Job,
  +candidate: Maybe<&2, Driver.Candidate>,
  +context: Driver.Context,
  receipt: Maybe<&2, Driver.OutcomeReceipt>,
  handler: Types.State -> Canonical.CanonicalEvent -> Canonical.Output -> Driver.Context -> Driver.Handled
) -> Runtime:
  match runtime:
    case Runtime{+state, queue, jobs, +delay}:
      stop_ordinary_runtime(
        stop_ordinary_handled(first, state, event, value, context, handler),
        state,
        first,
        following,
        environment,
        value,
        queue,
        jobs,
        now,
        job,
        delay,
        Some{EmissionContext{context, receipt}}
      )

# The owner supplies an original fit attempt only for the newly issued action.
# Existing queue entries retain their input, order, time and environmental facts.
def stop_fit_input(input: Input, attempt: Nat) -> Input:
  match input:
    case Event{
      Driver.Action{Canonical.CollectionFitCheck{items, bytes}, delay, candidate, binding, expiry},
      job,
      source,
      issuance
    }:
      FitEvent{
        Driver.Action{
          Canonical.CollectionFitCheck{items, bytes},
          delay,
          candidate,
          binding,
          expiry
        },
        job,
        attempt,
        source,
        issuance
      }
    case input: input

def stop_fit_item(fresh: Bool, item: Item, attempt: Nat) -> Item:
  match fresh item:
    case True{} Item{at, order, input}: Item{at, order, stop_fit_input(input, attempt)}
    case False{} item: item

def stop_fit_order(item: Item) -> Nat:
  match item:
    case Item{_, order, _}: order

def stop_fit_items(items: List<&2, Item>, +first: Nat, +attempt: Nat) -> List<&2, Item>:
  match items:
    case Nil{}: []
    case +item <> tail:
      stop_fit_item(Nat.is_le(first, stop_fit_order(item)), item, attempt) <> stop_fit_items(
        tail,
        first,
        attempt
      )

def stop_fit_queue(queue: Queue, first: Nat, attempt: Nat) -> Queue:
  match queue:
    case Queue{items, sequence, synced}: Queue{
      stop_fit_items(items, first, attempt),
      sequence,
      synced
    }

def stop_fit_runtime(runtime: Runtime, original: Queue, attempt: Maybe<&2, Nat>) -> Runtime:
  match runtime original attempt:
    case Runtime{state, queue, jobs, delay} Queue{_, first, _} Some{attempt}:
      Runtime{state, stop_fit_queue(queue, first, attempt), jobs, delay}
    case runtime _ None{}: runtime

def emission_append(
  event: Workload.Emission,
  queue: Queue,
  lifetime: Nat,
  ih: Queue -> Queue
) -> Queue:
  match event:
    case Workload.Emission{+at, p, g, k, task, revision, bytes, units, repair, recurring}:
      ih(
        append(
          queue,
          at,
          Arrival{
            Workload.Emission{at, p, g, k, task, revision, bytes, units, repair, recurring},
            lifetime
          }
        )
      )

def life_value(entry: Maybe<&2, Lifecycle.Entry>) -> Nat:
  match entry:
    case Some{Lifecycle.Entry{_, lifetime, _}}: lifetime
    case None{}: 0n

def emission_owner(event: Workload.Emission) -> Nat:
  match event:
    case Workload.Emission{_, owner, _, _, _, _, _, _, _, _}: owner

def activity_incarnation(scope: Maybe<&2, Nat>) -> Nat:
  match scope:
    case Some{value}: value
    case None{}: 1n

def emissions(events: List<&2, Workload.Emission>, queue: Queue, +state: Types.State) -> Queue:
  match events:
    case Nil{}: queue
    case +event <> tail:
      continuation: Queue -> Queue = q => emissions(tail, q, state)
      emission_append(
        event,
        queue,
        activity_incarnation(Engine.activity_scope(state, emission_owner(event))),
        continuation
      )

# A checked private result carries a refusal beside the unchanged full runtime.
type Interpreted is Data:
  Interpreted{runtime: List<&2, Runtime>, valid: Bool}

def stop_finished_transition(
  changed: Engine.WorkloadTransition,
  original: List<&2, Runtime>
) -> Interpreted:
  match changed original:
    case Engine.WorkloadTransition{+state, events, True{}} Runtime{_, queue, jobs, delay} <> Nil{}:
      Interpreted{[Runtime{state, emissions(events, queue, state), jobs, delay}], True{}}
    case _ original: Interpreted{original, False{}}

def stop_finished_runtime(
  runtime_box: List<&2, Runtime>,
  ended: Maybe<&2, StopScenario.Ended>
) -> Interpreted:
  match runtime_box ended:
    case Runtime{+state, +queue, +jobs, +delay} <> Nil{}
      Some{
        StopScenario.Ended{
          StopScenario.Finish{p, _, _, _, _, _, True{}, _, _, _, _, _, _},
          continuation
        }
      }:
      stop_finished_transition(Engine.workload_action(state, p, Workload.Finished{continuation}),
        [Runtime{state, queue, jobs, delay}])
    case original _: Interpreted{original, True{}}

# Compact callers cannot accept Finish inputs. Their old Runtime ABI remains;
# an unexpected refusal preserves the actual incoming runtime atomically.
def interpreted_original(result: Interpreted, original: Runtime) -> Runtime:
  match result:
    case Interpreted{runtime <> Nil{}, True{}}: runtime
    case _: original

def interpret_stopped(
  stopped: Engine.StopHandled,
  first: Driver.Handled,
  environment: Environment,
  value: Canonical.Output,
  event: Canonical.CanonicalEvent,
  +queue: Queue,
  jobs: List<&2, Stored>,
  now: Nat,
  job: Job,
  delay: Nat,
  candidate: Maybe<&2, Driver.Candidate>,
  context: Driver.Context,
  receipt: Maybe<&2, Driver.OutcomeReceipt>,
  handler: Types.State -> Canonical.CanonicalEvent -> Canonical.Output -> Driver.Context -> Driver.Handled
) -> Interpreted:
  match stopped:
    case Engine.StopHandled{state, +following, +ended, attempt, _}:
      stop_finished_runtime(
        [
          stop_fit_runtime(
            stop_hook_runtime(
              stop_ended_runtime(ended, state, queue, jobs, delay, handled_actions(following)),
              first,
              following,
              environment,
              value,
              event,
              now,
              job,
              candidate,
              context,
              receipt,
              handler
            ),
            queue,
            attempt
          )
        ],
        ended
      )

def stop_profile_facts(
  profile: Maybe<&2, StopProfile>,
  now: Nat,
  delay: Nat,
  lease: Nat
) -> StopScenario.CommandFacts:
  match profile:
    case None{}: StopScenario.CommandFacts{
      now,
      OutputScenario.Certain{},
      delay,
      lease,
      None{},
      None{}
    }
    case Some{StopProfile{outcome, bytes}}: StopScenario.CommandFacts{
      now,
      outcome,
      delay,
      lease,
      bytes,
      None{}
    }
    case Some{FitProfile{outcome, bytes, attempt}}: StopScenario.CommandFacts{
      now,
      outcome,
      delay,
      lease,
      bytes,
      Some{attempt}
    }

def stop_command_facts(environment: Environment, now: Nat) -> StopScenario.CommandFacts:
  match environment:
    case Environment{_, _, _, _, delay, lease, profile, _}: stop_profile_facts(
      profile,
      now,
      delay,
      lease
    )

def failed_submission_output(active: Bool, facts: StopScenario.CommandFacts,
    event: Canonical.CanonicalEvent, command: Canonical.Output) -> Driver.Handled:
  match active facts event command:
    case True{} StopScenario.CommandFacts{now, OutputScenario.Failed{}, delay, lease, _, _}
      Canonical.SubmissionBegin{advice, _, _, token, _, _, _, _} Canonical.EventEstablished{
        Canonical.SubmissionBegun{}
      }:
      Driver.Handled{
        True{},
        Driver.output_actions(
          OutputScenario.issued(
            OutputScenario.Capture{
              OutputScenario.Individual{advice, token},
              now,
              OutputScenario.Failed{},
              delay,
              lease
            }
          )
        )
      }
    case _ _ _ _: Driver.Handled{False{}, []}

def stop_failed_submission(stopped: Engine.StopHandled, facts: StopScenario.CommandFacts,
    +event: Canonical.CanonicalEvent, command: Canonical.Output) -> Engine.StopHandled:
  match stopped event:
    case Engine.StopHandled{+state, following, ended, fit_attempt, output}
      Canonical.SubmissionBegin{_, +group, _, _, _, _, _, _}:
      Engine.StopHandled{
        state,
        collector_combined(
          following,
          failed_submission_output(Engine.stop_active(state, group), facts, event, command)
        ),
        ended,
        fit_attempt,
        output
      }
    case unchanged _: unchanged

def stop_command_with_failed_output(
  state: Types.State,
  +event: Canonical.CanonicalEvent,
  +command: Canonical.Output,
  context: Driver.Context,
  environment: Environment,
  now: Nat
) -> Engine.StopHandled:
  +facts = stop_command_facts(environment, now)
  stop_failed_submission(
    Engine.stop_command(state, event, command, context, facts),
    facts,
    event,
    command
  )

def interpret_collected(
  changed: Engine.CollectorHandled,
  +environment: Environment,
  +value: Canonical.Output,
  +event: Canonical.CanonicalEvent,
  +queue: Queue,
  +jobs: List<&2, Stored>,
  +now: Nat,
  +job: Job,
  +delay: Nat,
  +candidate: Maybe<&2, Driver.Candidate>,
  +context: Driver.Context,
  receipt: Maybe<&2, Driver.OutcomeReceipt>,
  handler: Types.State -> Canonical.CanonicalEvent -> Canonical.Output -> Driver.Context -> Driver.Handled
) -> Interpreted:
  match changed:
    case Engine.CollectorHandled{+state, first}:
      interpret_stopped(
        stop_command_with_failed_output(state, event, value, context, environment, now),
        first,
        environment,
        value,
        event,
        queue,
        jobs,
        now,
        job,
        delay,
        candidate,
        context,
        receipt,
        handler
      )

def interpret_prepared(
  prepared: Engine.PreparedCommandContext,
  +environment: Environment,
  +value: Canonical.Output,
  +event: Canonical.CanonicalEvent,
  queue: Queue,
  jobs: List<&2, Stored>,
  now: Nat,
  job: Job,
  delay: Nat,
  candidate: Maybe<&2, Driver.Candidate>,
  handler: Types.State -> Canonical.CanonicalEvent -> Canonical.Output -> Driver.Context -> Driver.Handled
) -> Interpreted:
  match prepared:
    case Engine.PreparedCommandContext{+state, +context, receipt}:
      interpret_collected(
        Engine.collector_command(state, event, value, context),
        environment,
        value,
        event,
        queue,
        jobs,
        now,
        job,
        delay,
        candidate,
        context,
        receipt,
        handler
      )

def interpret_with_handler(
  +environment: Environment,
  +value: Canonical.Output,
  +state: Types.State,
  +event: Canonical.CanonicalEvent,
  +queue: Queue,
  +jobs: List<&2, Stored>,
  +now: Nat,
  +job: Job,
  +delay: Nat,
  +candidate: Maybe<&2, Driver.Candidate>,
  handler: Types.State -> Canonical.CanonicalEvent -> Canonical.Output -> Driver.Context -> Driver.Handled
) -> Interpreted:
  interpret_prepared(
    Engine.prepare_command_context(
      state,
      value,
      source_job(job),
      environment_outcomes(environment),
      Driver.with_scope(
        context_with(environment, state, job, delay, candidate),
        Driver.context_scope(event, job_partition(job))
      )
    ),
    environment,
    value,
    event,
    queue,
    jobs,
    now,
    job,
    delay,
    candidate,
    handler
  )

def default_handler(state: Types.State, event: Canonical.CanonicalEvent,
    command: Canonical.Output, context: Driver.Context) -> Driver.Handled:
  Engine.handle(state, event, command, context)

def interpret_with(environment: Environment, value: Canonical.Output, +state: Types.State,
    event: Canonical.CanonicalEvent, +queue: Queue, +jobs: List<&2, Stored>, now: Nat,
    job: Job, +delay: Nat, candidate: Maybe<&2, Driver.Candidate>) -> Runtime:
  interpreted_original(
    interpret_with_handler(
      environment,
      value,
      state,
      event,
      queue,
      jobs,
      now,
      job,
      delay,
      candidate,
      default_handler
    ),
    Runtime{state, queue, jobs, delay}
  )

def interpret(value: Canonical.Output, state: Types.State, event: Canonical.CanonicalEvent,
    queue: Queue, jobs: List<&2, Stored>, now: Nat, job: Job, delay: Nat,
    candidate: Maybe<&2, Driver.Candidate>) -> Runtime:
  interpret_with(
    default_environment(),
    value,
    state,
    event,
    queue,
    jobs,
    now,
    job,
    delay,
    candidate
  )

def command_interpret_with_handler(
  environment: Environment,
  +command: Canonical.Output,
  +state: Types.State,
  event: Canonical.CanonicalEvent,
  queue: Queue,
  +jobs: List<&2, Stored>,
  now: Nat,
  +job: Job,
  delay: Nat,
  candidate: Maybe<&2, Driver.Candidate>,
  handler: Types.State -> Canonical.CanonicalEvent -> Canonical.Output -> Driver.Context -> Driver.Handled
) -> Interpreted:
  +actual=command_job(command, jobs, job)
  interpret_with_handler(
    environment,
    command,
    state,
    event,
    queue,
    remember(command, jobs, actual),
    now,
    actual,
    delay,
    candidate,
    handler
  )

def command_interpret_with(environment: Environment, command: Canonical.Output,
    +state: Types.State, event: Canonical.CanonicalEvent, +queue: Queue, +jobs: List<&2, Stored>,
    now: Nat, job: Job, +delay: Nat, candidate: Maybe<&2, Driver.Candidate>) -> Runtime:
  interpreted_original(
    command_interpret_with_handler(
      environment,
      command,
      state,
      event,
      queue,
      jobs,
      now,
      job,
      delay,
      candidate,
      default_handler
    ),
    Runtime{state, queue, jobs, delay}
  )

def command_step_with(
  environment: Environment,
  command: Canonical.Output,
  state: Types.State,
  event: Canonical.CanonicalEvent,
  queue: Queue,
  jobs: List<&2, Stored>,
  now: Nat,
  job: Job,
  delay: Nat,
  candidate: Maybe<&2, Driver.Candidate>,
  ih: Runtime -> Runtime
) -> Runtime:
  ih(
    command_interpret_with(
      environment,
      command,
      state,
      event,
      queue,
      jobs,
      now,
      job,
      delay,
      candidate
    )
  )

def command_step(command: Canonical.Output, state: Types.State, event: Canonical.CanonicalEvent,
    queue: Queue, jobs: List<&2, Stored>, now: Nat, job: Job, delay: Nat,
    candidate: Maybe<&2, Driver.Candidate>, ih: Runtime -> Runtime) -> Runtime:
  command_step_with(
    default_environment(),
    command,
    state,
    event,
    queue,
    jobs,
    now,
    job,
    delay,
    candidate,
    ih
  )

def outputs(list: List<&2, Canonical.Output>, runtime: Runtime, +event: Canonical.CanonicalEvent,
    +now: Nat, +job: Job, +candidate: Maybe<&2, Driver.Candidate>) -> Runtime:
  match list runtime:
    case Nil{} runtime: runtime
    case head <> tail Runtime{state, queue, jobs, delay}:
      command_step(head, state, event, queue, jobs, now, job, delay, candidate,
        next => outputs(tail, next, event, now, job, candidate))

def transitioned(
  transition: Engine.Transition,
  +before: Types.State,
  +event: Canonical.CanonicalEvent,
  queue: Queue,
  jobs: List<&2, Stored>,
  +job: Job,
  +now: Nat,
  +delay: Nat,
  candidate: Maybe<&2, Driver.Candidate>,
  ih: Runtime -> List<&2, List<&2, Nat>>
) -> List<&2, List<&2, Nat>>:
  match transition:
    case Engine.Transition{+state, Canonical.Advanced{_, +list}}:
      continued(
        outputs(list, Runtime{state, queue, jobs, delay}, event, now, job, candidate),
        before,
        event,
        job,
        now,
        delay,
        list,
        ih
      )
    case Engine.Transition{+state, Canonical.Rejected{_, _}}:
      canonical_row(before, state, event, job_partition(job), now, 1n, []) <>
        ih(
          Runtime{state, actions(Engine.after(before, state, event), queue, now, job), jobs, delay}
        )

def job_lifetime(job: Job) -> Nat:
  match job:
    case Job{_, lifetime, _, _, _}: lifetime
    case NoJob{_, lifetime}: lifetime
    case Unbound{Driver.SourceJob{_, lifetime, _, _, _}}: lifetime

def edit_valid(
  valid: Bool,
  +state: Types.State,
  queue: Queue,
  jobs: List<&2, Stored>,
  +job: Job,
  now: Nat,
  delay: Nat,
  ih: Runtime -> List<&2, List<&2, Nat>>
) -> List<&2, List<&2, Nat>>:
  match valid:
    case True{}: edit_plan(
      Engine.edit_attempt(state, job_partition(job), job_lifetime(job)),
      queue,
      jobs,
      job,
      now,
      delay,
      ih
    )
    case False{}: ih(Runtime{state, queue, jobs, delay})

def graph_valid(
  valid: Bool,
  +state: Types.State,
  queue: Queue,
  jobs: List<&2, Stored>,
  +p: Nat,
  l: Nat,
  r: Nat,
  +op: Nat,
  position: Nat,
  event: Graph.GraphEvent,
  now: Nat,
  delay: Nat,
  ih: Runtime -> List<&2, List<&2, Nat>>
) -> List<&2, List<&2, Nat>>:
  match valid:
    case True{}: graph_result(
      Engine.graph_step(state, Types.GraphKey{p, l, r, op, 0n}, position, graph_limits(), event),
      queue,
      jobs,
      p,
      op,
      now,
      delay,
      ih
    )
    case False{}: ih(Runtime{state, queue, jobs, delay})



def workload_changed(
  changed: Engine.WorkloadTransition,
  queue: Queue,
  jobs: List<&2, Stored>,
  delay: Nat,
  ih: Runtime -> List<&2, List<&2, Nat>>
) -> List<&2, List<&2, Nat>>:
  match changed:
    case Engine.WorkloadTransition{+state, events, True{}}: ih(
      Runtime{state, emissions(events, queue, state), jobs, delay}
    )
    case _: [[97n]]

def arrival_valid(
  valid: Bool,
  event: Workload.Emission,
  +lifetime: Nat,
  +state: Types.State,
  queue: Queue,
  jobs: List<&2, Stored>,
  delay: Nat,
  ih: Runtime -> List<&2, List<&2, Nat>>
) -> List<&2, List<&2, Nat>>:
  match valid event:
    case False{} _: ih(Runtime{state, queue, jobs, delay})
    case True{} Workload.Emission{_, owner, _, 0, _, _, _, _, _, _}:
      workload_changed(
        Engine.workload_action(state, owner, Workload.Next{}),
        queue,
        jobs,
        delay,
        ih
      )
    case True{} Workload.Emission{at, +owner, _, 1, _, _, bytes, units, _, _}:
      edit_plan(
        Engine.activity_edit(state, owner, lifetime),
        queue,
        jobs,
        Job{owner, Engine.activity_lifetime(state, owner), bytes, units, None{}},
        at,
        delay,
        ih
      )
    case True{} _: ih(Runtime{state, queue, jobs, delay})

def arrival_checked(
  event: Workload.Emission,
  +lifetime: Nat,
  +state: Types.State,
  queue: Queue,
  jobs: List<&2, Stored>,
  delay: Nat,
  ih: Runtime -> List<&2, List<&2, Nat>>
) -> List<&2, List<&2, Nat>>:
  match event:
    case Workload.Emission{at, +p, +g, k, task, revision, bytes, units, repair, +recurring}:
      arrival_valid(
        Engine.activity_valid(state, p, lifetime) && Engine.workload_valid(state, p, g, recurring),
        Workload.Emission{at, p, g, k, task, revision, bytes, units, repair, recurring},
        lifetime,
        state,
        queue,
        jobs,
        delay,
        ih
      )

def arrival(
  +event: Workload.Emission,
  +lifetime: Nat,
  +state: Types.State,
  queue: Queue,
  jobs: List<&2, Stored>,
  delay: Nat,
  ih: Runtime -> List<&2, List<&2, Nat>>
) -> List<&2, List<&2, Nat>>:
  arrival_checked(event, lifetime, state, queue, jobs, delay, ih)

def input(input: Input, +state: Types.State, queue: Queue, jobs: List<&2, Stored>,
    +now: Nat, +delay: Nat, ih: Runtime -> List<&2, List<&2, Nat>>) -> List<&2, List<&2, Nat>>:
  match input:
    case SourceEdit{+p, +activity, bytes, units, outcome}:
      edit_plan(Engine.activity_edit(state, p, activity), queue, jobs,
        Job{p, Engine.activity_lifetime(state, p), bytes, units, outcome}, now, delay, ih)
    case Edit{+job}: edit_valid(
      Engine.activity_valid(state, job_partition(job), job_lifetime(job)),
      state,
      queue,
      jobs,
      job,
      now,
      delay,
      ih
    )
    case Event{Driver.Action{+event, _, +candidate, _, _}, +job, _, issuance}:
      +fenced = Engine.fence(state, event, True{}, context(state, job, delay, candidate))
      transitioned(
        Engine.step(state, fenced),
        state,
        fenced,
        queue,
        jobs,
        job,
        now,
        delay,
        candidate,
        ih
      )
    case Fact{+partition, +lifetime, +round, +operation, position, event}:
      graph_valid(
        Engine.preparation_active(state, partition, lifetime, round, operation),
        state,
        queue,
        jobs,
        partition,
        lifetime,
        round,
        operation,
        position,
        event,
        now,
        delay,
        ih
      )
    case Arrival{event, lifetime}: arrival(event, lifetime, state, queue, jobs, delay, ih)
    case Cache{_, _}: [[97n]]
    case Finish{_}: [[97n]]
    case FinishIntent{_, _, _, _}: [[97n]]
    case FitEvent{_, _, _, _, issuance}: [[97n]]
    case Missing{}: [[97n]]

def taken(
  taken: Engine.Taken,
  +items: List<&2, Item>,
  +sequence: Nat,
  jobs: List<&2, Stored>,
  delay: Nat,
  ih: Runtime -> List<&2, List<&2, Nat>>
) -> List<&2, List<&2, Nat>>:
  match taken:
    case Engine.Taken{state, Some{Scheduler.Entry{now, +order}}}:
      input(
        lookup(items, order),
        state,
        Queue{remove(items, order), sequence, sequence},
        jobs,
        now,
        delay,
        ih
      )
    case Engine.Taken{_, None{}}: []

def selected_state(states: List<&2, Types.State>, +items: List<&2, Item>, +sequence: Nat,
    synced: Nat, jobs: List<&2, Stored>, delay: Nat,
    ih: Carrier -> List<&2, List<&2, Nat>>) -> List<&2, List<&2, Nat>>:
  match states:
    case Nil{}: [[97n]]
    case state <> _:
      continuation: Runtime -> List<&2, List<&2, Nat>> = next => ih(carrier(next))
      taken(Engine.take(sync(items, state, synced)), items, sequence, jobs, delay, continuation)

def selected(runtime: Carrier, ih: Carrier -> List<&2, List<&2, Nat>>) -> List<&2, List<&2, Nat>>:
  match runtime:
    case Carrier{states, Queue{items, sequence, synced}, jobs, delay}:
      selected_state(states, items, sequence, synced, jobs, delay, ih)




def initialized(changed: Engine.WorkloadTransition, queue: Queue) -> Initialized:
  match changed:
    case Engine.WorkloadTransition{+state, events, True{}}: Initialized{
      state,
      emissions(events, queue, state)
    }
    case Engine.WorkloadTransition{state, _, False{}}: Initialized{
      state,
      Queue{[Item{0n, 0n, Missing{}}], 1n, 0n}
    }

def second(initial: Initialized) -> Initialized:
  match initial:
    case Initialized{state, queue}: initialized(
      Engine.workload_action(state, 2n, Workload.Next{}),
      queue
    )

def initial() -> Initialized:
  second(initialized(Engine.workload_action(configured(), 1n, Workload.Next{}), Queue{[], 0n, 0n}))

def state_code(status: Lifecycle.Status) -> Nat:
  match status:
    case Lifecycle.Active{}: 0n
    case Lifecycle.Disconnected{}: 1n
    case Lifecycle.Removed{}: 2n

def lifecycle(result: Engine.LifecycleTransition, queue: Queue, jobs: List<&2, Stored>, delay: Nat,
    ih: Runtime -> List<&2, List<&2, Nat>>) -> List<&2, List<&2, Nat>>:
  match result:
    case Engine.LifecycleTransition{+state, Lifecycle.Changed{_, Some{Lifecycle.Entry{+p, +old, _}},
        Some{Lifecycle.Entry{_, new, status}}, True{}}, Cleanup.CleanupPlan{list, _, _}, events}:
      [80n, Engine.clock(state), p, old, new, state_code(status)] <>
        ih(Runtime{state, emissions(events, actions(list, queue, Engine.clock(state),
          Job{p, old, 10n, [5n], Some{Canonical.RequestFinding{}}}), state), jobs, delay})
    case _: [[97n]]

def stage_bound(stage: Stage, boundary: Nat) -> Nat:
  match stage:
    case Resumed{}: 30n
    case _: boundary

def fresh(runtime: Runtime, at: Nat) -> Runtime:
  match runtime:
    case Runtime{state, queue, jobs, delay}:
      Runtime{
        state,
        append(queue, at, Edit{Job{1n, 2n, 10n, [5n], Some{Canonical.RequestFinding{}}}}),
        jobs,
        delay
      }

def ending_state(states: List<&2, Types.State>, stage: Stage, queue: Queue,
    jobs: List<&2, Stored>, delay: Nat, action: Lifecycle.Action, new_at: Nat,
    ih: Carrier -> Stage -> List<&2, List<&2, Nat>>) -> List<&2, List<&2, Nat>>:
  match states stage:
    case state <> _ Started{}:
      continuation: Runtime -> List<&2, List<&2, Nat>> = next => ih(carrier(next), Departed{})
      lifecycle(Engine.lifecycle_action(state, 1n, action), queue, jobs, delay, continuation)
    case state <> _ Departed{}:
      continuation: Runtime -> List<&2, List<&2, Nat>> = next => ih(
        carrier(fresh(next, new_at)),
        Resumed{}
      )
      lifecycle(
        Engine.lifecycle_action(state, 1n, Lifecycle.Resume{}),
        queue,
        jobs,
        delay,
        continuation
      )
    case _ Resumed{}: []
    case Nil{} _: [[97n]]

def ending(stage: Stage, runtime: Carrier, action: Lifecycle.Action, new_at: Nat,
    ih: Carrier -> Stage -> List<&2, List<&2, Nat>>) -> List<&2, List<&2, Nat>>:
  match runtime:
    case Carrier{states, queue, jobs, delay}: ending_state(
      states,
      stage,
      queue,
      jobs,
      delay,
      action,
      new_at,
      ih
    )

def in_bound(valid: Bool, runtime: Carrier, +stage: Stage, action: Lifecycle.Action, new_at: Nat,
    ih: Carrier -> Stage -> List<&2, List<&2, Nat>>) -> List<&2, List<&2, Nat>>:
  match valid:
    case True{}: selected(runtime, next => ih(next, stage))
    case False{}: ending(stage, runtime, action, new_at, ih)

def bounded(
  entries: List<&2, Scheduler.Entry>,
  runtime: Carrier,
  +stage: Stage,
  action: Lifecycle.Action,
  boundary: Nat,
  new_at: Nat,
  ih: Carrier -> Stage -> List<&2, List<&2, Nat>>
) -> List<&2, List<&2, Nat>>:
  match entries:
    case Scheduler.Entry{at, _} <> _: in_bound(
      Nat.is_le(at, stage_bound(stage, boundary)),
      runtime,
      stage,
      action,
      new_at,
      ih
    )
    case Nil{}: ending(stage, runtime, action, new_at, ih)

def published(
  states: List<&2, Types.State>,
  +items: List<&2, Item>,
  +sequence: Nat,
  synced: Nat,
  jobs: List<&2, Stored>,
  delay: Nat,
  stage: Stage,
  action: Lifecycle.Action,
  boundary: Nat,
  new_at: Nat,
  ih: Carrier -> Stage -> List<&2, List<&2, Nat>>
) -> List<&2, List<&2, Nat>>:
  match states:
    case Nil{}: [[97n]]
    case state <> _:
      +state = sync(items, state, synced)
      bounded(
        Engine.queued(state),
        Carrier{[state], Queue{items, sequence, sequence}, jobs, delay},
        stage,
        action,
        boundary,
        new_at,
        ih
      )

def next(runtime: Carrier, stage: Stage, action: Lifecycle.Action, boundary: Nat, new_at: Nat,
    ih: Carrier -> Stage -> List<&2, List<&2, Nat>>) -> List<&2, List<&2, Nat>>:
  match runtime:
    case Carrier{states, Queue{items, sequence, synced}, jobs, delay}:
      published(states, items, sequence, synced, jobs, delay, stage, action, boundary, new_at, ih)

def loop_carrier(
  fuel: Nat,
  runtime: Carrier,
  stage: Stage,
  +action: Lifecycle.Action,
  +boundary: Nat,
  +new_at: Nat
) -> List<&2, List<&2, Nat>>:
  match fuel:
    case 0n: [[98n]]
    case 1n+rest:
      continuation: Carrier -> Stage -> List<&2, List<&2, Nat>> = following => following_stage => loop_carrier(
        rest,
        following,
        following_stage,
        action,
        boundary,
        new_at
      )
      next(runtime, stage, action, boundary, new_at, continuation)

def loop(
  fuel: Nat,
  runtime: Runtime,
  stage: Stage,
  action: Lifecycle.Action,
  boundary: Nat,
  new_at: Nat
) -> List<&2, List<&2, Nat>>:
  loop_carrier(fuel, carrier(runtime), stage, action, boundary, new_at)

def original_inputs(
  initial: Initialized,
  action: Lifecycle.Action,
  boundary: Nat,
  new_at: Nat
) -> List<&2, List<&2, Nat>>:
  match initial:
    case Initialized{state, queue}:
      loop(
        120n,
        Runtime{
          state,
          append(
            append(
              append(queue, 0n, Edit{Job{1n, 1n, 10n, [5n], Some{Canonical.RequestFinding{}}}}),
              0n,
              Edit{Job{2n, 1n, 20n, [7n], Some{Canonical.RequestFinding{}}}}
            ),
            4n,
            Edit{Job{1n, 1n, 90n, [90n], Some{Canonical.RequestFinding{}}}}
          ),
          [],
          20n
        },
        Started{},
        action,
        boundary,
        new_at
      )

def run(action: Lifecycle.Action, boundary: Nat, new_at: Nat) -> List<&2, List<&2, Nat>>:
  original_inputs(initial(), action, boundary, new_at)

# Internal transport retains this existing recursive carrier across projections.
# Types.State stays opaque here, including every present and future scenario field.
def runtime_valid(runtime: List<&2, Runtime>) -> Bool:
  match runtime:
    case _ <> Nil{}: True{}
    case _: False{}

def runtime_states(runtime: List<&2, Runtime>) -> List<&2, Types.State>:
  match runtime:
    case Runtime{state, _, _, _} <> Nil{}: [state]
    case _: []

def runtime_items(runtime: List<&2, Runtime>) -> List<&2, Item>:
  match runtime:
    case Runtime{_, Queue{items, _, _}, _, _} <> Nil{}: items
    case _: []

def runtime_sequence(runtime: List<&2, Runtime>) -> Nat:
  match runtime:
    case Runtime{_, Queue{_, sequence, _}, _, _} <> Nil{}: sequence
    case _: 0n

def runtime_entries(runtime: List<&2, Runtime>) -> List<&2, Scheduler.Entry>:
  match runtime:
    case Runtime{state, _, _, _} <> Nil{}: Engine.queued(state)
    case _: []

def runtime_originals(runtime: List<&2, Runtime>) -> List<&2, Callbacks.Original>:
  match runtime:
    case Runtime{state, _, _, _} <> Nil{}: Engine.callback_originals(state)
    case _: []

def runtime_synced_state(runtime: List<&2, Runtime>) -> List<&2, Types.State>:
  match runtime:
    case Runtime{state, Queue{items, _, synced}, _, _} <> Nil{}: [sync(items, state, synced)]
    case _: []

def runtime_synced(states: List<&2, Types.State>, runtime: List<&2, Runtime>) -> List<&2, Runtime>:
  match states runtime:
    case state <> Nil{} Runtime{_, Queue{items, +sequence, _}, jobs, delay} <> Nil{}:
      [Runtime{state, Queue{items, sequence, sequence}, jobs, delay}]
    case _ runtime: runtime

def runtime_sync(+runtime: List<&2, Runtime>) -> List<&2, Runtime>:
  runtime_synced(runtime_synced_state(runtime), runtime)

# Immutable physical facts are read at the actual selected transition, never
# synthesized from an endpoint or the configured output profile.
def frame_receipt_items(
  originals: List<&2, Callbacks.Original>,
  +order: Nat
) -> Maybe<&2, Callbacks.Fact>:
  match originals:
    case Nil{}: None{}
    case Callbacks.Original{+fact, _, scheduled} <> tail:
      Bool.pick(
        Maybe<&2, Callbacks.Fact>,
        Nat.is_eq(scheduled, order),
        Some{fact},
        frame_receipt_items(tail, order)
      )

def frame_receipt(before: List<&2, Runtime>, order: Nat) -> Maybe<&2, Callbacks.Fact>:
  frame_receipt_items(runtime_originals(before), order)

def frame_scope_commands(outputs: List<&2, Canonical.Output>, +before: Types.State,
    +after: Types.State, +provided: Maybe<&2, Nat>) -> List<&2, Maybe<&2, Nat>>:
  match outputs:
    case Nil{}: []
    case command <> tail:
      Engine.scope_command(before, after, command, provided) <> frame_scope_commands(
        tail,
        before,
        after,
        provided
      )

def frame_scope_states(before: List<&2, Types.State>, after: List<&2, Types.State>,
    outputs: List<&2, Canonical.Output>, event: Canonical.CanonicalEvent,
    provided: Maybe<&2, Nat>) -> List<&2, Maybe<&2, Nat>>:
  match before after:
    case +before <> Nil{} after <> Nil{}:
      frame_scope_commands(
        outputs,
        before,
        after,
        Engine.scope_event(before, before, event, provided)
      )
    case _ _: []

def frame_scopes(result: Canonical.Step, before: List<&2, Runtime>, after: List<&2, Runtime>,
    event: Canonical.CanonicalEvent, provided: Maybe<&2, Nat>) -> List<&2, Maybe<&2, Nat>>:
  match result:
    case Canonical.Advanced{_, outputs}: frame_scope_states(
      runtime_states(before),
      runtime_states(after),
      outputs,
      event,
      provided
    )
    case Canonical.Rejected{_, _}: []

# Full structural observation seam for consumers of this same factual edge.
# Existing compact fixture entry points remain unchanged. A command hook supplies
# original input captures; all outputs and transitions still come from Engine.
type PhysicalDelivery is Data:
  PhysicalDelivery{
    before: List<&2, Runtime>,
    after: List<&2, Runtime>,
    action: Maybe<&2, Driver.Action>
  }

type ObservedFrame is Data:
  CanonicalFrame{
    before: List<&2, Types.State>,
    after: List<&2, Types.State>,
    time: Nat,
    order: Nat,
    event: Canonical.CanonicalEvent,
    result: List<&2, Canonical.Step>,
    runtime_before: List<&2, Runtime>,
    runtime_after: List<&2, Runtime>,
    provided: Maybe<&2, Nat>,
    output_scopes: List<&2, Maybe<&2, Nat>>,
    receipt: Maybe<&2, Callbacks.Fact>,
    physical: List<&2, PhysicalDelivery>
  }
  GraphFrame{
    before: List<&2, Types.State>,
    after: List<&2, Types.State>,
    time: Nat,
    order: Nat,
    key: Types.GraphKey,
    position: Nat,
    event: Graph.GraphEvent,
    result: List<&2, Types.GraphTransition>,
    runtime_before: List<&2, Runtime>,
    runtime_after: List<&2, Runtime>,
    provided: Maybe<&2, Nat>,
    output_scopes: List<&2, Maybe<&2, Nat>>,
    receipt: Maybe<&2, Callbacks.Fact>,
    physical: List<&2, PhysicalDelivery>
  }
  CacheFrame{
    before: List<&2, Types.State>,
    after: List<&2, Types.State>,
    time: Nat,
    order: Nat,
    fact: CacheRuntime.Fact,
    event: Canonical.CanonicalEvent,
    result: List<&2, Canonical.Step>,
    runtime_before: List<&2, Runtime>,
    runtime_after: List<&2, Runtime>,
    provided: Maybe<&2, Nat>,
    output_scopes: List<&2, Maybe<&2, Nat>>,
    receipt: Maybe<&2, Callbacks.Fact>,
    physical: List<&2, PhysicalDelivery>
  }
  FinishFrame{
    before: List<&2, Types.State>,
    after: List<&2, Types.State>,
    time: Nat,
    order: Nat,
    input: StopScenario.Input,
    finish: Maybe<&2, StopScenario.Finish>,
    created: Bool,
    runtime_before: List<&2, Runtime>,
    runtime_after: List<&2, Runtime>,
    provided: Maybe<&2, Nat>,
    output_scopes: List<&2, Maybe<&2, Nat>>,
    receipt: Maybe<&2, Callbacks.Fact>,
    physical: List<&2, PhysicalDelivery>
  }
  UnexpectedInput{}
# A callback is linear (Type). It returns the next callback with the updated
# factual captures. Factories must build this finite chain from the actual
# shrinking command list; neither callback nor initial captures are copied.
type CommandHook<-F: Data> is Type:
  HookEnd{facts: F}
  HookFault{facts: F}
  HookNext{
    facts: F,
    handle: Types.State -> Canonical.CanonicalEvent -> Canonical.Output -> Driver.Context -> Driver.Handled,
    apply: F -> Canonical.Output -> List<&2, Runtime> -> (List<&2, Runtime> & CommandHook<F>)
  }
type TransitionHook<-F: Data> is Type:
  TransitionHook{
    hook: CommandHook<F>,
    apply: List<&2, Runtime> -> List<&2, Runtime> -> Canonical.CanonicalEvent -> Canonical.Step -> Nat -> CommandHook<F> -> (List<&2, Runtime> & CommandHook<F>)
  }

def transition_identity(-F: Data, _before: List<&2, Runtime>, after: List<&2, Runtime>,
    _event: Canonical.CanonicalEvent, _result: Canonical.Step, _now: Nat,
    hook: CommandHook<F>) -> List<&2, Runtime> & CommandHook<F>:
  (after, hook)

def transition_hook(-F: Data, hook: CommandHook<F>) -> TransitionHook<F>:
  TransitionHook{hook, transition_identity(F)}

def transition_commands(-F: Data, transition: TransitionHook<F>) -> CommandHook<F>:
  match transition:
    case TransitionHook{hook, _}: hook

type Commanded<-F: Data> is Type:
  Commanded{runtime: List<&2, Runtime>, hook: CommandHook<F>, valid: Bool}
type Observed<-F: Data> is Type:
  Observed{runtime: List<&2, Runtime>, frame: Maybe<&2, ObservedFrame>, hook: CommandHook<F>}

def snapshot_after(before: List<&2, Types.State>, after: List<&2, Types.State>,
    event: Canonical.CanonicalEvent) -> List<&2, Driver.Action>:
  match before after:
    case before <> Nil{} after <> Nil{}: Engine.after(before, after, event)
    case _ _: []

# Wake facts use the same captured Stop scope and cutoff as public/NativeRun.
# The transport only avoids a duplicate original poll at the same queue time.
def stop_wake_event(event: Canonical.CanonicalEvent) -> Bool:
  match event:
    case Canonical.PreparationCompleted{_, _, _, _, _}: True{}
    case Canonical.ReviewServiceRequestSettled{_, _, _, _, _, _, _}: True{}
    case Canonical.SubmissionTerminal{_, _, _}: True{}
    case Canonical.CollectionReleaseLease{_, _}: True{}
    case _: False{}

def stop_wake_queued(items: List<&2, Item>, +finish: StopScenario.Finish, +now: Nat) -> Bool:
  match items:
    case Nil{}: False{}
    case Item{at, _, input} <> tail:
      (Nat.is_eq(at, now) && stop_poll_owned(input, finish)) || stop_wake_queued(tail, finish, now)

def stop_wake_present(queue: Queue, finish: StopScenario.Finish, now: Nat) -> Bool:
  match queue:
    case Queue{items, _, _}: stop_wake_queued(items, finish, now)

def stop_wake_append(found: Bool, queue: Queue, finish: StopScenario.Finish, +now: Nat) -> Queue:
  match found finish:
    case False{} StopScenario.Finish{
      +p,
      +l,
      r,
      a,
      t,
      cutoff,
      recurring,
      selected,
      waiting,
      count,
      started,
      fit,
      output
    }:
      append(
        queue,
        now,
        Event{
          Driver.immediate(
            StopScenario.poll(StopScenario.Capture{p, l, r, a, t, started, cutoff}, now),
            False{}
          ),
          NoJob{p, l},
          None{},
          Environmental{None{}}
        }
      )
    case True{} _: queue

def stop_wake_finish(+queue: Queue, +finish: StopScenario.Finish, +now: Nat) -> Queue:
  match finish:
    case StopScenario.Finish{_, _, _, _, _, _, _, _, True{}, _, _, _, _}:
      stop_wake_append(stop_wake_present(queue, finish, now), queue, finish, now)
    case _: queue

def stop_wake_finishes(finishes: List<&2, StopScenario.Finish>, queue: Queue, +now: Nat) -> Queue:
  match finishes:
    case Nil{}: queue
    case finish <> tail: stop_wake_finishes(tail, stop_wake_finish(queue, finish, now), now)

def stop_wake_queue(wake: Bool, state: Types.State, queue: Queue, now: Nat) -> Queue:
  match wake:
    case True{}: stop_wake_finishes(Engine.stop_entries(state), queue, now)
    case False{}: queue

def completed_payload(result: Canonical.Step, event: Canonical.CanonicalEvent,
    state: Types.State) -> List<&2, Driver.Action>:
  match result:
    case Canonical.Advanced{_, outputs}: Collector.completed_payload(
      Minimal.submission_recorded(outputs), event, Engine.canonical(state))
    case _: []

def observed_collector_finished(
  -F: Data,
  changed: Engine.CollectorHandled,
  emitted: List<&2, Driver.Action>,
  queue: Queue,
  jobs: List<&2, Stored>,
  delay: Nat,
  +before: List<&2, Runtime>,
  +event: Canonical.CanonicalEvent,
  +now: Nat,
  +order: Nat,
  +job: Job,
  +result: Canonical.Step,
  hook: CommandHook<F>
) -> Observed<F>:
  match changed:
    case Engine.CollectorHandled{+state, Driver.Handled{_, following}}:
      +after: List<&2, Runtime> = runtime_sync(
        [
          Runtime{
            state,
            stop_wake_queue(
              stop_wake_event(event),
              state,
              actions(
                List.append(
                  &2,
                  Driver.Action,
                  emitted,
                  List.append(&2, Driver.Action, following, completed_payload(result, event, state))
                ),
                queue,
                now,
                job
              ),
              now
            ),
            jobs,
            delay
          }
        ]
      )
      Observed{
        after,
        Some{
          CanonicalFrame{
            runtime_states(before),
            runtime_states(after),
            now,
            order,
            event,
            [result],
            before,
            after,
            Some{job_partition(job)},
            frame_scopes(result, before, after, event, Some{job_partition(job)}),
            None{},
            []
          }
        },
        hook
      }

def observed_finished_ready(-F: Data, emitted: List<&2, Driver.Action>, runtime: List<&2, Runtime>,
    before: List<&2, Runtime>, +event: Canonical.CanonicalEvent, now: Nat, order: Nat,
    job: Job, result: Canonical.Step, hook: CommandHook<F>) -> Observed<F>:
  match runtime:
    case Runtime{state, queue, jobs, delay} <> Nil{}:
      observed_collector_finished(
        F,
        Engine.collector_after(state, event),
        emitted,
        queue,
        jobs,
        delay,
        before,
        event,
        now,
        order,
        job,
        result,
        hook
      )
    case runtime: Observed{runtime, Some{UnexpectedInput{}}, hook}

def snapshot_valid(states: List<&2, Types.State>) -> Bool:
  match states:
    case _ <> Nil{}: True{}
    case _: False{}

def event_runtime_jobs(
  runtime: List<&2, Runtime>,
  before: List<&2, Runtime>,
  event: Canonical.CanonicalEvent
) -> List<&2, Runtime>:
  match runtime before:
    case Runtime{+state, queue, jobs, delay} <> Nil{} Runtime{previous, _, _, _} <> Nil{}:
      [
        Runtime{
          state,
          queue,
          event_jobs(event, Engine.canonical(previous), Engine.canonical(state), jobs),
          delay
        }
      ]
    case runtime _: runtime

def observed_finished_valid(
  -F: Data,
  valid: Bool,
  +runtime: List<&2, Runtime>,
  +before: List<&2, Runtime>,
  +event: Canonical.CanonicalEvent,
  now: Nat,
  order: Nat,
  job: Job,
  result: Canonical.Step,
  hook: CommandHook<F>
) -> Observed<F>:
  match valid:
    case True{}:
      observed_finished_ready(
        F,
        snapshot_after(runtime_states(before), runtime_states(runtime), event),
        event_runtime_jobs(runtime, before, event),
        before,
        event,
        now,
        order,
        job,
        result,
        hook
      )
    case False{}: Observed{runtime, Some{UnexpectedInput{}}, hook}

def observed_finished(-F: Data, runtime: List<&2, Runtime>, +before: List<&2, Runtime>,
    event: Canonical.CanonicalEvent, now: Nat, order: Nat, job: Job,
    result: Canonical.Step, hook: CommandHook<F>) -> Observed<F>:
  observed_finished_valid(
    F,
    snapshot_valid(runtime_states(before)),
    runtime,
    before,
    event,
    now,
    order,
    job,
    result,
    hook
  )

def observed_following(-F: Data, pair: List<&2, Runtime> & CommandHook<F>,
    ih: List<&2, Runtime> -> CommandHook<F> -> Commanded<F>) -> Commanded<F>:
  (next, following)=pair
  ih(runtime_sync(next), following)

# The event remains in its direct linear carrier; callbacks keep the incoming
# runtime carrier instead of exposing all fields in their continuation.
def observed_interpret(
  events: Array<Canonical.CanonicalEvent>,
  runtime: List<&2, Runtime>,
  environment: Environment,
  command: Canonical.Output,
  now: Nat,
  job: Job,
  candidate: Maybe<&2, Driver.Candidate>,
  handler: Types.State -> Canonical.CanonicalEvent -> Canonical.Output -> Driver.Context -> Driver.Handled
) -> Interpreted:
  match events runtime:
    case ALeaf{event} Runtime{state, queue, jobs, delay} <> Nil{}:
      command_interpret_with_handler(
        environment,
        command,
        state,
        event,
        queue,
        jobs,
        now,
        job,
        delay,
        candidate,
        handler
      )
    case _ runtime: Interpreted{runtime, False{}}

def observed_interpreted(-F: Data, result: Interpreted, facts: F, +command: Canonical.Output,
    apply: F -> Canonical.Output -> List<&2, Runtime> -> (List<&2, Runtime> & CommandHook<F>),
    ih: List<&2, Runtime> -> CommandHook<F> -> Commanded<F>) -> Commanded<F>:
  match result:
    case Interpreted{runtime, True{}}: observed_following(
      F,
      apply(facts, command, runtime_sync(runtime)),
      ih
    )
    case Interpreted{runtime, False{}}: Commanded{runtime, HookFault{facts}, False{}}

def observed_apply(
  -F: Data,
  valid: Bool,
  events: Array<Canonical.CanonicalEvent>,
  runtime: List<&2, Runtime>,
  environment: Environment,
  +command: Canonical.Output,
  now: Nat,
  job: Job,
  candidate: Maybe<&2, Driver.Candidate>,
  facts: F,
  handle: Types.State -> Canonical.CanonicalEvent -> Canonical.Output -> Driver.Context -> Driver.Handled,
  apply: F -> Canonical.Output -> List<&2, Runtime> -> (List<&2, Runtime> & CommandHook<F>),
  ih: List<&2, Runtime> -> CommandHook<F> -> Commanded<F>
) -> Commanded<F>:
  match valid events:
    case True{} ALeaf{event}:
      observed_interpreted(
        F,
        observed_interpret(
          ALeaf{event},
          runtime,
          environment,
          command,
          now,
          job,
          candidate,
          handle
        ),
        facts,
        command,
        apply,
        ih
      )
    case _ _: Commanded{runtime, HookFault{facts}, False{}}

def observed_commands(
  -F: Data,
  list: List<&2, Canonical.Output>,
  +runtime: List<&2, Runtime>,
  +event: Canonical.CanonicalEvent,
  +now: Nat,
  +job: Job,
  +candidate: Maybe<&2, Driver.Candidate>,
  +environment: Environment,
  hook: CommandHook<F>
) -> Commanded<F>:
  match list hook:
    case Nil{} HookEnd{facts}: Commanded{runtime, HookEnd{facts}, runtime_valid(runtime)}
    case head <> tail HookNext{facts, handle, apply}:
      continuation: List<&2, Runtime> -> CommandHook<F> -> Commanded<F> = next => following => observed_commands(
        F,
        tail,
        next,
        event,
        now,
        job,
        candidate,
        environment,
        following
      )
      observed_apply(
        F,
        runtime_valid(runtime),
        ALeaf{event},
        runtime,
        environment,
        head,
        now,
        job,
        candidate,
        facts,
        handle,
        apply,
        continuation
      )
    case _ hook: Commanded{runtime, hook, False{}}

def observed_commanded(-F: Data, commanded: Commanded<F>, before: List<&2, Runtime>,
    event: Canonical.CanonicalEvent, now: Nat, order: Nat, job: Job,
    result: Canonical.Step) -> Observed<F>:
  match commanded:
    case Commanded{runtime, hook, True{}}: observed_finished(
      F,
      runtime,
      before,
      event,
      now,
      order,
      job,
      result,
      hook
    )
    case Commanded{runtime, hook, _}: Observed{runtime, Some{UnexpectedInput{}}, hook}

def actual_commands(result: Canonical.Step) -> List<&2, Canonical.Output>:
  match result:
    case Canonical.Advanced{_, outputs}: outputs
    case Canonical.Rejected{_, _}: []

# The event transition runs once, including rejected/zero-command steps. Cache
# facts already queued by the existing publication path remain before its facts;
# command actions follow it, matching the public runner's enqueue order.
def observed_transition_ready(-F: Data, transitioned: List<&2, Runtime> & CommandHook<F>,
    +result: Canonical.Step, before: List<&2, Runtime>, +event: Canonical.CanonicalEvent,
    +job: Job, +now: Nat, order: Nat, candidate: Maybe<&2, Driver.Candidate>,
    environment: Environment) -> Observed<F>:
  match transitioned:
    case (runtime, hook):
      observed_commanded(
        F,
        observed_commands(
          F,
          actual_commands(result),
          runtime_sync(runtime),
          event,
          now,
          job,
          candidate,
          environment,
          hook
        ),
        before,
        event,
        now,
        order,
        job,
        result
      )

def observed_transition_hook(-F: Data, transition: TransitionHook<F>, +result: Canonical.Step,
    runtime: List<&2, Runtime>, +before: List<&2, Runtime>, +event: Canonical.CanonicalEvent,
    job: Job, +now: Nat, order: Nat, candidate: Maybe<&2, Driver.Candidate>,
    environment: Environment) -> Observed<F>:
  match transition:
    case TransitionHook{hook, apply}:
      observed_transition_ready(
        F,
        apply(before, runtime_sync(runtime), event, result, now, hook),
        result,
        before,
        event,
        job,
        now,
        order,
        candidate,
        environment
      )

def observed_result(
  -F: Data,
  +result: Canonical.Step,
  runtime: List<&2, Runtime>,
  before: List<&2, Runtime>,
  event: Canonical.CanonicalEvent,
  job: Job,
  now: Nat,
  order: Nat,
  candidate: Maybe<&2, Driver.Candidate>,
  environment: Environment,
  factory: List<&2, Canonical.Output> -> TransitionHook<F>
) -> Observed<F>:
  observed_transition_hook(
    F,
    factory(actual_commands(result)),
    result,
    runtime,
    before,
    event,
    job,
    now,
    order,
    candidate,
    environment
  )

def cache_facts(list: List<&2, CacheRuntime.Fact>, queue: Queue, +now: Nat, +job: Job) -> Queue:
  match list:
    case Nil{}: queue
    case fact <> tail: cache_facts(tail, append(queue, now, Cache{fact, job}), now, job)


def runtime_cache_begin(
  runtime: List<&2, Runtime>,
  state: Types.State,
  event: Canonical.CanonicalEvent,
  outputs: List<&2, Canonical.Output>
) -> List<&2, Engine.CachePublished>:
  match runtime:
    case Runtime{before, _, _, _} <> Nil{}: [Engine.cache_begin(before, state, event, outputs)]
    case _: []

def runtime_cache_removed(
  runtime: List<&2, Runtime>,
  outputs: List<&2, Canonical.Output>
) -> List<&2, Canonical.CanonicalEvent>:
  match runtime:
    case Runtime{before, _, _, _} <> Nil{}: Engine.cache_removed(before, outputs)
    case _: []

def published_runtime(published: List<&2, Engine.CachePublished>, runtime: List<&2, Runtime>,
    removed: List<&2, Canonical.CanonicalEvent>, +now: Nat, +job: Job) -> List<&2, Runtime>:
  match published runtime:
    case Engine.CachePublished{state, facts, releases} <> Nil{} Runtime{_, queue, jobs, delay} <> Nil{}:
      [
        Runtime{
          state,
          actions(
            Engine.sharing_actions(List.append(&2, Canonical.CanonicalEvent, removed, releases)),
            cache_facts(facts, queue, now, job),
            now,
            job
          ),
          jobs,
          delay
        }
      ]
    case _ _: []

def observed_publication_ready(-F: Data, +runtime: List<&2, Runtime>, before: List<&2, Runtime>,
    +result: Canonical.Step, event: Canonical.CanonicalEvent, +job: Job, +now: Nat, order: Nat,
    candidate: Maybe<&2, Driver.Candidate>, environment: Environment,
    factory: List<&2, Canonical.Output> -> TransitionHook<F>) -> Observed<F>:
  match runtime:
    case _ <> Nil{}: observed_result(
      F,
      result,
      runtime,
      before,
      event,
      job,
      now,
      order,
      candidate,
      environment,
      factory
    )
    case _: Observed{before, Some{UnexpectedInput{}}, transition_commands(F, factory([]))}

def observed_published(
  -F: Data,
  published: List<&2, Engine.CachePublished>,
  +runtime: List<&2, Runtime>,
  event: Canonical.CanonicalEvent,
  +job: Job,
  +now: Nat,
  order: Nat,
  candidate: Maybe<&2, Driver.Candidate>,
  environment: Environment,
  result: Canonical.Step,
  removed: List<&2, Canonical.CanonicalEvent>,
  factory: List<&2, Canonical.Output> -> TransitionHook<F>
) -> Observed<F>:
  observed_publication_ready(F, published_runtime(published, runtime, removed, now, job), runtime,
    result, event, job, now, order, candidate, environment, factory)

def observed_transition(
  -F: Data,
  transition: List<&2, Engine.Transition>,
  +runtime: List<&2, Runtime>,
  +event: Canonical.CanonicalEvent,
  job: Job,
  now: Nat,
  order: Nat,
  candidate: Maybe<&2, Driver.Candidate>,
  environment: Environment,
  factory: List<&2, Canonical.Output> -> TransitionHook<F>
) -> Observed<F>:
  match transition:
    case Engine.Transition{state, +result} <> Nil{}:
      observed_published(
        F,
        runtime_cache_begin(runtime, state, event, actual_commands(result)),
        runtime,
        event,
        job,
        now,
        order,
        candidate,
        environment,
        result,
        runtime_cache_removed(runtime, actual_commands(result)),
        factory
      )
    case _: Observed{runtime, Some{UnexpectedInput{}}, transition_commands(F, factory([]))}

def cache_observed(-F: Data, observed: Observed<F>, fact: CacheRuntime.Fact) -> Observed<F>:
  match observed:
    case Observed{
      runtime,
      Some{
        CanonicalFrame{
          before,
          after,
          time,
          order,
          event,
          result,
          runtime_before,
          runtime_after,
          provided,
          scopes,
          receipt,
          physical
        }
      },
      hook
    }:
      Observed{
        runtime,
        Some{
          CacheFrame{
            before,
            after,
            time,
            order,
            fact,
            event,
            result,
            runtime_before,
            runtime_after,
            provided,
            scopes,
            receipt,
            physical
          }
        },
        hook
      }
    case observed: observed

def runtime_cache_apply(
  runtime: List<&2, Runtime>,
  fact: CacheRuntime.Fact
) -> List<&2, Engine.CacheApplied>:
  match runtime:
    case Runtime{state, _, _, _} <> Nil{}: [Engine.cache_apply(state, fact)]
    case _: []

def cache_applied_commands(applied: List<&2, Engine.CacheApplied>) -> List<&2, Canonical.Output>:
  match applied:
    case Engine.CacheApplied{_, _, result, _, _, True{}} <> Nil{}: actual_commands(result)
    case _: []

def cache_applied_valid(applied: List<&2, Engine.CacheApplied>) -> Bool:
  match applied:
    case Engine.CacheApplied{_, _, _, _, _, True{}} <> Nil{}: True{}
    case _: False{}

def runtime_queues(runtime: List<&2, Runtime>) -> List<&2, Queue>:
  match runtime:
    case Runtime{_, queue, _, _} <> Nil{}: [queue]
    case _: []

def cache_applied_actions(
  applied: List<&2, Engine.CacheApplied>,
  removed: List<&2, Canonical.CanonicalEvent>
) -> List<&2, Driver.Action>:
  match applied:
    case Engine.CacheApplied{_, _, _, _, releases, True{}} <> Nil{}:
      Engine.sharing_actions(List.append(&2, Canonical.CanonicalEvent, releases, removed))
    case _: []

def cache_applied_queue(applied: List<&2, Engine.CacheApplied>, queue: List<&2, Queue>,
    emitted: List<&2, Driver.Action>, +now: Nat, +job: Job) -> List<&2, Queue>:
  match applied queue:
    case Engine.CacheApplied{_, _, _, facts, _, True{}} <> Nil{} queue <> Nil{}:
      [actions(emitted, cache_facts(facts, queue, now, job), now, job)]
    case _ _: []

def observed_cache_ready(-F: Data, queue: List<&2, Queue>, applied: List<&2, Engine.CacheApplied>,
    runtime: List<&2, Runtime>, before: List<&2, Runtime>, fact: CacheRuntime.Fact,
    job: Job, now: Nat, order: Nat, environment: Environment,
    factory: List<&2, Canonical.Output> -> TransitionHook<F>) -> Observed<F>:
  match queue applied runtime:
    case queue <> Nil{} Engine.CacheApplied{state, event, result, _, _, True{}} <> Nil{}
        Runtime{_, _, jobs, delay} <> Nil{}:
      cache_observed(
        F,
        observed_result(
          F,
          result,
          [Runtime{state, queue, jobs, delay}],
          before,
          event,
          job,
          now,
          order,
          None{},
          environment,
          factory
        ),
        fact
      )
    case _ _ runtime: Observed{
      runtime,
      Some{UnexpectedInput{}},
      transition_commands(F, factory([]))
    }

def observed_cache_valid(
  -F: Data,
  valid: Bool,
  +applied: List<&2, Engine.CacheApplied>,
  +runtime: List<&2, Runtime>,
  fact: CacheRuntime.Fact,
  +job: Job,
  +now: Nat,
  order: Nat,
  environment: Environment,
  factory: List<&2, Canonical.Output> -> TransitionHook<F>
) -> Observed<F>:
  match valid:
    case True{}:
      observed_cache_ready(
        F,
        cache_applied_queue(
          applied,
          runtime_queues(runtime),
          cache_applied_actions(
            applied,
            runtime_cache_removed(runtime, cache_applied_commands(applied))
          ),
          now,
          job
        ),
        applied,
        runtime,
        runtime,
        fact,
        job,
        now,
        order,
        environment,
        factory
      )
    case False{}: Observed{runtime, Some{UnexpectedInput{}}, transition_commands(F, factory([]))}

def observed_cache(-F: Data, +applied: List<&2, Engine.CacheApplied>, runtime: List<&2, Runtime>,
    fact: CacheRuntime.Fact, job: Job, now: Nat, order: Nat, environment: Environment,
    factory: List<&2, Canonical.Output> -> TransitionHook<F>) -> Observed<F>:
  observed_cache_valid(
    F,
    cache_applied_valid(applied),
    applied,
    runtime,
    fact,
    job,
    now,
    order,
    environment,
    factory
  )

def observed_cache_input(-F: Data, +runtime: List<&2, Runtime>, +fact: CacheRuntime.Fact,
    job: Job, now: Nat, order: Nat, environment: Environment,
    factory: List<&2, Canonical.Output> -> TransitionHook<F>) -> Observed<F>:
  observed_cache(
    F,
    runtime_cache_apply(runtime, fact),
    runtime,
    fact,
    job,
    now,
    order,
    environment,
    factory
  )

def runtime_step(
  runtime: List<&2, Runtime>,
  event: Canonical.CanonicalEvent
) -> List<&2, Engine.Transition>:
  match runtime:
    case Runtime{state, _, _, _} <> Nil{}: [Engine.step(state, event)]
    case _: []

# Keep the complete pending event boxed until the owner stage consumes its
# fields. The affine transition factory remains separate.
type PendingEvent is Data:
  PendingEvent{runtime: List<&2, Runtime>, event: List<&2, Canonical.CanonicalEvent>,
    job: List<&2, Job>, now: Nat, order: Nat, candidate: Maybe<&2, Driver.Candidate>,
    environment: List<&2, Environment>}

def pending_event(
  runtime: List<&2, Runtime>,
  event: Canonical.CanonicalEvent,
  job: Job,
  now: Nat,
  order: Nat,
  candidate: Maybe<&2, Driver.Candidate>,
  environment: Environment
) -> PendingEvent:
  PendingEvent{runtime, [event], [job], now, order, candidate, [environment]}

def pending_runtime(pending: PendingEvent) -> List<&2, Runtime>:
  match pending:
    case PendingEvent{runtime, _, _, _, _, _, _}: runtime

def runtime_completion(
  runtime: List<&2, Runtime>,
  event: Canonical.CanonicalEvent
) -> List<&2, SharingRuntime.Completion>:
  match runtime:
    case Runtime{state, _, _, _} <> Nil{}: [Engine.sharing_completion(state, event)]
    case _: []

def runtime_fence(
  runtime: List<&2, Runtime>,
  event: Canonical.CanonicalEvent,
  environment: Environment,
  job: Job,
  candidate: Maybe<&2, Driver.Candidate>
) -> List<&2, Canonical.CanonicalEvent>:
  match runtime:
    case Runtime{+state, _, _, delay} <> Nil{}:
      [Engine.fence(state, event, True{}, context_with(environment, state, job, delay, candidate))]
    case _: []

def pending_fence(pending: PendingEvent) -> List<&2, Canonical.CanonicalEvent>:
  match pending:
    case PendingEvent{runtime, event <> Nil{}, job <> Nil{}, _, _, candidate, environment <> Nil{}}:
      runtime_fence(runtime, event, environment, job, candidate)
    case _: []

def pending_transition(
  -F: Data,
  transition: List<&2, Engine.Transition>,
  events: List<&2, Canonical.CanonicalEvent>,
  pending: PendingEvent,
  factory: List<&2, Canonical.Output> -> TransitionHook<F>
) -> Observed<F>:
  match events pending:
    case event <> Nil{} PendingEvent{
      runtime,
      _,
      job <> Nil{},
      now,
      order,
      candidate,
      environment <> Nil{}
    }:
      observed_transition(
        F,
        transition,
        runtime,
        event,
        job,
        now,
        order,
        candidate,
        environment,
        factory
      )
    case _ pending: Observed{
      pending_runtime(pending),
      Some{UnexpectedInput{}},
      transition_commands(F, factory([]))
    }

def pending_step(
  runtime: List<&2, Runtime>,
  events: List<&2, Canonical.CanonicalEvent>
) -> List<&2, Engine.Transition>:
  match events:
    case event <> Nil{}: runtime_step(runtime, event)
    case _: []

def observed_completion(
  -F: Data,
  completion: List<&2, SharingRuntime.Completion>,
  +pending: PendingEvent,
  factory: List<&2, Canonical.Output> -> TransitionHook<F>
) -> Observed<F>:
  match completion:
    case SharingRuntime.Completion{event, True{}} <> Nil{}:
      +events: List<&2, Canonical.CanonicalEvent> = [event]
      pending_transition(
        F,
        pending_step(pending_runtime(pending), events),
        events,
        pending,
        factory
      )
    case _: Observed{
      pending_runtime(pending),
      Some{UnexpectedInput{}},
      transition_commands(F, factory([]))
    }

def observed_fenced(-F: Data, events: List<&2, Canonical.CanonicalEvent>, +pending: PendingEvent,
    factory: List<&2, Canonical.Output> -> TransitionHook<F>) -> Observed<F>:
  match events:
    case event <> Nil{}:
      observed_completion(F, runtime_completion(pending_runtime(pending), event), pending, factory)
    case _: Observed{
      pending_runtime(pending),
      Some{UnexpectedInput{}},
      transition_commands(F, factory([]))
    }

def observed_pending(-F: Data, +pending: PendingEvent,
    factory: List<&2, Canonical.Output> -> TransitionHook<F>) -> Observed<F>:
  observed_fenced(F, pending_fence(pending), pending, factory)

def observed_event(-F: Data, +pending: PendingEvent,
    factory: List<&2, Canonical.Output> -> TransitionHook<F>) -> Observed<F>:
  observed_pending(F, pending, factory)

def observed_edit(-F: Data, attempt: Engine.EditAttempt, queue: Queue, jobs: List<&2, Stored>,
    +job: Job, +now: Nat, delay: Nat, hook: CommandHook<F>) -> Observed<F>:
  match attempt:
    case Engine.EditAttempt{state, Driver.EditPlan{retry, emitted}}:
      Observed{
        runtime_sync(
          [
            Runtime{
              state,
              retry_edit(retry, actions(emitted, queue, now, job), now, job),
              jobs,
              delay
            }
          ]
        ),
        None{},
        hook
      }

def observed_graph(
  -F: Data,
  +result: Types.GraphTransition,
  +before: List<&2, Runtime>,
  queue: Queue,
  jobs: List<&2, Stored>,
  now: Nat,
  order: Nat,
  key: Types.GraphKey,
  position: Nat,
  event: Graph.GraphEvent,
  delay: Nat,
  hook: CommandHook<F>
) -> Observed<F>:
  match result:
    case Types.GraphTransition{+state, _, _}:
      +after: List<&2, Runtime> = runtime_sync([Runtime{state, queue, jobs, delay}])
      Observed{
        after,
        Some{
          GraphFrame{
            runtime_states(before),
            runtime_states(after),
            now,
            order,
            key,
            position,
            event,
            [result],
            before,
            after,
            None{},
            [],
            None{},
            []
          }
        },
        hook
      }
    case Types.GraphRejected{+state}:
      +after: List<&2, Runtime> = runtime_sync([Runtime{state, queue, jobs, delay}])
      Observed{
        after,
        Some{
          GraphFrame{
            runtime_states(before),
            runtime_states(after),
            now,
            order,
            key,
            position,
            event,
            [result],
            before,
            after,
            None{},
            [],
            None{},
            []
          }
        },
        hook
      }

def observed_workload(-F: Data, result: Engine.WorkloadTransition, queue: Queue,
    jobs: List<&2, Stored>, delay: Nat, hook: CommandHook<F>) -> Observed<F>:
  match result:
    case Engine.WorkloadTransition{+state, events, True{}}:
      Observed{
        runtime_sync([Runtime{state, emissions(events, queue, state), jobs, delay}]),
        None{},
        hook
      }
    case Engine.WorkloadTransition{state, _, False{}}:
      Observed{[Runtime{state, queue, jobs, delay}], Some{UnexpectedInput{}}, hook}

def observed_arrival_valid(
  -F: Data,
  valid: Bool,
  event: Workload.Emission,
  +lifetime: Nat,
  +state: Types.State,
  queue: Queue,
  jobs: List<&2, Stored>,
  delay: Nat,
  hook: CommandHook<F>
) -> Observed<F>:
  match valid event:
    case False{} _: Observed{[Runtime{state, queue, jobs, delay}], None{}, hook}
    case True{} Workload.Emission{_, owner, _, 0, _, _, _, _, _, _}:
      observed_workload(
        F,
        Engine.workload_action(state, owner, Workload.Next{}),
        queue,
        jobs,
        delay,
        hook
      )
    case True{} Workload.Emission{at, +owner, _, 1, _, _, bytes, units, _, _}:
      observed_edit(
        F,
        Engine.activity_edit(state, owner, lifetime),
        queue,
        jobs,
        Job{owner, Engine.activity_lifetime(state, owner), bytes, units, None{}},
        at,
        delay,
        hook
      )
    case True{} _: Observed{[Runtime{state, queue, jobs, delay}], None{}, hook}

def observed_arrival(-F: Data, event: Workload.Emission, +lifetime: Nat, +state: Types.State,
    queue: Queue, jobs: List<&2, Stored>, delay: Nat, hook: CommandHook<F>) -> Observed<F>:
  match event:
    case Workload.Emission{at, +p, +g, k, task, revision, bytes, units, repair, +recurring}:
      observed_arrival_valid(
        F,
        Engine.activity_valid(state, p, lifetime) && Engine.workload_valid(state, p, g, recurring),
        Workload.Emission{at, p, g, k, task, revision, bytes, units, repair, recurring},
        lifetime,
        state,
        queue,
        jobs,
        delay,
        hook
      )

def observed_edit_valid(-F: Data, valid: Bool, +state: Types.State, queue: Queue,
    jobs: List<&2, Stored>, +job: Job, now: Nat, delay: Nat, hook: CommandHook<F>) -> Observed<F>:
  match valid:
    case True{}: observed_edit(
      F,
      Engine.edit_attempt(state, job_partition(job), job_lifetime(job)),
      queue,
      jobs,
      job,
      now,
      delay,
      hook
    )
    case False{}: Observed{[Runtime{state, queue, jobs, delay}], None{}, hook}

def observed_graph_valid(
  -F: Data,
  valid: Bool,
  +state: Types.State,
  +queue: Queue,
  +jobs: List<&2, Stored>,
  +p: Nat,
  +l: Nat,
  +r: Nat,
  +o: Nat,
  +position: Nat,
  +event: Graph.GraphEvent,
  now: Nat,
  order: Nat,
  +delay: Nat,
  limits: Graph.Limits,
  hook: CommandHook<F>
) -> Observed<F>:
  match valid:
    case True{}:
      observed_graph(
        F,
        Engine.graph_step(state, Types.GraphKey{p, l, r, o, 0n}, position, limits, event),
        [Runtime{state, queue, jobs, delay}],
        queue,
        jobs,
        now,
        order,
        Types.GraphKey{p, l, r, o, 0n},
        position,
        event,
        delay,
        hook
      )
    case False{}: Observed{[Runtime{state, queue, jobs, delay}], None{}, hook}

# Compute refusal predicates on a projection before exposing retained runtime fields.
def runtime_activity(runtime: List<&2, Runtime>, p: Nat, l: Nat) -> Bool:
  match runtime:
    case Runtime{state, _, _, _} <> Nil{}: Engine.activity_valid(state, p, l)
    case _: False{}

def runtime_preparation(runtime: List<&2, Runtime>, p: Nat, l: Nat, r: Nat, o: Nat) -> Bool:
  match runtime:
    case Runtime{state, _, _, _} <> Nil{}: Engine.preparation_active(state, p, l, r, o)
    case _: False{}

def runtime_workload(runtime: List<&2, Runtime>, p: Nat, g: Nat, recurring: Bool) -> Bool:
  match runtime:
    case Runtime{state, _, _, _} <> Nil{}: Engine.workload_valid(state, p, g, recurring)
    case _: False{}

def input_valid(value: Input, +runtime: List<&2, Runtime>) -> Bool:
  match value:
    case SourceEdit{p, activity, _, _, _}: runtime_activity(runtime, p, activity)
    case Edit{+job}: runtime_activity(runtime, job_partition(job), job_lifetime(job))
    case Fact{p, l, r, o, _, _}: runtime_preparation(runtime, p, l, r, o)
    case Arrival{Workload.Emission{_, +p, g, _, _, _, _, _, _, recurring}, lifetime}:
      runtime_activity(runtime, p, lifetime) && runtime_workload(runtime, p, g, recurring)
    case _: False{}

def observed_input_ready(-F: Data, valid: Bool, value: Input, runtime: List<&2, Runtime>,
    +now: Nat, order: Nat, limits: Graph.Limits, hook: CommandHook<F>) -> Observed<F>:
  match value runtime:
    case SourceEdit{+p, +activity, bytes, units, outcome} Runtime{+state, queue, jobs, delay} <> Nil{}:
      observed_edit(F, Engine.activity_edit(state, p, activity), queue, jobs,
        Job{p, Engine.activity_lifetime(state, p), bytes, units, outcome}, now, delay, hook)
    case Edit{job} Runtime{state, queue, jobs, delay} <> Nil{}:
      observed_edit_valid(F, valid, state, queue, jobs, job, now, delay, hook)
    case Fact{p, l, r, o, position, event} Runtime{state, queue, jobs, delay} <> Nil{}:
      observed_graph_valid(
        F,
        valid,
        state,
        queue,
        jobs,
        p,
        l,
        r,
        o,
        position,
        event,
        now,
        order,
        delay,
        limits,
        hook
      )
    case Arrival{event, lifetime} Runtime{state, queue, jobs, delay} <> Nil{}:
      observed_arrival_valid(F, valid, event, lifetime, state, queue, jobs, delay, hook)
    case _ runtime: Observed{runtime, Some{UnexpectedInput{}}, hook}

def stop_input_job(input: StopScenario.Input) -> Job:
  match input:
    case StopScenario.Input{p, l, _, _, _, _}: NoJob{p, l}

def stop_fact_queue(facts: List<&2, StopScenario.Fact>, queue: Queue, +job: Job) -> Queue:
  match facts:
    case Nil{}: queue
    case StopScenario.Fact{at, event} <> tail:
      stop_fact_queue(
        tail,
        append(
          queue,
          at,
          Event{Driver.immediate(event, False{}), job, None{}, Environmental{None{}}}
        ),
        job
      )

def stop_registration_queue(
  created: Bool,
  found: Maybe<&2, StopScenario.Finish>,
  queue: Queue,
  job: Job
) -> Queue:
  match created found:
    case True{} Some{finish}: stop_fact_queue(
      Engine.stop_initial(StopScenario.finish_capture(finish)),
      queue,
      job
    )
    case _ _: queue

def observed_finish_registered(
  -F: Data,
  registered: Engine.StopRegistered,
  +before: List<&2, Runtime>,
  queue: Queue,
  jobs: List<&2, Stored>,
  delay: Nat,
  +input: StopScenario.Input,
  now: Nat,
  order: Nat,
  hook: CommandHook<F>
) -> Observed<F>:
  match registered:
    case Engine.StopRegistered{+state, +finish, +created}:
      +after: List<&2, Runtime> = runtime_sync(
        [
          Runtime{
            state,
            stop_registration_queue(created, finish, queue, stop_input_job(input)),
            jobs,
            delay
          }
        ]
      )
      Observed{
        after,
        Some{
          FinishFrame{
            runtime_states(before),
            runtime_states(after),
            now,
            order,
            input,
            finish,
            created,
            before,
            after,
            Some{job_partition(stop_input_job(input))},
            [],
            None{},
            []
          }
        },
        hook
      }

def observed_finish(
  -F: Data,
  +runtime: List<&2, Runtime>,
  +input: StopScenario.Input,
  now: Nat,
  order: Nat,
  hook: CommandHook<F>
) -> Observed<F>:
  match runtime:
    case Runtime{+state, +queue, +jobs, +delay} <> Nil{}:
      observed_finish_registered(
        F,
        Engine.stop_register(state, input),
        [Runtime{state, queue, jobs, delay}],
        queue,
        jobs,
        delay,
        input,
        now,
        order,
        hook
      )
    case runtime: Observed{runtime, Some{UnexpectedInput{}}, hook}

def observed_finish_absent(-F: Data, advance: Bool, state: Types.State, queue: Queue,
    jobs: List<&2, Stored>, delay: Nat, partition: Nat, hook: CommandHook<F>) -> Observed<F>:
  match advance:
    case True{}: observed_workload(
      F,
      Engine.workload_action(state, partition, Workload.Next{}),
      queue,
      jobs,
      delay,
      hook
    )
    case False{}: Observed{[Runtime{state, queue, jobs, delay}], None{}, hook}

def observed_finish_started(
  -F: Data,
  registered: Engine.StopRegistered,
  +before: List<&2, Runtime>,
  queue: Queue,
  jobs: List<&2, Stored>,
  delay: Nat,
  now: Nat,
  order: Nat,
  +partition: Nat,
  recurring: Bool,
  hook: CommandHook<F>
) -> Observed<F>:
  match registered:
    case Engine.StopRegistered{state, Some{_}, False{}}:
      Observed{[Runtime{state, queue, jobs, delay}], None{}, hook}
    case Engine.StopRegistered{+state, Some{+finish}, created}:
      observed_finish_registered(
        F,
        Engine.StopRegistered{state, Some{finish}, created},
        before,
        queue,
        jobs,
        delay,
        StopScenario.input_capture(finish),
        now,
        order,
        hook
      )
    case Engine.StopRegistered{+state, None{}, _}:
      observed_finish_absent(
        F,
        recurring && Engine.workload_configured(state, partition),
        state,
        queue,
        jobs,
        delay,
        partition,
        hook
      )

def observed_finish_intent(-F: Data, runtime: List<&2, Runtime>, +p: Nat, started: Nat, cutoff: Nat,
    +recurring: Bool, now: Nat, order: Nat, hook: CommandHook<F>) -> Observed<F>:
  match runtime:
    case Runtime{+state, +queue, +jobs, +delay} <> Nil{}:
      observed_finish_started(
        F,
        Engine.stop_start(state, p, started, cutoff, recurring),
        [Runtime{state, queue, jobs, delay}],
        queue,
        jobs,
        delay,
        now,
        order,
        p,
        recurring,
        hook
      )
    case runtime: Observed{runtime, Some{UnexpectedInput{}}, hook}

def observed_input_state(-F: Data, +value: Input, +runtime: List<&2, Runtime>,
    now: Nat, order: Nat, environment: Environment,
    factory: List<&2, Canonical.Output> -> TransitionHook<F>) -> Observed<F>:
  observed_input_ready(
    F,
    input_valid(value, runtime),
    value,
    runtime,
    now,
    order,
    environment_graph(environment),
    transition_commands(F, factory([]))
  )

def stop_fit_profile(profile: Maybe<&2, StopProfile>, attempt: Nat) -> Maybe<&2, StopProfile>:
  match profile:
    case None{}: Some{FitProfile{OutputScenario.Certain{}, None{}, attempt}}
    case Some{StopProfile{outcome, bytes}}: Some{FitProfile{outcome, bytes, attempt}}
    case Some{FitProfile{outcome, bytes, _}}: Some{FitProfile{outcome, bytes, attempt}}

def stop_fit_environment(environment: Environment, attempt: Nat) -> Environment:
  match environment:
    case Environment{seed, tree, graph, prep, delay, lease, profile, outcomes}:
      Environment{
        seed,
        tree,
        graph,
        prep,
        delay,
        lease,
        stop_fit_profile(profile, attempt),
        outcomes
      }

def observed_input(-F: Data, value: Input, runtime: List<&2, Runtime>,
    now: Nat, order: Nat, environment: Environment,
    factory: List<&2, Canonical.Output> -> TransitionHook<F>) -> Observed<F>:
  match value:
    case Event{Driver.Action{event, _, candidate, _, _}, job, _, _}:
      observed_event(
        F,
        pending_event(runtime, event, job, now, order, candidate, environment),
        factory
      )
    case FitEvent{Driver.Action{event, _, candidate, _, _}, job, attempt, _, _}:
      observed_event(
        F,
        pending_event(
          runtime,
          event,
          job,
          now,
          order,
          candidate,
          stop_fit_environment(environment, attempt)
        ),
        factory
      )
    case Cache{fact, job}: observed_cache_input(
      F,
      runtime,
      fact,
      job,
      now,
      order,
      environment,
      factory
    )
    case Finish{input}: observed_finish(
      F,
      runtime,
      input,
      now,
      order,
      transition_commands(F, factory([]))
    )
    case FinishIntent{p, started, cutoff, recurring}: observed_finish_intent(
      F,
      runtime,
      p,
      started,
      cutoff,
      recurring,
      now,
      order,
      transition_commands(F, factory([]))
    )
    case Missing{}: Observed{runtime, Some{UnexpectedInput{}}, transition_commands(F, factory([]))}
    case value: observed_input_state(F, value, runtime, now, order, environment, factory)

def taken_items(taken: List<&2, Engine.Taken>, runtime: List<&2, Runtime>) -> List<&2, Item>:
  match taken:
    case Engine.Taken{_, Some{Scheduler.Entry{_, order}}} <> Nil{}:
      remove(runtime_items(runtime), order)
    case _: runtime_items(runtime)

def taken_runtime_ready(
  items: List<&2, Item>,
  taken: List<&2, Engine.Taken>,
  runtime: List<&2, Runtime>
) -> List<&2, Runtime>:
  match taken runtime:
    case Engine.Taken{state, _} <> Nil{} Runtime{_, Queue{_, +sequence, _}, jobs, delay} <> Nil{}:
      [Runtime{state, Queue{items, sequence, sequence}, jobs, delay}]
    case _ runtime: runtime

def taken_runtime(+taken: List<&2, Engine.Taken>, +runtime: List<&2, Runtime>) -> List<&2, Runtime>:
  taken_runtime_ready(taken_items(taken, runtime), taken, runtime)

# Carry the exact selected fact across physical consumption. The callback owner
# removes delivered originals, so a later lookup is not evidence of issuance.
def observed_receipt_frame(
  frame: ObservedFrame,
  receipt: Maybe<&2, Callbacks.Fact>,
  physical: List<&2, PhysicalDelivery>
) -> ObservedFrame:
  match frame:
    case CanonicalFrame{
      before,
      after,
      time,
      order,
      event,
      result,
      runtime_before,
      runtime_after,
      provided,
      scopes,
      _,
      _
    }:
      CanonicalFrame{
        before,
        after,
        time,
        order,
        event,
        result,
        runtime_before,
        runtime_after,
        provided,
        scopes,
        receipt,
        physical
      }
    case GraphFrame{
      before,
      after,
      time,
      order,
      key,
      position,
      event,
      result,
      runtime_before,
      runtime_after,
      provided,
      scopes,
      _,
      _
    }:
      GraphFrame{
        before,
        after,
        time,
        order,
        key,
        position,
        event,
        result,
        runtime_before,
        runtime_after,
        provided,
        scopes,
        receipt,
        physical
      }
    case CacheFrame{
      before,
      after,
      time,
      order,
      fact,
      event,
      result,
      runtime_before,
      runtime_after,
      provided,
      scopes,
      _,
      _
    }:
      CacheFrame{
        before,
        after,
        time,
        order,
        fact,
        event,
        result,
        runtime_before,
        runtime_after,
        provided,
        scopes,
        receipt,
        physical
      }
    case FinishFrame{
      before,
      after,
      time,
      order,
      input,
      finish,
      created,
      runtime_before,
      runtime_after,
      provided,
      scopes,
      _,
      _
    }:
      FinishFrame{
        before,
        after,
        time,
        order,
        input,
        finish,
        created,
        runtime_before,
        runtime_after,
        provided,
        scopes,
        receipt,
        physical
      }
    case UnexpectedInput{}: UnexpectedInput{}

def observed_receipted(
  -F: Data,
  observed: Observed<F>,
  receipt: Maybe<&2, Callbacks.Fact>,
  physical: List<&2, PhysicalDelivery>
) -> Observed<F>:
  match observed:
    case Observed{runtime, Some{frame}, hook}: Observed{
      runtime,
      Some{observed_receipt_frame(frame, receipt, physical)},
      hook
    }
    case observed: observed

def delivered_input(action: Maybe<&2, Driver.Action>, input: Input) -> Input:
  match action input:
    case Some{action} Event{_, job, source, issuance}: Event{action, job, source, issuance}
    case Some{action} FitEvent{_, job, attempt, source, issuance}: FitEvent{
      action,
      job,
      attempt,
      source,
      issuance
    }
    case _ input: input

def delivered_state(input: Input, state: Types.State, order: Nat) -> Types.State:
  match input:
    case Event{_, _, _, issuance}: Engine.callback_delivered(state, order)
    case FitEvent{_, _, _, _, issuance}: Engine.callback_delivered(state, order)
    case _: state

def delivered_runtime(input: Input, runtime: List<&2, Runtime>, order: Nat) -> List<&2, Runtime>:
  match runtime:
    case Runtime{state, queue, jobs, delay} <> Nil{}:
      [Runtime{delivered_state(input, state, order), queue, jobs, delay}]
    case runtime: runtime

def physical_delivery(receipt: Maybe<&2, Callbacks.Fact>, before: List<&2, Runtime>,
    after: List<&2, Runtime>, action: Maybe<&2, Driver.Action>) -> List<&2, PhysicalDelivery>:
  match receipt:
    case Some{_}: [PhysicalDelivery{before, after, action}]
    case None{}: []

def observed_delivered(
  -F: Data,
  input: Input,
  +before: List<&2, Runtime>,
  +after: List<&2, Runtime>,
  +receipt: Maybe<&2, Callbacks.Fact>,
  +action: Maybe<&2, Driver.Action>,
  now: Nat,
  order: Nat,
  environment: Environment,
  factory: List<&2, Canonical.Output> -> TransitionHook<F>
) -> Observed<F>:
  observed_receipted(
    F,
    observed_input(F, delivered_input(action, input), after, now, order, environment, factory),
    receipt,
    physical_delivery(receipt, before, after, action)
  )

def receipt_delivery(receipt: Maybe<&2, Callbacks.Fact>, now: Nat) -> Maybe<&2, Driver.Action>:
  match receipt:
    case Some{fact}: Engine.output_deliver(fact, now)
    case None{}: None{}

def observed_delivery(
  -F: Data,
  +input: Input,
  +runtime: List<&2, Runtime>,
  +receipt: Maybe<&2, Callbacks.Fact>,
  +now: Nat,
  +order: Nat,
  environment: Environment,
  factory: List<&2, Canonical.Output> -> TransitionHook<F>
) -> Observed<F>:
  observed_delivered(F, input, runtime, delivered_runtime(input, runtime, order), receipt,
    receipt_delivery(receipt, now), now, order, environment, factory)

def lookup_input(items: List<&2, Item>, +order: Nat) -> List<&2, Input>:
  [lookup(items, order)]

def observed_lookup(-F: Data, input: List<&2, Input>, +runtime: List<&2, Runtime>,
    +receipt: Maybe<&2, Callbacks.Fact>, +now: Nat, +order: Nat, environment: Environment,
    factory: List<&2, Canonical.Output> -> TransitionHook<F>) -> Observed<F>:
  match input:
    case input <> Nil{}: observed_delivery(
      F,
      input,
      runtime,
      receipt,
      now,
      order,
      environment,
      factory
    )
    case _: Observed{runtime, Some{UnexpectedInput{}}, transition_commands(F, factory([]))}

def observed_taken(
  -F: Data,
  +taken: List<&2, Engine.Taken>,
  +runtime: List<&2, Runtime>,
  receipt: Maybe<&2, Callbacks.Fact>,
  environment: Environment,
  factory: List<&2, Canonical.Output> -> TransitionHook<F>
) -> Observed<F>:
  match taken:
    case Engine.Taken{_, Some{Scheduler.Entry{now, +order}}} <> Nil{}:
      observed_lookup(
        F,
        lookup_input(runtime_items(runtime), order),
        taken_runtime(taken, runtime),
        receipt,
        now,
        order,
        environment,
        factory
      )
    case Engine.Taken{_, None{}} <> Nil{}:
      Observed{taken_runtime(taken, runtime), None{}, transition_commands(F, factory([]))}
    case _: Observed{runtime, Some{UnexpectedInput{}}, transition_commands(F, factory([]))}

# Projection runs on one copy; the original runtime remains unchanged.
def observed_take(runtime: List<&2, Runtime>) -> List<&2, Engine.Taken>:
  match runtime:
    case Runtime{state, Queue{items, _, synced}, _, _} <> Nil{}:
      [Engine.take(sync(items, state, synced))]
    case _: []

type ObserveSelection is Data:
  ObserveSelection{
    taken: List<&2, Engine.Taken>,
    runtime: List<&2, Runtime>,
    receipt: Maybe<&2, Callbacks.Fact>,
    environment: Environment
  }

def observe_selection(
  +runtime: List<&2, Runtime>,
  receipt: Maybe<&2, Callbacks.Fact>,
  environment: Environment
) -> ObserveSelection:
  ObserveSelection{observed_take(runtime), runtime, receipt, environment}

def observe_selection_ready(-F: Data, +selection: ObserveSelection,
    factory: List<&2, Canonical.Output> -> TransitionHook<F>) -> Observed<F>:
  match selection:
    case ObserveSelection{taken, runtime, receipt, environment}:
      observed_taken(F, taken, runtime, receipt, environment, factory)

def observe_step_with(
  -F: Data,
  +runtime: List<&2, Runtime>,
  receipt: Maybe<&2, Callbacks.Fact>,
  environment: Environment,
  factory: List<&2, Canonical.Output> -> TransitionHook<F>
) -> Observed<F>:
  observe_selection_ready(F, observe_selection(runtime, receipt, environment), factory)

def observe_step(-F: Data, runtime: List<&2, Runtime>,
    factory: List<&2, Canonical.Output> -> TransitionHook<F>) -> Observed<F>:
  observe_step_with(F, runtime, None{}, default_environment(), factory)
