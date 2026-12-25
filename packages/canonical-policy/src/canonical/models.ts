import * as Schema from "effect/Schema"
import { Nat, PositiveNat, ByteCount, ProbabilityWordsSchema, boundedArray } from "./boundary-schema.ts"

// Representation models only; generated Bend owns all transition policy.
export const CanonicalLimitsSchema = Schema.Struct({
  globalItems: PositiveNat.check(Schema.isLessThanOrEqualTo(512)),
  globalBytes: ByteCount,
  partitionItems: PositiveNat.check(Schema.isLessThanOrEqualTo(16)),
  partitionBytes: ByteCount
})

export const ReviewServiceRequestOutcomeSchema = Schema.Union([
  Schema.Literal("neverSent"),
  Schema.Literal("finding"),
  Schema.Literal("clear"),
  Schema.Literal("backendFailure"),
  Schema.Literal("timeout"),
  Schema.Literal("interrupted")
])
export type ReviewServiceRequestOutcome = typeof ReviewServiceRequestOutcomeSchema.Type

export const CompletedEditReasonSchema = Schema.Union([
  Schema.Literal("consumed"),
  Schema.Literal("released"),
  Schema.Literal("expired"),
  Schema.Literal("closed")
])
export type CompletedEditReason = typeof CompletedEditReasonSchema.Type

export const QuietRoundFactsSchema = Schema.Struct({
  nativeWorkIdle: Schema.Boolean,
  adviceEmpty: Schema.Boolean,
  handoffIdle: Schema.Boolean,
  stopAbsent: Schema.Boolean
})
export type QuietRoundFacts = typeof QuietRoundFactsSchema.Type

export const CapacityPurposeSchema = Schema.Union([
  Schema.Literal("observationDispatch"),
  Schema.Literal("preparation"),
  Schema.Literal("reviewUnit"),
  Schema.Literal("storedResult"),
  Schema.Literal("operationalNotice"),
  Schema.Literal("adviceRecheck")
])
export type CapacityPurpose = typeof CapacityPurposeSchema.Type

export const CollectorReasonSchema = Schema.Union([
  Schema.Literal("backend"),
  Schema.Literal("credential"),
  Schema.Literal("capacity"),
  Schema.Literal("stale"),
  Schema.Literal("lost"),
  Schema.Literal("expired")
])
export type CollectorReason = typeof CollectorReasonSchema.Type

export const ReuseMemberStateSchema = Schema.Union([
  Schema.Literal("pending"),
  Schema.Literal("clear"),
  Schema.Literal("finding"),
  Schema.Literal("unavailable")
])
export type ReuseMemberState = typeof ReuseMemberStateSchema.Type

export const ProspectiveFactsSchema = Schema.Struct({
  clockValid: Schema.Boolean,
  hostTimeout: PositiveNat,
  hostMargin: Nat,
  startedUpper: Nat,
  nowLower: Nat,
  adviceePermitLimit: PositiveNat,
  residentPermitLimit: PositiveNat
})
export type ProspectiveFacts = typeof ProspectiveFactsSchema.Type

export const EditRegistrationRefusalSchema = Schema.Literals([
  "permit-late",
  "permit-expired",
  "permit-rejected",
  "root-changed"
])
export type EditRegistrationRefusal = typeof EditRegistrationRefusalSchema.Type

export const RegistrationCheckSchema = Schema.Literals([
  "configuration-unreadable",
  "root-changed",
  "root-unanswered",
  "advicee-unmappable",
  "clock-unrepresentable"
])
export type RegistrationCheck = typeof RegistrationCheckSchema.Type

export const RegistrationAttemptSchema = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("admissible"),
    partition: PositiveNat,
    lifetime: PositiveNat,
    started: Nat,
    deadline: Nat,
    now: Nat,
    minimumStarted: Nat,
    facts: ProspectiveFactsSchema
  }),
  Schema.Struct({ status: Schema.Literal("check-failed"), check: RegistrationCheckSchema })
])
export type RegistrationAttempt = typeof RegistrationAttemptSchema.Type

export const RefusalCauseSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("admission-denied"), rejection: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("check-refused"), check: RegistrationCheckSchema }),
  Schema.Struct({
    kind: Schema.Literal("already-completed"),
    reason: CompletedEditReasonSchema,
    report: Schema.Boolean
  })
])
export type RefusalCause = typeof RefusalCauseSchema.Type

export const CleanupFactsSchema = Schema.Struct({
  active: Schema.Boolean,
  dispatcherIdle: Schema.Boolean,
  noAdvice: Schema.Boolean,
  noNotices: Schema.Boolean,
  noPendingEvaluations: Schema.Boolean,
  noCurrentWork: Schema.Boolean,
  noCooldowns: Schema.Boolean,
  connectionCountOk: Schema.Boolean,
  cacheMatchesLedger: Schema.Boolean
})
export type CleanupFacts = typeof CleanupFactsSchema.Type

export const CapacityRefusalSchema = Schema.Union([
  Schema.Literal("globalItems"),
  Schema.Literal("globalBytes"),
  Schema.Literal("partitionItems"),
  Schema.Literal("partitionBytes")
])
export type CapacityRefusal = typeof CapacityRefusalSchema.Type

export const ReviewCapacityReservationRecordSchema = Schema.Struct({
  id: Nat,
  partition: Nat,
  bytes: Nat,
  purpose: CapacityPurposeSchema
})
export type ReviewCapacityReservationRecord = typeof ReviewCapacityReservationRecordSchema.Type

export const CapacityViewSchema = Schema.Struct({
  global: Schema.Struct({ items: Nat, bytes: Nat }),
  local: Schema.Struct({ items: Nat, bytes: Nat }),
  charges: boundedArray(ReviewCapacityReservationRecordSchema, 2048)
})
export type CapacityView = typeof CapacityViewSchema.Type

export const ScheduledReviewWorkSchema = Schema.Struct({
  partition: Nat,
  lifetime: Nat,
  round: Nat,
  operation: Nat,
  sequence: Nat,
  cancelled: Schema.Boolean,
  preparation: Schema.Boolean
})
export type ScheduledReviewWork = typeof ScheduledReviewWorkSchema.Type

