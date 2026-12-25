import Base

# The adapter maps native strings bijectively to opaque Nat values.
type Reason is Data:
  Consumed{}
  Released{}
  Expired{}
  Closed{}

type Completed is Data:
  Completed{tool: Nat, reason: Reason, reported: Bool}

type RefusalReason is Data:
  RegistrationLate{}
  RegistrationExpired{}
  RegistrationRejected{}
  RegistrationRootChanged{}

type Refusal is Data:
  Refusal{tool: Nat, reason: RefusalReason}

type State is Data:
  State{entries: List<&2, Completed>, refusals: List<&2, Refusal>}

type Lookup is Data:
  Absent{}
  Seen{reason: Reason, report: Bool}

def initial() -> State:
  State{Nil{}, Nil{}}

def count(state: State) -> Nat:
  match state:
    case State{entries, _}: List.length(&2, Completed, entries)

def lookup_entries(+tool: Nat, entries: List<&2, Completed>) -> Lookup:
  match entries:
    case Nil{}: Absent{}
    case Completed{current, reason, reported} <> rest:
      Bool.pick(Lookup, Nat.is_eq(tool, current),
        Seen{reason, Bool.not(reported)}, lookup_entries(tool, rest))

def lookup(+tool: Nat, state: State) -> Lookup:
  match state:
    case State{entries, _}: lookup_entries(tool, entries)

def mark_entries(+tool: Nat, entries: List<&2, Completed>) -> List<&2, Completed>:
  match entries:
    case Nil{}: Nil{}
    case Completed{+current, reason, reported} <> rest:
      Completed{current, reason, Bool.or(reported, Nat.is_eq(tool, current))} <>
        mark_entries(tool, rest)

def mark_reported(+tool: Nat, state: State) -> State:
  match state:
    case State{entries, refusals}: State{mark_entries(tool, entries), refusals}

def refusal_entries(+tool: Nat, refusals: List<&2, Refusal>) -> Maybe<&2, RefusalReason>:
  match refusals:
    case Nil{}: None{}
    case Refusal{current, reason} <> rest:
      Bool.pick(Maybe<&2, RefusalReason>, Nat.is_eq(tool, current),
        Some{reason}, refusal_entries(tool, rest))

def refusal(+tool: Nat, state: State) -> Maybe<&2, RefusalReason>:
  match state:
    case State{_, refusals}: refusal_entries(tool, refusals)

def completed_holds(+tool: Nat, entries: List<&2, Completed>) -> Bool:
  match entries:
    case Nil{}: False{}
    case Completed{current, _, _} <> rest:
      Bool.or(Nat.is_eq(tool, current), completed_holds(tool, rest))

def record_entries(+tool: Nat, +reason: Reason, entries: List<&2, Completed>,
    size: Nat) -> List<&2, Completed>:
  match entries:
    case Nil{}:
      Completed{tool, reason, False{}} <> Nil{}
    case Completed{+oldest, +old_reason, +reported} <> +tail:
      Bool.pick(List<&2, Completed>, Nat.is_lt(size, 1000n),
        List.append(&2, Completed, Completed{oldest, old_reason, reported} <> tail,
          Completed{tool, reason, False{}} <> Nil{}),
        List.append(&2, Completed, tail, Completed{tool, reason, False{}} <> Nil{}))

def prepend_unless(same: Bool, entry: Refusal, rest: List<&2, Refusal>) -> List<&2, Refusal>:
  match same:
    case True{}: rest
    case False{}: entry <> rest

def without_refusal(+tool: Nat, refusals: List<&2, Refusal>) -> List<&2, Refusal>:
  match refusals:
    case Nil{}: Nil{}
    case Refusal{+current, reason} <> rest:
      prepend_unless(Nat.is_eq(tool, current), Refusal{current, reason},
        without_refusal(tool, rest))

def refuse_entries(+tool: Nat, +reason: RefusalReason, refusals: List<&2, Refusal>,
    size: Nat) -> List<&2, Refusal>:
  match refusals:
    case Nil{}:
      Refusal{tool, reason} <> Nil{}
    case Refusal{+oldest, +old_reason} <> +tail:
      Bool.pick(List<&2, Refusal>, Nat.is_lt(size, 256n),
        List.append(&2, Refusal, Refusal{oldest, old_reason} <> tail,
          Refusal{tool, reason} <> Nil{}),
        List.append(&2, Refusal, tail, Refusal{tool, reason} <> Nil{}))

def refuse_remaining(+tool: Nat, +reason: RefusalReason,
    +remaining: List<&2, Refusal>) -> List<&2, Refusal>:
  refuse_entries(tool, reason, remaining, List.length(&2, Refusal, remaining))

def refuse_list(+tool: Nat, +reason: RefusalReason,
    refusals: List<&2, Refusal>) -> List<&2, Refusal>:
  refuse_remaining(tool, reason, without_refusal(tool, refusals))

def refuse(+tool: Nat, +reason: RefusalReason, state: State) -> State:
  match state:
    case State{entries, refusals}: State{entries, refuse_list(tool, reason, refusals)}

def forget(+tool: Nat, state: State) -> State:
  match state:
    case State{entries, refusals}: State{entries, without_refusal(tool, refusals)}

def complete_entries(+tool: Nat, +reason: Reason, +entries: List<&2, Completed>,
    seen: Bool) -> List<&2, Completed>:
  match seen:
    case True{}:
      entries
    case False{}:
      record_entries(tool, reason, entries, List.length(&2, Completed, entries))

def complete_refusals(+tool: Nat, reason: Reason,
    refusals: List<&2, Refusal>) -> List<&2, Refusal>:
  match reason:
    case Expired{}:
      refuse_list(tool, RegistrationExpired{}, refusals)
    case _:
      without_refusal(tool, refusals)

def complete(+tool: Nat, +reason: Reason, state: State) -> State:
  match state:
    case State{+entries, refusals}:
      State{complete_entries(tool, reason, entries, completed_holds(tool, entries)),
        complete_refusals(tool, reason, refusals)}