export const CanonicalProjectionSchema = Schema.suspend(() =>
  Schema.Struct({
    executionLimits: Schema.Struct({ preparation: Nat, reviewServiceRequests: Nat }),
    global: Schema.Struct({ items: Nat, bytes: Nat }),
    limits: Schema.Struct({ globalItems: Nat, globalBytes: Nat, partitionItems: Nat, partitionBytes: Nat }),
    partitions: boundedArray(Schema.Struct({ partition: Nat, items: Nat, bytes: Nat }), 2048),
    charges: boundedArray(ReviewCapacityReservationRecordSchema, 2048),
    inventory: boundedArray(Schema.Struct({ purpose: CapacityPurposeSchema, limits: CanonicalLimitsSchema }), 2048),
    rounds: boundedArray(
      Schema.Struct({
        partition: Nat,
        lifetime: Nat,
        id: Nat,
        waiting: Schema.Boolean,
        deciding: Schema.Boolean,
        write: Schema.optionalKey(Nat),
        uncertain: Schema.Boolean,
        quietSince: Schema.optionalKey(Nat)
      }),
      2048
    ),
    admissions: boundedArray(
      Schema.Struct({
        partition: Nat,
        lifetime: Nat,
        round: Nat,
        active: Schema.Boolean,
        closedAt: Nat,
        permits: boundedArray(Schema.Struct({ token: Nat, tool: Nat, round: Nat, deadline: Nat }), 2048)
      }),
      2048
    ),
    completedEdits: boundedArray(
      Schema.Struct({ tool: Nat, reason: CompletedEditReasonSchema, reported: Schema.Boolean }),
      2048
    ),
    editRefusals: boundedArray(Schema.Struct({ tool: Nat, reason: EditRegistrationRefusalSchema }), 2048),
    work: boundedArray(
      Schema.Struct({
        partition: Nat,
        lifetime: Nat,
        round: Nat,
        operation: Nat,
        reservation: Nat,
        parent: Nat,
        kind: Schema.Union([
          Schema.Literal("awaitingSourceRead"),
          Schema.Literal("sourceReading"),
          Schema.Literal("preparing"),
          Schema.Literal("reviewing"),
          Schema.Literal("reviewServiceRequestOutstanding"),
          Schema.Literal("pendingFinding")
        ])
      }),
      2048
    ),
    pendingFindings: boundedArray(Schema.Struct({ operation: Nat, count: Nat }), 2048),
    dispatch: Schema.Struct({
      queued: boundedArray(ScheduledReviewWorkSchema, 2048),
      running: boundedArray(ScheduledReviewWorkSchema, 2048),
      nextSequence: Nat,
      closed: Schema.Boolean,
      reviewServiceRequests: boundedArray(
        Schema.Struct({
          partition: Nat,
          lifetime: Nat,
          round: Nat,
          operation: Nat,
          reviewServiceRequestId: Nat,
          started: Schema.Boolean,
          interrupted: Schema.Boolean
        }),
        2048
      )
    }),
    collection: Schema.Struct({
      ready: boundedArray(Nat, 2048),
      leases: boundedArray(Schema.Struct({ advice: Nat, owner: Nat }), 2048),
      claims: boundedArray(Schema.Struct({ group: Nat, owner: Nat }), 2048)
    }),
    notices: boundedArray(
      Schema.Struct({
        id: Nat,
        partition: Nat,
        group: Nat,
        reservation: Nat,
        suppressed: Nat,
        pending: Schema.optionalKey(Schema.Struct({ id: Nat, count: Nat, sequence: Nat, leased: Schema.Boolean }))
      }),
      2048
    ),
    reuse: Schema.Struct({
      claims: boundedArray(Schema.Struct({ id: Nat, attached: Schema.Boolean }), 2048),
      cache: boundedArray(Schema.Struct({ id: Nat, partition: Nat, bytes: Nat, reservation: Nat }), 2048)
    }),
    revision: Schema.Struct({
      entries: boundedArray(Schema.Struct({ subject: Nat, input: Nat, generation: Nat, members: Nat }), 2048),
      nextGeneration: Nat
    }),
    delivery: Schema.Struct({
      slots: boundedArray(
        Schema.Struct({
          group: Nat,
          round: Nat,
          attempt: Nat,
          token: Nat,
          selected: boundedArray(Nat, 2048),
          phase: Schema.Union([
            Schema.Literal("reserved"),
            Schema.Literal("authorized"),
            Schema.Literal("submitted"),
            Schema.Literal("failed"),
            Schema.Literal("uncertain")
          ])
        }),
        2048
      ),
      counters: boundedArray(Schema.Struct({ group: Nat, round: Nat, used: Nat }), 2048),
      submissions: Schema.Struct({
        batches: boundedArray(
          Schema.Struct({
            advice: Nat,
            group: Nat,
            round: Nat,
            token: Nat,
            surface: Schema.Union([Schema.Literal("edit"), Schema.Literal("background"), Schema.Literal("stop")]),
            phase: Schema.Union([
              Schema.Literal("reserved"),
              Schema.Literal("authorized"),
              Schema.Literal("submitted"),
              Schema.Literal("uncertain")
            ]),
            fingerprints: boundedArray(Nat, 2048),
            units: boundedArray(Nat, 2048)
          }),
          2048
        ),
        leases: boundedArray(
          Schema.Struct({
            advice: Nat,
            fingerprint: Nat,
            round: Nat,
            phase: Schema.Union([
              Schema.Literal("available"),
              Schema.Literal("reserved"),
              Schema.Literal("authorized"),
              Schema.Literal("submitted"),
              Schema.Literal("uncertain")
            ]),
            reoffered: Schema.Boolean
          }),
          2048
        )
      })
    })
  })
)
export type CanonicalProjection = typeof CanonicalProjectionSchema.Type

export const ResidentActionCommandSchema = Schema.suspend(() =>
  Schema.Union([
    Schema.Struct({
      category: Schema.Literal("action"),
      kind: Schema.Literal("prepare"),
      operation: Nat,
      reservation: Nat
    }),
    Schema.Struct({ category: Schema.Literal("action"), kind: Schema.Literal("cancelWork"), operation: Nat }),
    Schema.Struct({ category: Schema.Literal("action"), kind: Schema.Literal("createNoticeKey") })
  ])
)
export type ResidentActionCommand = typeof ResidentActionCommandSchema.Type

export const CanonicalDomainEventSchema = Schema.suspend(() =>
  Schema.Union([
    Schema.Struct({
      category: Schema.Literal("event"),
      kind: Schema.Literal("capacityGranted"),
      id: Nat,
      after: CapacityViewSchema
    }),
    Schema.Struct({
      category: Schema.Literal("event"),
      kind: Schema.Literal("capacityResized"),
      id: Nat,
      after: CapacityViewSchema
    }),
    Schema.Struct({
      category: Schema.Literal("event"),
      kind: Schema.Literal("capacityUnitAdmitted"),
      reservation: Nat,
      position: Nat,
      bytes: Nat,
      after: CapacityViewSchema
    }),
    Schema.Struct({ category: Schema.Literal("event"), kind: Schema.Literal("permitIssued"), token: Nat, round: Nat }),
    Schema.Struct({
      category: Schema.Literal("event"),
      kind: Schema.Literal("completedEditSeen"),
      reason: CompletedEditReasonSchema,
      report: Schema.Boolean
    }),
    Schema.Struct({ category: Schema.Literal("event"), kind: Schema.Literal("completedEditRemembered") }),
    Schema.Struct({
      category: Schema.Literal("event"),
      kind: Schema.Literal("editRegistrationRefused"),
      reason: EditRegistrationRefusalSchema,
      cause: RefusalCauseSchema
    }),
    Schema.Struct({ category: Schema.Literal("event"), kind: Schema.Literal("permitReused") }),
    Schema.Struct({
      category: Schema.Literal("event"),
      kind: Schema.Union([Schema.Literal("quietRoundBusy"), Schema.Literal("quietRoundResetRecorded")])
    }),
    Schema.Struct({ category: Schema.Literal("event"), kind: Schema.Literal("quietRoundWaiting"), since: Nat }),
    Schema.Struct({ category: Schema.Literal("event"), kind: Schema.Literal("permitConsumed"), round: Nat }),
    Schema.Struct({
      category: Schema.Literal("event"),
      kind: Schema.Union([Schema.Literal("permitReleased"), Schema.Literal("permitExpired")])
    }),
    Schema.Struct({
      category: Schema.Literal("event"),
      kind: Schema.Literal("permitsRetired"),
      tokens: boundedArray(Nat, 2048)
    }),
    Schema.Struct({ category: Schema.Literal("event"), kind: Schema.Literal("permitRoundClosed"), round: Nat }),
    Schema.Struct({ category: Schema.Literal("event"), kind: Schema.Literal("roundStarted"), id: Nat }),
    Schema.Struct({ category: Schema.Literal("event"), kind: Schema.Literal("observationAdmitted"), id: Nat }),
    Schema.Struct({
      category: Schema.Literal("event"),
      kind: Schema.Union([
        Schema.Literal("observationStarted"),
        Schema.Literal("observationCompleted"),
        Schema.Literal("observationInterrupted"),
        Schema.Literal("reviewStarted")
      ])
    }),
    Schema.Struct({
      category: Schema.Literal("event"),
      kind: Schema.Literal("reviewServiceRequestIssued"),
      partition: Nat,
      lifetime: Nat,
      round: Nat,
      operation: Nat,
      reviewServiceRequestId: Nat
    }),
    Schema.Struct({
      category: Schema.Literal("event"),
      kind: Schema.Union([
        Schema.Literal("reviewServiceRequestStartRecorded"),
        Schema.Literal("reviewServiceRequestInterruptionRecorded")
      ])
    }),
    Schema.Struct({
      category: Schema.Literal("event"),
      kind: Schema.Literal("reviewServiceRequestOutcomeRecorded"),
      outcome: ReviewServiceRequestOutcomeSchema
    }),
    Schema.Struct({
      category: Schema.Literal("event"),
      kind: Schema.Literal("unitAdmitted"),
      operation: Nat,
      reservation: Nat,
      position: Nat,
      bytes: Nat,
      after: CapacityViewSchema
    }),
    Schema.Struct({
      category: Schema.Literal("event"),
      kind: Schema.Literal("preparationReleased"),
      id: Nat,
      after: CapacityViewSchema
    }),
    Schema.Struct({ category: Schema.Literal("event"), kind: Schema.Literal("reservationReleased"), id: Nat }),
    Schema.Struct({
      category: Schema.Literal("event"),
      kind: Schema.Literal("reviewRecorded"),
      outcome: Schema.Union([
        Schema.Literal("finding"),
        Schema.Literal("clear"),
        Schema.Literal("unavailable"),
        Schema.Literal("interrupted"),
        Schema.Literal("discarded")
      ])
    }),
    Schema.Struct({
      category: Schema.Literal("event"),
      kind: Schema.Union([
        Schema.Literal("findingRetained"),
        Schema.Literal("clearSettled"),
        Schema.Literal("staleClearSettled"),
        Schema.Literal("staleFindingRetired"),
        Schema.Literal("findingCountRecorded")
      ])
    }),
    Schema.Struct({
      category: Schema.Literal("event"),
      kind: Schema.Literal("dispatchStarted"),
      operation: Nat,
      sequence: Nat
    }),
    Schema.Struct({
      category: Schema.Literal("event"),
      kind: Schema.Literal("dispatchDiscarded"),
      operation: Nat,
      running: Schema.Boolean
    }),
    Schema.Struct({ category: Schema.Literal("event"), kind: Schema.Literal("waitForWork") }),
    Schema.Struct({ category: Schema.Literal("event"), kind: Schema.Literal("finishReady") }),
    Schema.Struct({ category: Schema.Literal("event"), kind: Schema.Literal("finishLimit") }),
    Schema.Struct({ category: Schema.Literal("event"), kind: Schema.Literal("stopEnded") }),
    Schema.Struct({
      category: Schema.Literal("event"),
      kind: Schema.Union([
        Schema.Literal("collectionEligible"),
        Schema.Literal("collectionLeaseReserved"),
        Schema.Literal("collectionLeaseReleased"),
        Schema.Literal("collectionAdviceRetired"),
        Schema.Literal("collectionBackgroundClaimed"),
        Schema.Literal("collectionBackgroundReleased")
      ])
    }),
    Schema.Struct({
      category: Schema.Literal("event"),
      kind: Schema.Union([
        Schema.Literal("finishReserved"),
        Schema.Literal("finishReleased"),
        Schema.Literal("finishAuthorized"),
        Schema.Literal("finishEnded"),
        Schema.Literal("continuationConsumed")
      ])
    }),
    Schema.Struct({
      category: Schema.Literal("event"),
      kind: Schema.Literal("finishRecorded"),
      outcome: Schema.Union([Schema.Literal("acknowledged"), Schema.Literal("failed"), Schema.Literal("unknown")])
    }),
    Schema.Struct({
      category: Schema.Literal("event"),
      kind: Schema.Union([
        Schema.Literal("submissionBegun"),
        Schema.Literal("submissionAuthorized"),
        Schema.Literal("submissionRecorded"),
        Schema.Literal("submissionReleased"),
        Schema.Literal("submissionForgotten")
      ])
    }),
    Schema.Struct({
      category: Schema.Literal("event"),
      kind: Schema.Union([Schema.Literal("revisionReused"), Schema.Literal("revisionReplaced")]),
      generation: Nat
    }),
    Schema.Struct({ category: Schema.Literal("event"), kind: Schema.Literal("revisionReleased") }),
    Schema.Struct({ category: Schema.Literal("event"), kind: Schema.Literal("cleanupCommitted") }),
    Schema.Struct({
      category: Schema.Literal("event"),
      kind: Schema.Union([
        Schema.Literal("reuseAdviceJoined"),
        Schema.Literal("reusePendingJoined"),
        Schema.Literal("reuseClaimedJoined"),
        Schema.Literal("reuseCacheHit"),
        Schema.Literal("reuseOwned"),
        Schema.Literal("reuseClaimed"),
        Schema.Literal("reuseAttached"),
        Schema.Literal("reuseReleased"),
        Schema.Literal("cacheCommitted")
      ])
    }),
    Schema.Struct({
      category: Schema.Literal("event"),
      kind: Schema.Literal("cachePrepared"),
      evicted: boundedArray(Nat, 2048)
    }),
    Schema.Struct({
      category: Schema.Literal("event"),
      kind: Schema.Literal("cacheDiscarded"),
      ids: boundedArray(Nat, 2048)
    }),
    Schema.Struct({
      category: Schema.Literal("event"),
      kind: Schema.Union([
        Schema.Literal("noticeSuppressed"),
        Schema.Literal("noticePendingCreated"),
        Schema.Literal("noticePendingMerged")
      ]),
      count: Nat
    }),
    Schema.Struct({
      category: Schema.Literal("event"),
      kind: Schema.Literal("noticePruned"),
      dropLease: Schema.Boolean,
      dropPending: Schema.Boolean,
      dropKey: Schema.Boolean
    }),
    Schema.Struct({
      category: Schema.Literal("event"),
      kind: Schema.Union([
        Schema.Literal("noticeLeaseKept"),
        Schema.Literal("noticeCommitted"),
        Schema.Literal("noticeDropped"),
        Schema.Literal("noticeLeased"),
        Schema.Literal("noticePendingCleared")
      ])
    }),
    Schema.Struct({ category: Schema.Literal("event"), kind: Schema.Literal("writeAuthorized"), operation: Nat }),
    Schema.Struct({
      category: Schema.Literal("event"),
      kind: Schema.Literal("writeRecorded"),
      outcome: Schema.Union([Schema.Literal("acknowledged"), Schema.Literal("failed"), Schema.Literal("unknown")])
    }),
    Schema.Struct({ category: Schema.Literal("event"), kind: Schema.Literal("reofferAtStop") }),
    Schema.Struct({ category: Schema.Literal("event"), kind: Schema.Literal("partitionRetired"), round: Nat }),
    Schema.Struct({ category: Schema.Literal("event"), kind: Schema.Literal("admissionForgotten") })
  ])
)
export type CanonicalDomainEvent = typeof CanonicalDomainEventSchema.Type

export const CanonicalPolicyDecisionSchema = Schema.suspend(() =>
  Schema.Union([
    Schema.Struct({
      category: Schema.Literal("decision"),
      kind: Schema.Literal("capacityRefused"),
      reason: CapacityRefusalSchema,
      after: CapacityViewSchema
    }),
    Schema.Struct({
      category: Schema.Literal("decision"),
      kind: Schema.Literal("capacityUnitRefused"),
      position: Nat,
      bytes: Nat,
      reason: CapacityRefusalSchema,
      after: CapacityViewSchema
    }),
    Schema.Struct({ category: Schema.Literal("decision"), kind: Schema.Literal("completedEditAbsent") }),
    Schema.Struct({
      category: Schema.Literal("decision"),
      kind: Schema.Literal("refusalClassified"),
      reason: EditRegistrationRefusalSchema
    }),
    Schema.Struct({ category: Schema.Literal("decision"), kind: Schema.Literal("quietRoundExpired"), since: Nat }),
    Schema.Struct({ category: Schema.Literal("decision"), kind: Schema.Literal("permitKept") }),
    Schema.Struct({
      category: Schema.Literal("decision"),
      kind: Schema.Union([
        Schema.Literal("reviewServiceRequestUnavailable"),
        Schema.Literal("reviewServiceRequestObservationIgnored")
      ])
    }),
    Schema.Struct({ category: Schema.Literal("decision"), kind: Schema.Literal("preparationRefused") }),
    Schema.Struct({
      category: Schema.Literal("decision"),
      kind: Schema.Literal("unitRefused"),
      position: Nat,
      bytes: Nat,
      reason: CapacityRefusalSchema,
      after: CapacityViewSchema
    }),
    Schema.Struct({
      category: Schema.Literal("decision"),
      kind: Schema.Union([
        Schema.Literal("preparedSkipped"),
        Schema.Literal("preparedAdmitted"),
        Schema.Literal("preparedCapacityRefused"),
        Schema.Literal("emptyLost"),
        Schema.Literal("emptyAccepted"),
        Schema.Literal("failureBackend"),
        Schema.Literal("failureCredential"),
        Schema.Literal("failureLost"),
        Schema.Literal("failureNone")
      ])
    }),
    Schema.Struct({
      category: Schema.Literal("decision"),
      kind: Schema.Union([Schema.Literal("discardNamedOnly"), Schema.Literal("discardAllUnfinished")])
    }),
    Schema.Struct({
      category: Schema.Literal("decision"),
      kind: Schema.Union([
        Schema.Literal("collectionWaiting"),
        Schema.Literal("collectionRetireCredential"),
        Schema.Literal("collectionRetainCredential"),
        Schema.Literal("collectionCandidate"),
        Schema.Literal("collectionSkip"),
        Schema.Literal("collectionBefore"),
        Schema.Literal("collectionEqual"),
        Schema.Literal("collectionAfter"),
        Schema.Literal("collectionExpired"),
        Schema.Literal("collectionCurrent"),
        Schema.Literal("collectionFits"),
        Schema.Literal("collectionLimited"),
        Schema.Literal("collectionFindingSelected"),
        Schema.Literal("collectionFindingRetained"),
        Schema.Literal("collectionFindingLimited"),
        Schema.Literal("collectionFindingExpired"),
        Schema.Literal("collectionNoticeIncluded"),
        Schema.Literal("collectionNoticeSkipped"),
        Schema.Literal("collectionNoticeStopped"),
        Schema.Literal("collectionLeaseRefused"),
        Schema.Literal("collectionLeaseKept"),
        Schema.Literal("collectionBackgroundRefused"),
        Schema.Literal("collectionBackgroundKept")
      ])
    }),
    Schema.Struct({
      category: Schema.Literal("decision"),
      kind: Schema.Union([
        Schema.Literal("finishNotices"),
        Schema.Literal("finishAllowedNoAdvice"),
        Schema.Literal("finishAllowedDeadline"),
        Schema.Literal("finishAllowedUnavailable"),
        Schema.Literal("finishRefused"),
        Schema.Literal("continuationRefused")
      ])
    }),
    Schema.Struct({
      category: Schema.Literal("decision"),
      kind: Schema.Union([
        Schema.Literal("submissionRefused"),
        Schema.Literal("submissionSuppresses"),
        Schema.Literal("submissionUnsuppressed"),
        Schema.Literal("submissionReofferable"),
        Schema.Literal("submissionNotReofferable"),
        Schema.Literal("submissionExpired"),
        Schema.Literal("submissionCurrent")
      ])
    }),
    Schema.Struct({
      category: Schema.Literal("decision"),
      kind: Schema.Literal("revisionGeneration"),
      generation: Nat
    }),
    Schema.Struct({ category: Schema.Literal("decision"), kind: Schema.Literal("revisionCount"), count: Nat }),
    Schema.Struct({
      category: Schema.Literal("decision"),
      kind: Schema.Union([
        Schema.Literal("revisionCurrent"),
        Schema.Literal("revisionStale"),
        Schema.Literal("revisionSuperseded"),
        Schema.Literal("revisionNotSuperseded")
      ])
    }),
    Schema.Struct({
      category: Schema.Literal("decision"),
      kind: Schema.Union([
        Schema.Literal("collectorProceed"),
        Schema.Literal("collectorFinalProceed"),
        Schema.Literal("collectorFinalRelease"),
        Schema.Literal("reuseKeepMember"),
        Schema.Literal("reuseSetMemberClear"),
        Schema.Literal("reuseSetMemberFinding"),
        Schema.Literal("reuseSetMemberUnavailable"),
        Schema.Literal("reuseSetMemberLost")
      ])
    }),
    Schema.Struct({
      category: Schema.Literal("decision"),
      kind: Schema.Literal("collectorUnavailable"),
      reason: CollectorReasonSchema
    }),
    Schema.Struct({
      category: Schema.Literal("decision"),
      kind: Schema.Union([
        Schema.Literal("cleanupReady"),
        Schema.Literal("cleanupBusy"),
        Schema.Literal("deliveryReleaseUnacknowledged"),
        Schema.Literal("deliveryKeepAcknowledged")
      ])
    }),
    Schema.Struct({
      category: Schema.Literal("decision"),
      kind: Schema.Union([
        Schema.Literal("deliveryAckReady"),
        Schema.Literal("deliveryAckExpired"),
        Schema.Literal("deliveryAckEmpty"),
        Schema.Literal("deliveryFinalReady"),
        Schema.Literal("deliveryFinalExpired"),
        Schema.Literal("deliveryFinalEmpty"),
        Schema.Literal("deliveryRetireAdvice"),
        Schema.Literal("deliveryKeepRemaining"),
        Schema.Literal("deliveryKeepForReoffer")
      ])
    }),
    Schema.Struct({
      category: Schema.Literal("decision"),
      kind: Schema.Union([
        Schema.Literal("deliverySubmissionCandidate"),
        Schema.Literal("deliverySubmissionRefused"),
        Schema.Literal("deliveryBatchProceed"),
        Schema.Literal("deliveryBatchRelease"),
        Schema.Literal("deliveryCredentialInvalid"),
        Schema.Literal("deliveryCredentialValid")
      ])
    }),
    Schema.Struct({
      category: Schema.Literal("decision"),
      kind: Schema.Union([
        Schema.Literal("sourceCacheDrop"),
        Schema.Literal("sourceCacheRetain"),
        Schema.Literal("ignoreCandidate"),
        Schema.Literal("releaseCandidate"),
        Schema.Literal("retireCandidate"),
        Schema.Literal("continueCandidate"),
        Schema.Literal("retainCandidate")
      ])
    }),
    Schema.Struct({
      category: Schema.Literal("decision"),
      kind: Schema.Union([
        Schema.Literal("roundStopBegun"),
        Schema.Literal("roundStopRefused"),
        Schema.Literal("roundActive"),
        Schema.Literal("roundInactive"),
        Schema.Literal("roundBarrierRaised"),
        Schema.Literal("roundBarrierClear"),
        Schema.Literal("roundStopOwned"),
        Schema.Literal("roundStopNotOwned"),
        Schema.Literal("roundExpireCloses"),
        Schema.Literal("roundExpireKeeps"),
        Schema.Literal("roundContinuationAvailable"),
        Schema.Literal("roundContinuationExhausted"),
        Schema.Literal("deliverySubmissionAllowed"),
        Schema.Literal("deliverySubmissionDenied"),
        Schema.Literal("deliveryExistingTokenAllowed"),
        Schema.Literal("deliveryExistingTokenDenied"),
        Schema.Literal("deliveryUnreservedStopAllowed"),
        Schema.Literal("deliveryUnreservedStopDenied")
      ])
    }),
    Schema.Struct({
      category: Schema.Literal("decision"),
      kind: Schema.Literal("roundStopTerminal"),
      revokeProvisional: Schema.Boolean,
      close: Schema.Boolean
    }),
    Schema.Struct({
      category: Schema.Literal("decision"),
      kind: Schema.Union([
        Schema.Literal("reuseRefused"),
        Schema.Literal("cacheAlready"),
        Schema.Literal("cacheRejected")
      ])
    }),
    Schema.Struct({
      category: Schema.Literal("decision"),
      kind: Schema.Literal("noticeSelected"),
      ids: boundedArray(Nat, 2048)
    }),
    Schema.Struct({
      category: Schema.Literal("decision"),
      kind: Schema.Literal("includeChoice"),
      choice: Schema.Union([Schema.Literal("replaceIncludes"), Schema.Literal("keepIncludes")])
    }),
    Schema.Struct({
      category: Schema.Literal("decision"),
      kind: Schema.Literal("fileSelection"),
      selection: Schema.Union([
        Schema.Literal("protected"),
        Schema.Literal("excluded"),
        Schema.Literal("emptyIncludes"),
        Schema.Literal("notIncluded"),
        Schema.Literal("selected")
      ])
    }),
    Schema.Struct({
      category: Schema.Literal("decision"),
      kind: Schema.Literal("fileProtection"),
      protection: Schema.Union([
        Schema.Literal("allowedPath"),
        Schema.Literal("repositoryBoundary"),
        Schema.Literal("sensitivePath"),
        Schema.Literal("generatedOrVendor"),
        Schema.Literal("fileExtension")
      ])
    }),
    Schema.Struct({
      category: Schema.Literal("decision"),
      kind: Schema.Literal("candidateFile"),
      candidate: Schema.Union([
        Schema.Literal("candidateAllowed"),
        Schema.Literal("refuseGitAdmin"),
        Schema.Literal("refuseFileKind"),
        Schema.Literal("refuseGitIgnore")
      ])
    }),
    Schema.Struct({
      category: Schema.Literal("decision"),
      kind: Schema.Literal("reviewAdmission"),
      admission: Schema.Union([
        Schema.Literal("admitReview"),
        Schema.Literal("refuseRoot"),
        Schema.Literal("refuseConfiguration"),
        Schema.Literal("refuseCredential"),
        Schema.Literal("refuseSelection")
      ])
    }),
    Schema.Struct({
      category: Schema.Literal("decision"),
      kind: Schema.Literal("ruleGate"),
      gate: Schema.Union([Schema.Literal("admit"), Schema.Literal("omit")])
    }),
    Schema.Struct({
      category: Schema.Literal("decision"),
      kind: Schema.Literal("ruleOrder"),
      order: Schema.Union([Schema.Literal("before"), Schema.Literal("equal"), Schema.Literal("after")])
    }),
    Schema.Struct({
      category: Schema.Literal("decision"),
      kind: Schema.Union([Schema.Literal("noticeRejectedFull"), Schema.Literal("noticeRefused")])
    }),
    Schema.Struct({ category: Schema.Literal("decision"), kind: Schema.Literal("waitForOutput") })
  ])
)
export type CanonicalPolicyDecision = typeof CanonicalPolicyDecisionSchema.Type

export const CanonicalOutputSchema = Schema.Union([
  ResidentActionCommandSchema,
  CanonicalDomainEventSchema,
  CanonicalPolicyDecisionSchema
])
export type CanonicalOutput = typeof CanonicalOutputSchema.Type

export const CanonicalEventSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("reserveCapacity"),
    partition: PositiveNat,
    bytes: ByteCount,
    purpose: CapacityPurposeSchema
  }),
  Schema.Struct({
    kind: Schema.Literal("resizeCapacity"),
    reservation: PositiveNat,
    bytes: Nat,
    purpose: CapacityPurposeSchema
  }),
  Schema.Struct({ kind: Schema.Literal("releaseCapacity"), reservation: PositiveNat }),
  Schema.Struct({
    kind: Schema.Literal("replaceCapacity"),
    reservation: PositiveNat,
    unitBytes: boundedArray(ByteCount, 1024)
  }),
  Schema.Struct({
    kind: Schema.Literal("issuePermit"),
    partition: PositiveNat,
    lifetime: PositiveNat,
    tool: PositiveNat,
    started: Nat,
    deadline: Nat,
    now: Nat,
    minimumStarted: Nat,
    facts: ProspectiveFactsSchema
  }),
  Schema.Struct({ kind: Schema.Literal("checkCompletedEdit"), tool: PositiveNat }),
  Schema.Struct({
    kind: Schema.Literal("rememberCompletedEdit"),
    tool: PositiveNat,
    reason: CompletedEditReasonSchema
  }),
  Schema.Struct({ kind: Schema.Literal("registerEdit"), tool: PositiveNat, attempt: RegistrationAttemptSchema }),
  Schema.Struct({ kind: Schema.Literal("forgetEditRefusal"), tool: PositiveNat }),
  Schema.Struct({ kind: Schema.Literal("classifyRefusal"), check: RegistrationCheckSchema }),
  Schema.Struct({
    kind: Schema.Literal("quietRoundTick"),
    partition: PositiveNat,
    lifetime: PositiveNat,
    round: PositiveNat,
    now: Nat,
    window: PositiveNat,
    facts: QuietRoundFactsSchema
  }),
  Schema.Struct({
    kind: Schema.Literal("quietRoundReset"),
    partition: PositiveNat,
    lifetime: PositiveNat,
    round: PositiveNat
  }),
  Schema.Struct({
    kind: Schema.Literal("consumePermit"),
    partition: PositiveNat,
    lifetime: PositiveNat,
    token: PositiveNat,
    tool: PositiveNat,
    now: Nat
  }),
  Schema.Struct({
    kind: Schema.Literal("releasePermit"),
    partition: PositiveNat,
    lifetime: PositiveNat,
    token: PositiveNat
  }),
  Schema.Struct({
    kind: Schema.Literal("expirePermit"),
    partition: PositiveNat,
    lifetime: PositiveNat,
    token: PositiveNat,
    deadlineReached: Schema.Boolean
  }),
  Schema.Struct({
    kind: Schema.Literal("retireFinishPermits"),
    partition: PositiveNat,
    lifetime: PositiveNat,
    editsSettled: Schema.Boolean,
    startedBefore: Schema.optionalKey(Nat)
  }),
  Schema.Struct({
    kind: Schema.Literal("closePermitRound"),
    partition: PositiveNat,
    lifetime: PositiveNat,
    round: PositiveNat,
    at: Nat
  }),
  Schema.Struct({ kind: Schema.Literal("forgetAdmission"), partition: PositiveNat, lifetime: PositiveNat }),
  Schema.Struct({ kind: Schema.Literal("openRound"), partition: PositiveNat, lifetime: PositiveNat }),
  Schema.Struct({
    kind: Schema.Literal("admitObservation"),
    partition: PositiveNat,
    lifetime: PositiveNat,
    round: PositiveNat
  }),
  Schema.Struct({
    kind: Schema.Union([
      Schema.Literal("startObservation"),
      Schema.Literal("completeObservation"),
      Schema.Literal("interruptObservation")
    ]),
    partition: PositiveNat,
    lifetime: PositiveNat,
    round: PositiveNat,
    observation: PositiveNat
  }),
  Schema.Struct({
    kind: Schema.Literal("beginPreparation"),
    partition: PositiveNat,
    lifetime: PositiveNat,
    round: PositiveNat,
    bytes: ByteCount
  }),
  Schema.Struct({
    kind: Schema.Literal("beginObservedPreparation"),
    partition: PositiveNat,
    lifetime: PositiveNat,
    round: PositiveNat,
    observation: PositiveNat,
    bytes: ByteCount
  }),
  Schema.Struct({
    kind: Schema.Literal("interruptPreparation"),
    partition: PositiveNat,
    lifetime: PositiveNat,
    round: PositiveNat,
    operation: PositiveNat
  }),
  Schema.Struct({
    kind: Schema.Literal("preparationCompleted"),
    partition: PositiveNat,
    lifetime: PositiveNat,
    round: PositiveNat,
    operation: PositiveNat,
    unitBytes: boundedArray(ByteCount, 1024)
  }),
  Schema.Struct({
    kind: Schema.Literal("startReview"),
    partition: PositiveNat,
    lifetime: PositiveNat,
    round: PositiveNat,
    operation: PositiveNat
  }),
  Schema.Struct({
    kind: Schema.Literal("retireReview"),
    partition: PositiveNat,
    lifetime: PositiveNat,
    round: PositiveNat,
    operation: PositiveNat
  }),
  Schema.Struct({
    kind: Schema.Literal("cancelReview"),
    partition: PositiveNat,
    lifetime: PositiveNat,
    round: PositiveNat,
    operation: PositiveNat
  }),
  Schema.Struct({
    kind: Schema.Literal("reviewServiceRequestReady"),
    partition: PositiveNat,
    lifetime: PositiveNat,
    round: PositiveNat,
    operation: PositiveNat,
    rootValid: Schema.Boolean,
    configurationValid: Schema.Boolean,
    credentialReady: Schema.Boolean,
    selected: Schema.Boolean,
    currentWork: Schema.Boolean,
    physicalAvailable: Schema.Boolean
  }),
  Schema.Struct({
    kind: Schema.Union([
      Schema.Literal("reviewServiceRequestStarted"),
      Schema.Literal("reviewServiceRequestInterrupted")
    ]),
    partition: PositiveNat,
    lifetime: PositiveNat,
    round: PositiveNat,
    operation: PositiveNat,
    reviewServiceRequestId: PositiveNat
  }),
  Schema.Struct({
    kind: Schema.Literal("reviewServiceRequestSettled"),
    partition: PositiveNat,
    lifetime: PositiveNat,
    round: PositiveNat,
    operation: PositiveNat,
    reviewServiceRequestId: PositiveNat,
    outcome: ReviewServiceRequestOutcomeSchema,
    currentWork: Schema.Boolean
  }),
  Schema.Struct({
    kind: Schema.Literal("reviewCompleted"),
    partition: PositiveNat,
    lifetime: PositiveNat,
    round: PositiveNat,
    operation: PositiveNat,
    outcome: Schema.Union([
      Schema.Literal("finding"),
      Schema.Literal("clear"),
      Schema.Literal("unavailable"),
      Schema.Literal("interrupted"),
      Schema.Literal("discarded")
    ])
  }),
  Schema.Struct({
    kind: Schema.Literal("reviewObserved"),
    partition: PositiveNat,
    lifetime: PositiveNat,
    round: PositiveNat,
    operation: PositiveNat,
    outcome: Schema.Union([Schema.Literal("finding"), Schema.Literal("clear")]),
    currentWork: Schema.Boolean
  }),
  Schema.Struct({
    kind: Schema.Literal("findingCountUpdated"),
    partition: PositiveNat,
    lifetime: PositiveNat,
    round: PositiveNat,
    operation: PositiveNat,
    count: PositiveNat
  }),
  Schema.Struct({
    kind: Schema.Union([Schema.Literal("queueDispatch"), Schema.Literal("dispatchSettled")]),
    partition: PositiveNat,
    lifetime: PositiveNat,
    round: PositiveNat,
    operation: PositiveNat
  }),
  Schema.Struct({ kind: Schema.Literal("discardDispatch"), operations: boundedArray(ByteCount, 1024) }),
  Schema.Struct({
    kind: Schema.Literal("dispatchScopeCheck"),
    namedCount: Nat,
    cancelledCount: Nat,
    hasUnnamed: Schema.Boolean
  }),
  Schema.Struct({ kind: Schema.Literal("closeDispatch") }),
  Schema.Struct({ kind: Schema.Literal("preparedOfferCheck"), ready: Schema.Boolean, withinFrame: Schema.Boolean }),
  Schema.Struct({
    kind: Schema.Literal("emptyPreparedCheck"),
    readyCount: Nat,
    hasNonSkipped: Schema.Boolean,
    authorityBound: Schema.Boolean
  }),
  Schema.Struct({
    kind: Schema.Literal("reviewFailureCheck"),
    backendOrTimeout: Schema.Boolean,
    credential: Schema.Boolean,
    missing: Schema.Boolean
  }),
  Schema.Struct({
    kind: Schema.Literal("stopPolled"),
    partition: PositiveNat,
    lifetime: PositiveNat,
    round: PositiveNat,
    deadline: Schema.Boolean
  }),
  Schema.Struct({
    kind: Schema.Literal("stopGroupPolled"),
    group: PositiveNat,
    lifetime: PositiveNat,
    round: PositiveNat,
    scopes: boundedArray(Schema.Struct({ partition: PositiveNat, round: PositiveNat }), 1024),
    deadline: Schema.Boolean,
    extraPending: Schema.Boolean,
    continuations: Nat
  }),
  Schema.Struct({
    kind: Schema.Literal("stopGroupEnded"),
    group: PositiveNat,
    lifetime: PositiveNat,
    round: PositiveNat,
    scopes: boundedArray(Schema.Struct({ partition: PositiveNat, round: PositiveNat }), 1024)
  }),
  Schema.Struct({
    kind: Schema.Literal("collectionReady"),
    advice: PositiveNat,
    partition: PositiveNat,
    lifetime: PositiveNat,
    round: PositiveNat,
    observation: PositiveNat,
    joinedPending: Schema.Boolean
  }),
  Schema.Struct({
    kind: Schema.Literal("collectionCredentialCheck"),
    sameScope: Schema.Boolean,
    generationValid: Schema.Boolean
  }),
  Schema.Struct({
    kind: Schema.Literal("collectionCandidateCheck"),
    samePartition: Schema.Boolean,
    unleased: Schema.Boolean,
    hasUnsuppressed: Schema.Boolean,
    authorityOwns: Schema.Boolean
  }),
  Schema.Struct({ kind: Schema.Literal("collectionOrderCheck"), leftSequence: Nat, rightSequence: Nat }),
  Schema.Struct({ kind: Schema.Literal("collectionExpiryCheck"), elapsed: Nat, lifetime: PositiveNat }),
  Schema.Struct({ kind: Schema.Literal("collectionFitCheck"), items: Nat, bytes: Nat }),
  Schema.Struct({
    kind: Schema.Literal("collectionFindingCheck"),
    selectionPartition: PositiveNat,
    selectionRound: Nat,
    unit: Nat,
    partition: PositiveNat,
    round: Nat,
    snapshot: Nat,
    currentSnapshot: Nat,
    credential: Nat,
    currentCredential: Nat,
    ageMs: Nat,
    soloBytes: Nat,
    collectionReady: Schema.Boolean,
    selectedCount: Nat,
    prospectiveBytes: Nat
  }),
  Schema.Struct({
    kind: Schema.Literal("collectionNoticeCheck"),
    items: Nat,
    bytes: Nat,
    skipUnfitting: Schema.Boolean
  }),
  Schema.Struct({
    kind: Schema.Union([Schema.Literal("collectionReserveLease"), Schema.Literal("collectionReleaseLease")]),
    advice: PositiveNat,
    token: PositiveNat
  }),
  Schema.Struct({
    kind: Schema.Literal("collectionLeaseCheck"),
    advice: PositiveNat,
    token: PositiveNat,
    expired: Schema.Boolean,
    stopCollector: Schema.Boolean,
    sameGroup: Schema.Boolean,
    reofferable: Schema.Boolean
  }),
  Schema.Struct({ kind: Schema.Literal("collectionRetireAdvice"), advice: PositiveNat }),
  Schema.Struct({
    kind: Schema.Literal("collectionClaimBackground"),
    group: PositiveNat,
    token: PositiveNat,
    active: Schema.Boolean,
    capacity: PositiveNat
  }),
  Schema.Struct({ kind: Schema.Literal("collectionReleaseBackground"), group: PositiveNat, token: PositiveNat }),
  Schema.Struct({
    kind: Schema.Literal("collectionExpireBackground"),
    group: PositiveNat,
    token: PositiveNat,
    elapsed: Nat,
    lifetime: PositiveNat
  }),
  Schema.Struct({
    kind: Schema.Literal("finishReserve"),
    group: PositiveNat,
    lifetime: PositiveNat,
    round: PositiveNat,
    attempt: PositiveNat,
    token: PositiveNat,
    selected: boundedArray(ByteCount, 1024),
    hasNotice: Schema.Boolean,
    passNotices: Schema.Boolean,
    canWrite: Schema.Boolean,
    bindingValid: Schema.Boolean,
    deadlineReached: Schema.Boolean
  }),
  Schema.Struct({
    kind: Schema.Literal("finishRelease"),
    group: PositiveNat,
    round: PositiveNat,
    attempt: PositiveNat,
    token: PositiveNat
  }),
  Schema.Struct({
    kind: Schema.Literal("finishAuthorize"),
    group: PositiveNat,
    round: PositiveNat,
    attempt: PositiveNat,
    token: PositiveNat,
    selected: boundedArray(ByteCount, 1024)
  }),
  Schema.Struct({
    kind: Schema.Literal("finishTerminal"),
    group: PositiveNat,
    round: PositiveNat,
    attempt: PositiveNat,
    token: PositiveNat,
    selected: boundedArray(ByteCount, 1024),
    outcome: Schema.Union([Schema.Literal("acknowledged"), Schema.Literal("failed"), Schema.Literal("unknown")])
  }),
  Schema.Struct({
    kind: Schema.Literal("finishEnd"),
    group: PositiveNat,
    round: PositiveNat,
    attempt: PositiveNat,
    token: PositiveNat
  }),
  Schema.Struct({ kind: Schema.Literal("continuationConsume"), group: PositiveNat, round: PositiveNat }),
  Schema.Struct({
    kind: Schema.Literal("submissionBegin"),
    advice: PositiveNat,
    group: PositiveNat,
    round: PositiveNat,
    token: PositiveNat,
    surface: Schema.Union([Schema.Literal("edit"), Schema.Literal("background"), Schema.Literal("stop")]),
    authorizeNow: Schema.Boolean,
    fingerprints: boundedArray(ByteCount, 1024),
    units: boundedArray(ByteCount, 1024)
  }),
  Schema.Struct({
    kind: Schema.Union([
      Schema.Literal("submissionAuthorize"),
      Schema.Literal("submissionRelease"),
      Schema.Literal("submissionReofferCheck")
    ]),
    advice: PositiveNat,
    token: PositiveNat
  }),
  Schema.Struct({
    kind: Schema.Literal("submissionTerminal"),
    advice: PositiveNat,
    token: PositiveNat,
    certain: Schema.Boolean
  }),
  Schema.Struct({ kind: Schema.Literal("submissionForget"), advice: PositiveNat }),
  Schema.Struct({
    kind: Schema.Literal("submissionSuppressCheck"),
    advice: PositiveNat,
    fingerprint: PositiveNat,
    round: PositiveNat,
    surface: Schema.Union([Schema.Literal("edit"), Schema.Literal("background"), Schema.Literal("stop")])
  }),
  Schema.Struct({
    kind: Schema.Literal("submissionExpiryCheck"),
    advice: PositiveNat,
    token: PositiveNat,
    elapsed: Nat,
    lifetime: PositiveNat
  }),
  Schema.Struct({
    kind: Schema.Literal("revisionRegister"),
    subject: PositiveNat,
    input: PositiveNat,
    addMember: Schema.Boolean
  }),
  Schema.Struct({ kind: Schema.Literal("revisionRelease"), subject: PositiveNat, generation: PositiveNat }),
  Schema.Struct({
    kind: Schema.Literal("revisionSupersededCheck"),
    subject: PositiveNat,
    candidateSubject: PositiveNat,
    generation: PositiveNat
  }),
  Schema.Struct({
    kind: Schema.Literal("revisionCurrentCheck"),
    subject: PositiveNat,
    input: PositiveNat,
    generation: PositiveNat
  }),
  Schema.Struct({ kind: Schema.Literal("revisionGenerationCheck"), subject: PositiveNat }),
  Schema.Struct({ kind: Schema.Literal("revisionCountCheck") }),
  Schema.Struct({
    kind: Schema.Literal("collectorGateCheck"),
    expired: Schema.Boolean,
    credentialValid: Schema.Boolean
  }),
  Schema.Struct({
    kind: Schema.Literal("collectorFinalAuthorityCheck"),
    admittedBlock: Schema.Boolean,
    currentBlock: Schema.Boolean
  }),
  Schema.Struct({
    kind: Schema.Literal("reuseMemberCheck"),
    state: ReuseMemberStateSchema,
    staleUnavailable: Schema.Boolean,
    hasRevision: Schema.Boolean,
    hasAdviceId: Schema.Boolean
  }),
  Schema.Struct({ kind: Schema.Literal("cleanupCheck"), facts: CleanupFactsSchema }),
  Schema.Struct({ kind: Schema.Literal("cleanupCommit") }),
  Schema.Struct({ kind: Schema.Literal("deliveryReleaseCheck"), submissionRecorded: Schema.Boolean }),
  Schema.Struct({ kind: Schema.Literal("deliveryAcknowledgeCheck"), items: Nat, anyExpired: Schema.Boolean }),
  Schema.Struct({
    kind: Schema.Literal("deliveryFinalizeCheck"),
    items: Nat,
    allAcknowledged: Schema.Boolean,
    anyExpired: Schema.Boolean
  }),
  Schema.Struct({ kind: Schema.Literal("deliveryFindingDispositionCheck"), composed: Schema.Boolean, remaining: Nat }),
  Schema.Struct({
    kind: Schema.Literal("deliverySubmissionCandidateCheck"),
    facts: Schema.Struct({
      roundActive: Schema.Boolean,
      hasRound: Schema.Boolean,
      hasUnit: Schema.Boolean,
      hasDelivery: Schema.Boolean,
      pendingCapacity: Schema.Boolean,
      submissionAllowed: Schema.Boolean,
      currentWork: Schema.Boolean,
      credentialAuthorized: Schema.Boolean
    })
  }),
  Schema.Struct({ kind: Schema.Literal("deliverySubmissionBatchCheck"), count: Nat, allValid: Schema.Boolean }),
  Schema.Struct({
    kind: Schema.Literal("deliveryCredentialObserveCheck"),
    invalidSeen: Schema.Boolean,
    generationValid: Schema.Boolean,
    authorized: Schema.Boolean
  }),
  Schema.Struct({
    kind: Schema.Literal("deliveryFinalCredentialCheck"),
    sharedCollect: Schema.Boolean,
    invalidSeen: Schema.Boolean
  }),
  Schema.Struct({ kind: Schema.Literal("sourceCacheCheck"), remaining: Nat, aborted: Schema.Boolean }),
  Schema.Struct({
    kind: Schema.Literal("validationRouteCheck"),
    ownerCurrent: Schema.Boolean,
    status: Schema.Union([
      Schema.Literal("current"),
      Schema.Literal("stale"),
      Schema.Literal("unavailable"),
      Schema.Literal("unattributed")
    ])
  }),
  Schema.Struct({
    kind: Schema.Literal("postValidationCheck"),
    workAccepted: Schema.Boolean,
    expired: Schema.Boolean,
    hasFitting: Schema.Boolean
  }),
  Schema.Struct({
    kind: Schema.Literal("finalCandidateCheck"),
    ownerCurrent: Schema.Boolean,
    credentialGeneration: Schema.Boolean,
    credentialAuthorized: Schema.Boolean,
    expired: Schema.Boolean,
    workCurrent: Schema.Boolean,
    hasFindings: Schema.Boolean
  }),
  Schema.Struct({
    kind: Schema.Literal("roundBeginStopCheck"),
    active: Schema.Boolean,
    hasStop: Schema.Boolean,
    token: PositiveNat
  }),
  Schema.Struct({
    kind: Schema.Literal("roundActivityCheck"),
    bound: Schema.Boolean,
    hasAdmission: Schema.Boolean,
    round: Nat,
    active: Schema.Boolean,
    closedAt: Nat,
    expectedGeneration: Nat
  }),
  Schema.Struct({ kind: Schema.Literal("roundBarrierCheck"), hasStop: Schema.Boolean, usedAtStart: Nat, usedNow: Nat }),
  Schema.Struct({
    kind: Schema.Literal("roundOwnsStopCheck"),
    active: Schema.Boolean,
    tokenMatches: Schema.Boolean,
    deciding: Schema.Boolean
  }),
  Schema.Struct({
    kind: Schema.Literal("roundStopTerminalCheck"),
    hasOutput: Schema.Boolean,
    authorized: Schema.Boolean,
    requestedClose: Schema.Boolean
  }),
  Schema.Struct({
    kind: Schema.Literal("roundExpireCloseCheck"),
    barrier: Schema.Boolean,
    authorizedOutput: Schema.Boolean
  }),
  Schema.Struct({ kind: Schema.Literal("roundContinuationBudgetCheck"), active: Schema.Boolean, count: Nat }),
  Schema.Struct({
    kind: Schema.Literal("deliverySubmissionAllowedCheck"),
    active: Schema.Boolean,
    barrier: Schema.Boolean,
    deciding: Schema.Boolean,
    surface: Schema.Union([Schema.Literal("edit"), Schema.Literal("background"), Schema.Literal("stop")]),
    existingToken: Schema.Boolean,
    finishPermit: Schema.Boolean
  }),
  Schema.Struct({
    kind: Schema.Literal("deliveryExistingTokenCheck"),
    surface: Schema.Union([Schema.Literal("edit"), Schema.Literal("background"), Schema.Literal("stop")]),
    existingToken: Schema.Boolean,
    finishPermit: Schema.Boolean
  }),
  Schema.Struct({
    kind: Schema.Literal("deliveryUnreservedStopCheck"),
    active: Schema.Boolean,
    deciding: Schema.Boolean
  }),
  Schema.Struct({
    kind: Schema.Literal("includeLayerCheck"),
    supplied: Schema.Boolean,
    currentRank: Nat,
    candidateRank: Nat
  }),
  Schema.Struct({
    kind: Schema.Literal("fileSelectionCheck"),
    protected: Schema.Boolean,
    excluded: Schema.Boolean,
    includesEmpty: Schema.Boolean,
    included: Schema.Boolean
  }),
  Schema.Struct({ kind: Schema.Literal("fileProtectionInvalid") }),
  Schema.Struct({
    kind: Schema.Literal("fileProtectionCheck"),
    sensitiveName: Schema.Boolean,
    generatedOrVendor: Schema.Boolean,
    allowedExtension: Schema.Boolean
  }),
  Schema.Struct({
    kind: Schema.Literal("candidateFileCheck"),
    gitAdmin: Schema.Boolean,
    physicalSafe: Schema.Boolean,
    gitAllowed: Schema.Boolean
  }),
  Schema.Struct({
    kind: Schema.Literal("reviewAdmissionCheck"),
    rootValid: Schema.Boolean,
    configurationValid: Schema.Boolean,
    credentialReady: Schema.Boolean,
    selected: Schema.Boolean
  }),
  Schema.Struct({ kind: Schema.Literal("ruleEnableCheck"), packEnabled: Schema.Boolean, ruleEnabled: Schema.Boolean }),
  Schema.Struct({
    kind: Schema.Literal("ruleApplicabilityCheck"),
    consent: Schema.Boolean,
    complete: Schema.Boolean,
    target: Schema.Union([
      Schema.Literal("typeShape"),
      Schema.Literal("functionTarget"),
      Schema.Literal("unsupportedTarget")
    ]),
    globalIncluded: Schema.Boolean,
    globalExcluded: Schema.Boolean,
    packEnabled: Schema.Boolean,
    ruleEnabled: Schema.Boolean,
    ruleIncluded: Schema.Boolean,
    ruleExcluded: Schema.Boolean,
    targetDeclared: Schema.Boolean,
    capabilitiesAvailable: Schema.Boolean,
    sourceRung: Nat,
    minimumRung: Nat
  }),
  Schema.Struct({
    kind: Schema.Literal("ruleFindingCheck"),
    probability: ProbabilityWordsSchema,
    threshold: ProbabilityWordsSchema
  }),
  Schema.Struct({
    kind: Schema.Literal("ruleRankOrderCheck"),
    left: ProbabilityWordsSchema,
    right: ProbabilityWordsSchema,
    leftRank: Nat,
    rightRank: Nat
  }),
  Schema.Struct({
    kind: Schema.Literal("adviceOrderCheck"),
    left: ProbabilityWordsSchema,
    right: ProbabilityWordsSchema,
    pathOrder: Schema.Union([Schema.Literal("before"), Schema.Literal("equal"), Schema.Literal("after")]),
    idOrder: Schema.Union([Schema.Literal("before"), Schema.Literal("equal"), Schema.Literal("after")])
  }),
  Schema.Struct({ kind: Schema.Literal("ruleBudgetCheck"), position: Nat, limit: Nat }),
  Schema.Struct({ kind: Schema.Literal("reuseRoute"), id: PositiveNat, liveAdvice: Schema.Boolean }),
  Schema.Struct({
    kind: Schema.Union([
      Schema.Literal("reuseClaim"),
      Schema.Literal("reuseAttach"),
      Schema.Literal("reuseRelease"),
      Schema.Literal("reuseTouch")
    ]),
    id: PositiveNat
  }),
  Schema.Struct({
    kind: Schema.Literal("cachePrepare"),
    id: PositiveNat,
    bytes: Nat,
    entryLimit: PositiveNat,
    byteLimit: PositiveNat
  }),
  Schema.Struct({
    kind: Schema.Literal("cacheCommit"),
    id: PositiveNat,
    partition: PositiveNat,
    bytes: Nat,
    reservation: PositiveNat,
    entryLimit: PositiveNat,
    byteLimit: PositiveNat
  }),
  Schema.Struct({ kind: Schema.Literal("cacheDiscardPartition"), partition: PositiveNat }),
  Schema.Struct({ kind: Schema.Literal("cacheClear") }),
  Schema.Struct({
    kind: Schema.Literal("noticeAdvance"),
    key: PositiveNat,
    remaining: Schema.optionalKey(Nat),
    maximumKeys: PositiveNat,
    proposed: PositiveNat,
    sequence: PositiveNat,
    maxCount: PositiveNat
  }),
  Schema.Struct({
    kind: Schema.Literal("noticeCommit"),
    key: PositiveNat,
    partition: PositiveNat,
    group: PositiveNat,
    reservation: PositiveNat,
    pending: PositiveNat,
    sequence: PositiveNat,
    maximumKeys: PositiveNat
  }),
  Schema.Struct({
    kind: Schema.Literal("noticePrune"),
    key: PositiveNat,
    leaseExpired: Schema.Boolean,
    pendingExpired: Schema.Boolean,
    excepted: Schema.Boolean,
    cooldownExpired: Schema.Boolean
  }),
  Schema.Struct({
    kind: Schema.Union([Schema.Literal("noticeDrop"), Schema.Literal("noticeClearPending")]),
    key: PositiveNat
  }),
  Schema.Struct({ kind: Schema.Literal("noticeLease"), key: PositiveNat, leased: Schema.Boolean }),
  Schema.Struct({
    kind: Schema.Literal("noticeSelect"),
    partition: PositiveNat,
    group: PositiveNat,
    composed: Schema.Boolean,
    authorityBound: Schema.Boolean,
    allowed: boundedArray(ByteCount, 1024)
  }),
  Schema.Struct({
    kind: Schema.Literal("outputStarted"),
    partition: PositiveNat,
    lifetime: PositiveNat,
    round: PositiveNat
  }),
  Schema.Struct({
    kind: Schema.Literal("outputTerminal"),
    partition: PositiveNat,
    lifetime: PositiveNat,
    round: PositiveNat,
    operation: PositiveNat,
    outcome: Schema.Union([Schema.Literal("acknowledged"), Schema.Literal("failed"), Schema.Literal("unknown")])
  }),
  Schema.Struct({
    kind: Schema.Literal("retirePartition"),
    partition: PositiveNat,
    lifetime: PositiveNat,
    round: PositiveNat
  })
])
export type CanonicalEvent = typeof CanonicalEventSchema.Type
