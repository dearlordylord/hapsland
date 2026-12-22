import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { adaptCodexDirectEvent } from "@hapsland/native-observation/direct-event/adapter"
import { analyzeTypeFile, inspectGraphFile } from "@hapsland/source-analysis/direct-event/analyzer"
import {
  prepareObservation,
  preparedProviderInput,
  evaluatePrepared,
  preparedUnitStillCurrent,
  reviewCodexDirectEvent,
  type DirectReviewContext
} from "@hapsland/review-execution/direct-event/pipeline"
import { controlledDecisionModelLayer } from "@hapsland/review-execution/review-execution/controlled-decision-model"
import { configuredRules } from "@hapsland/build-tooling/test-support/default-rules"
import { resolveConfiguration } from "@hapsland/runtime-inputs/configuration/resolve"
import { selectEditedRoots } from "@hapsland/native-observation/direct-event/edit-attribution"
import { TYPE_INPUT_CONTRACT } from "@hapsland/review-definition/rules/targets"
import { DEFAULT_BACKEND, DEFAULT_DESTINATION } from "@hapsland/review-definition/runtime/review-config"
import { addEvent, makeGitFixture, put, updateEvent } from "@hapsland/build-tooling/test-support/test-fixtures"

const prepare = (event: unknown, observePreparationOmission?: DirectReviewContext["observePreparationOmission"]) =>
  Effect.gen(function* () {
    const observation = yield* adaptCodexDirectEvent(event)
    if (!observation) throw new Error("fixture adaptation failed")
    return yield* prepareObservation(observation, {
      controlledWriter: true,
      advicee: observation.advicee,
      settings: { backend: DEFAULT_BACKEND, destination: DEFAULT_DESTINATION },
      rules: configuredRules.filter((rule) =>
        ["meaningless_combinations", "absence_confusion", "bare_domain_value"].includes(rule.id)
      ),
      inputContract: TYPE_INPUT_CONTRACT,
      ...(observePreparationOmission ? { observePreparationOmission } : {})
    })
  })
const familySource = `from dataclasses import dataclass as dc
from typing import TypedDict as TD, TypeAlias as TA, NewType as NT, Literal
from pydantic import BaseModel as BM
class Annotated:
    user_id: str
@dc(frozen=True)
class Data:
    tags: list[str] | None
class Mapping(TD, total=False):
    state: Literal["pending", "done"]
class Schema(BM):
    user_id: str
class Derived(Annotated):
    pass
Alias: TA = Annotated | Data
UserId = NT("UserId", str)
type Modern = Annotated | Mapping
class Arbitrary:
    def method(self):
        self.value = 1
`

const pydanticDeclarations: ReadonlyArray<readonly [string, string]> = [
  ["functional_validators", "BeforeValidator(clean)"],
  ["functional_validators", "AfterValidator(clean)"],
  ["functional_validators", "PlainValidator(clean)"],
  ["functional_validators", "WrapValidator(clean)"],
  ["functional_validators", "SkipValidation()"],
  ["functional_validators", "InstanceOf()"],
  ["functional_validators", "ValidateAs(str, clean)"],
  ["functional_validators", 'field_validator("value")'],
  ["functional_validators", 'model_validator(mode="before")'],
  ["functional_serializers", "PlainSerializer(clean)"],
  ["functional_serializers", "WrapSerializer(clean)"],
  ["functional_serializers", "SerializeAsAny()"],
  ["functional_serializers", 'field_serializer("value")'],
  ["functional_serializers", "model_serializer()"],
  ["fields", "PrivateAttr(default=None)"],
  ["fields", "computed_field(clean)"],
  ["config", "with_config(strict=True)"],
  ["aliases", 'AliasPath("payload", 0)'],
  ["aliases", 'AliasChoices("name", "label")'],
  ["aliases", "AliasGenerator(alias=clean)"],
  ["json_schema", 'WithJsonSchema({"type": "string"})'],
  ["types", "Strict()"],
  ["types", "AllowInfNan(False)"],
  ["types", "StringConstraints(min_length=1)"],
  ["types", "FailFast()"],
  ["types", 'Tag("cat")'],
  ["types", 'Discriminator("kind")'],
  ["types", "EncodedBytes(encoder=Encoder)"],
  ["types", "EncodedStr(encoder=Encoder)"],
  ["types", "GetPydanticSchema(clean)"],
  ["types", "conint(gt=0)"],
  ["types", "confloat(ge=0)"],
  ["types", "condecimal(max_digits=6)"],
  ["types", "constr(min_length=1)"],
  ["types", "conbytes(min_length=1)"],
  ["types", "conlist(str, min_length=1)"],
  ["types", "conset(str, min_length=1)"],
  ["types", "confrozenset(str, min_length=1)"],
  ["types", "condate(strict=True)"]
]

describe("Pydantic declaration import authority", () => {
  it.each(pydanticDeclarations)("preserves local imports beside %s.%s", (module, expression) => {
    const name = expression.slice(0, expression.indexOf("("))
    for (const [imports, call] of [
      [`from pydantic import ${name}`, expression],
      [`from pydantic.${module} import ${name} as marker`, expression.replace(name, "marker")],
      ["import pydantic as pd", `pd.${expression}`]
    ]) {
      const source = `${imports}\nfrom support import Base\ndef clean(value):\n    return value\nmetadata = ${call}\nclass Neighbor(Base):\n    pass\n`
      expect(inspectGraphFile("model.py", source)?.imports.get("Base"), call).toEqual({ path: "support", name: "Base" })
    }
  })

  it("keeps unrelated dynamic calls from invalidating static imports", () => {
    for (const setup of [
      "from pydantic import BeforeValidator\nBeforeValidator = custom\nmetadata = BeforeValidator(clean)",
      "from other import BeforeValidator\nmetadata = BeforeValidator(clean)",
      "from pydantic import BeforeValidator\nmetadata = BeforeValidator(install_loader())",
      "from pydantic import BeforeValidator\nmetadata = BeforeValidator(lambda value=install_loader(): value)",
      "from pydantic import create_model\nDynamic = create_model('Dynamic')",
      "from pydantic import TypeAdapter\nadapter = TypeAdapter(Custom)",
      "import pydantic as pd\nmetadata = pd.UnknownConstructor(clean)"
    ]) {
      const source = `${setup}\nfrom support import Base\nclass Neighbor(Base):\n    pass\n`
      expect(inspectGraphFile("model.py", source)?.imports.has("Base") ?? false, setup).toBe(true)
    }
  })

  it.effect("retains a validator annotation without adding its callback body to type evidence", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      yield* Effect.promise(() =>
        put(
          root,
          "model.py",
          `from typing import Annotated, TypeAlias
from pydantic import BaseModel, BeforeValidator as Before
def clean(value):
    return value
OptionalText: TypeAlias = Annotated[str | None, Before(clean)]
class Price(BaseModel):
    value: float
class Validated(BaseModel):
    text: OptionalText
`
        )
      )
      const result = yield* prepare(addEvent(root, ["model.py"]))
      const names = result.outcomes.flatMap((outcome) =>
        outcome.status === "ready" ? [outcome.prepared.input.declaration.name] : []
      )
      expect(names).toContain("Price")
      expect(names).toContain("Validated")
      expect(names).toContain("OptionalText")
      const validated = result.outcomes.find(
        (outcome) => outcome.status === "ready" && outcome.prepared.input.declaration.name === "Validated"
      )
      if (validated?.status !== "ready") throw new Error("Missing model evidence")
      const input = preparedProviderInput(validated.prepared)!
      expect(input.evidence.nodes).toContainEqual(
        expect.objectContaining({
          name: "OptionalText",
          source: "OptionalText: TypeAlias = Annotated[str | None, Before(clean)]"
        })
      )
      expect(input.evidence.nodes.some((node) => node.name === "clean")).toBe(false)
    })
  )
})

describe("Python same-file shipped review", () => {
  it("preserves identities, complete exact source and declaration ranges for every root family", () => {
    const facts = inspectGraphFile("model.py", familySource)
    expect([...facts!.declarations.keys()]).toEqual([
      "Annotated",
      "Data",
      "Mapping",
      "Schema",
      "Derived",
      "Alias",
      "UserId",
      "Modern"
    ])
    for (const declaration of facts!.declarations.values()) {
      const lines = familySource.split("\n")
      const { start, end } = declaration.location
      const selected = lines.slice(start.line - 1, end.line).join("\n")
      expect(selected.slice(start.column - 1, selected.length - (lines[end.line - 1]!.length - end.column + 1))).toBe(
        declaration.artifact.source
      )
      expect(declaration.artifact.id).toBe(`model.py:${declaration.artifact.kind}:${declaration.artifact.name}`)
    }
    expect(analyzeTypeFile("model.py", familySource)).toMatchObject({
      status: "analyzed",
      units: expect.arrayContaining([expect.objectContaining({ status: "ready" })])
    })
  })
  it.effect(
    "admits all families with shipped rules, exposes same-file support and produces controlled finding/clear outcomes",
    () =>
      Effect.gen(function* () {
        const root = yield* Effect.promise(makeGitFixture)
        yield* Effect.promise(() => put(root, "model.py", familySource))
        const prepared = yield* prepare(addEvent(root, ["model.py"]))
        const ready = prepared.outcomes.filter((outcome) => outcome.status === "ready")
        expect(ready.map((outcome) => outcome.prepared.input.declaration.name)).toEqual([
          "Annotated",
          "Data",
          "Mapping",
          "Schema",
          "Derived",
          "Alias",
          "UserId",
          "Modern"
        ])
        for (const outcome of ready)
          expect(outcome.prepared.input.rules.map((rule) => rule.id).sort()).toEqual([
            "absence_confusion",
            "bare_domain_value",
            "meaningless_combinations"
          ])
        const alias = ready.find((outcome) => outcome.prepared.input.declaration.name === "Alias")!
        expect(preparedProviderInput(alias.prepared)).toMatchObject({
          artifact: { kind: "type-alias" },
          evidence: { nodes: expect.arrayContaining([expect.objectContaining({ name: "Annotated", kind: "class" })]) },
          inputContract: { completeness: "complete" }
        })
        const aliasInput = preparedProviderInput(alias.prepared)
        expect(aliasInput?.artifact.source).toBe("Alias: TA = Annotated | Data")
        expect(aliasInput?.evidence?.nodes.map((node) => ({ name: node.name, source: node.source }))).toEqual([
          { name: "Annotated", source: "class Annotated:\n    user_id: str" },
          { name: "Data", source: "@dc(frozen=True)\nclass Data:\n    tags: list[str] | None" }
        ])
        for (const probability of [0.95, 0.01]) {
          let calls = 0
          const result = yield* evaluatePrepared(alias.prepared).pipe(
            Effect.provide(
              controlledDecisionModelLayer({
                answers: Object.fromEntries(
                  alias.prepared.input.rules.map((rule) => [rule.id, { _tag: "Probability", probability }])
                ),
                inspectRequest: (request) =>
                  Effect.sync(() => {
                    expect(request.state).toEqual(preparedProviderInput(alias.prepared))
                    expect(Object.keys(request.decisions).sort()).toEqual([
                      "absence_confusion",
                      "bare_domain_value",
                      "meaningless_combinations"
                    ])
                  }),
                onRequest: Effect.sync(() => {
                  calls++
                })
              })
            )
          )
          expect(result.status).toBe("evaluated")
          expect(calls).toBe(1)
          if (result.status === "evaluated")
            expect(result.findings.map((finding) => finding.ruleId).sort()).toEqual(
              probability > 0.7 ? ["absence_confusion", "bare_domain_value", "meaningless_combinations"] : []
            )
        }
      })
  )
  it.effect("fieldless and nominal roots admit shipped rules with a controlled clear outcome", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      yield* Effect.promise(() =>
        put(
          root,
          "model.py",
          'import dataclasses as dc\nimport typing as t\nimport typing_extensions as tx\nimport pydantic as pd\n@dc.dataclass\nclass Empty:\n    pass\nclass EmptyMapping(tx.TypedDict):\n    pass\nclass EmptySchema(pd.BaseModel):\n    pass\nUserId = t.NewType("UserId", str)\nPlain: tx.TypeAlias = str\n'
        )
      )
      const result = yield* prepare(addEvent(root, ["model.py"]))
      const ready = result.outcomes.filter((outcome) => outcome.status === "ready")
      expect(ready.map((outcome) => outcome.prepared.input.declaration.name)).toEqual([
        "Empty",
        "EmptyMapping",
        "EmptySchema",
        "UserId",
        "Plain"
      ])
      for (const outcome of ready) {
        expect(outcome.prepared.input.rules.map((rule) => rule.id).sort()).toEqual([
          "absence_confusion",
          "bare_domain_value",
          "meaningless_combinations"
        ])
        const evaluation = yield* evaluatePrepared(outcome.prepared).pipe(
          Effect.provide(
            controlledDecisionModelLayer({
              answers: Object.fromEntries(
                outcome.prepared.input.rules.map((rule) => [rule.id, { _tag: "Probability", probability: 0.01 }])
              )
            })
          )
        )
        expect(evaluation).toMatchObject({ status: "evaluated", findings: [] })
      }
    })
  )
  it.effect("field/header updates select once; method-only updates and unchanged siblings are not targets", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      const source =
        "class Model:\n    user_id: str\n    def label(self):\n        return 'new'\nclass Sibling:\n    value: int\n"
      yield* Effect.promise(() => put(root, "model.py", source))
      const method = yield* prepare(updateEvent(root, "model.py", ["        return 'new'"]))
      expect(method.outcomes.filter((outcome) => outcome.status === "ready")).toHaveLength(0)
      const field = yield* prepare(updateEvent(root, "model.py", ["    user_id: str"]))
      const ready = field.outcomes.filter((outcome) => outcome.status === "ready")
      expect(ready.map((outcome) => outcome.prepared.input.declaration.name)).toEqual(["Model"])
      expect(preparedProviderInput(ready[0]!.prepared)?.artifact.source).toContain("def label")
      yield* Effect.promise(() => put(root, "model.py", source.replace("user_id: str", "user_id: int")))
      const observation = yield* adaptCodexDirectEvent(updateEvent(root, "model.py", ["    user_id: str"]))
      if (!observation) throw new Error("fixture adaptation failed")
      expect(
        yield* preparedUnitStillCurrent(observation, ready[0]!.prepared, {
          controlledWriter: true,
          advicee: observation.advicee,
          settings: { backend: DEFAULT_BACKEND, destination: DEFAULT_DESTINATION },
          rules: configuredRules,
          inputContract: TYPE_INPUT_CONTRACT
        })
      ).toBe(false)
    })
  )
  it.effect("unknown external evidence, executable metadata and oversized roots omit independently", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      yield* Effect.promise(() =>
        put(
          root,
          "model.py",
          "from remote import Foreign\nclass Missing:\n    value: Foreign\nclass Dynamic:\n    value: str = helper()\nclass Good:\n    user_id: str\n"
        )
      )
      const prepared = yield* prepare(addEvent(root, ["model.py"]))
      expect(
        prepared.outcomes
          .filter((outcome) => outcome.status === "ready")
          .map((outcome) => outcome.prepared.input.declaration.name)
      ).toEqual(["Good"])
      yield* Effect.promise(() =>
        put(
          root,
          "large.py",
          `class Large:\n    value: str\n    def body(self):\n        return '${"a".repeat(22000)}'`
        )
      )
      expect(
        (yield* prepare(addEvent(root, ["large.py"]))).outcomes.filter((outcome) => outcome.status === "ready")
      ).toHaveLength(0)
    })
  )
  it.effect("returns finding advice, clear and provider failure through the public review seam", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      yield* Effect.promise(() => put(root, "model.py", "class Model:\n    user_id: str\n"))
      const event = addEvent(root, ["model.py"])
      const observation = yield* adaptCodexDirectEvent(event)
      if (!observation) throw new Error("fixture adaptation failed")
      const context = {
        controlledWriter: true,
        advicee: observation.advicee,
        settings: { backend: DEFAULT_BACKEND, destination: DEFAULT_DESTINATION },
        rules: configuredRules,
        inputContract: TYPE_INPUT_CONTRACT
      }
      for (const mode of ["finding", "clear", "failure"] as const) {
        const result = yield* reviewCodexDirectEvent(event, context).pipe(
          Effect.provide(
            controlledDecisionModelLayer(
              mode === "failure"
                ? { failure: "offline failure" }
                : {
                    answers: Object.fromEntries(
                      configuredRules.map((rule) => [
                        rule.id,
                        { _tag: "Probability", probability: mode === "finding" ? 0.95 : 0 }
                      ])
                    )
                  }
            )
          )
        )
        if (mode === "finding") {
          expect(result.status).toBe("ready")
          expect(JSON.stringify(result.output)).toContain("domain value")
        } else if (mode === "clear") expect(result).toEqual({ status: "no-advice", output: undefined })
        else expect(result).toEqual({ status: "unavailable", reason: "backend", output: undefined })
      }
    })
  )
  it.effect("public admission prevents reads/requests for exclusions and configured source/tree/work budgets", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      const source = "class Model:\n    user_id: str\n"
      yield* Effect.promise(() => put(root, "model.py", source))
      const event = addEvent(root, ["model.py"])
      const observation = yield* adaptCodexDirectEvent(event)
      if (!observation) throw new Error("fixture adaptation failed")
      for (const restriction of ["excluded", "sourceBytes", "treeBytes", "work"] as const) {
        let reads = 0,
          requests = 0
        const graphLimits =
          restriction === "sourceBytes"
            ? { sourceBytes: 8 }
            : restriction === "treeBytes"
              ? { treeBytes: 8 }
              : restriction === "work"
                ? { work: 1 }
                : {}
        const configuration = {
          policy: resolveConfiguration(
            [
              {
                name: "user",
                source: "python-negative",
                document: { version: 1, graphLimits: { version: 1, ...graphLimits } }
              }
            ],
            root
          )
        }
        const budgetEvent = restriction === "work" ? updateEvent(root, "model.py", ["    receipt: Receipt"]) : event
        yield* Effect.promise(() =>
          put(
            root,
            "model.py",
            restriction === "work"
              ? "class Receipt:\n    id: str\nclass Failure:\n    reason: str\nclass Model:\n    receipt: Receipt\n    failure: Failure\n"
              : source
          )
        )
        const result = yield* reviewCodexDirectEvent(budgetEvent, {
          controlledWriter: true,
          advicee: observation.advicee,
          settings: { backend: DEFAULT_BACKEND, destination: DEFAULT_DESTINATION, configuration },
          rules: configuredRules,
          inputContract: TYPE_INPUT_CONTRACT,
          ...(restriction === "excluded" ? { policy: { includes: ["**/*"], excludes: ["model.py"] } } : {}),
          captureHooks: {
            sourceRead: () => {
              reads++
            }
          }
        }).pipe(
          Effect.provide(
            controlledDecisionModelLayer({
              onRequest: Effect.sync(() => {
                requests++
              })
            })
          )
        )
        expect(result.output).toBeUndefined()
        expect(requests, restriction).toBe(0)
        if (restriction === "excluded") expect(reads).toBe(0)
      }
    })
  )
  it.effect("suppresses findings when source changes before advice handoff", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      yield* Effect.promise(() => put(root, "model.py", "class Model:\n    user_id: str\n"))
      const event = addEvent(root, ["model.py"])
      const observation = yield* adaptCodexDirectEvent(event)
      if (!observation) throw new Error("fixture adaptation failed")
      const result = yield* reviewCodexDirectEvent(event, {
        controlledWriter: true,
        advicee: observation.advicee,
        settings: { backend: DEFAULT_BACKEND, destination: DEFAULT_DESTINATION },
        rules: configuredRules,
        inputContract: TYPE_INPUT_CONTRACT,
        beforeHandoff: Effect.promise(() => put(root, "model.py", "class Model:\n    user_id: int\n"))
      }).pipe(
        Effect.provide(
          controlledDecisionModelLayer({
            answers: Object.fromEntries(
              configuredRules.map((rule) => [rule.id, { _tag: "Probability", probability: 0.95 }])
            )
          })
        )
      )
      expect(result).toEqual({ status: "unavailable", reason: "stale", output: undefined })
    })
  )
  it("model defining ranges distinguish decorators/header/base/field/configuration from methods and validators", () => {
    const source =
      "from pydantic import BaseModel, ConfigDict, field_validator\nclass Model(BaseModel):\n    value: str\n    model_config = ConfigDict(strict=True)\n    @field_validator('value')\n    def validate(cls, value):\n        return value\n"
    const facts = inspectGraphFile("model.py", source)!
    const declarations = [...facts.declarations.values()].flatMap((fact) =>
      fact.artifact.kind === "constant-group"
        ? []
        : [
            {
              path: "model.py",
              kind: fact.artifact.kind,
              name: fact.artifact.name,
              location: fact.location,
              ...(fact.selectionLocations === undefined ? {} : { selectionLocations: fact.selectionLocations })
            }
          ]
    )
    for (const line of [2, 3, 4, 5, 6, 7]) {
      const selected = selectEditedRoots(
        { path: "model.py", operation: "update", source },
        [
          {
            path: "model.py",
            verified: true,
            location: { start: { line, column: 1 }, end: { line, column: source.split("\n")[line - 1]!.length + 1 } }
          }
        ],
        declarations
      )
      expect(selected.selected.map((root) => root.name)).toEqual(line <= 4 ? ["Model"] : [])
    }
  })
  it("keeps type-bearing configuration references and class-local shadows honest", () => {
    const shadowed = analyzeTypeFile("model.py", "class Model:\n    def str(self):\n        pass\n    value: str\n")
    expect(shadowed).toMatchObject({ status: "analyzed", units: [expect.objectContaining({ status: "unsupported" })] })
    expect(
      analyzeTypeFile("model.py", "from pydantic import Field as str\nclass Model:\n    value: str\n")
    ).toMatchObject({ status: "analyzed", units: [expect.objectContaining({ status: "unsupported" })] })
    const configured = analyzeTypeFile(
      "model.py",
      "from pydantic import BaseModel, ConfigDict\nclass Tag:\n    id: str\nclass Model(BaseModel):\n    value: str\n    model_config = ConfigDict(ignored_types=(Tag,))\n"
    )
    expect(
      inspectGraphFile(
        "model.py",
        "from pydantic import BaseModel, ConfigDict\nclass Tag:\n    id: str\nclass Model(BaseModel):\n    value: str\n    model_config = ConfigDict(ignored_types=(Tag,))\n"
      )!.declarations.get("Model")?.references
    ).toContainEqual({ kind: "named", name: "Tag" })
    expect(configured).toMatchObject({
      status: "analyzed",
      units: expect.arrayContaining([expect.objectContaining({ status: "ready" })])
    })
    const facts = inspectGraphFile("model.py", "type Alias = str\nAlias = helper\nclass Model:\n    value: Alias\n")!
    expect(facts.declarations.get("Alias")?.references).toContainEqual({ kind: "unsupported", name: "namespace" })
    expect(analyzeTypeFile("model.py", "type Generic[T = str] = list[T]\n")).toMatchObject({
      status: "unsupported",
      reason: "parse"
    })
  })
  it.effect("a first method in an inherited model does not overlap its class header", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      yield* Effect.promise(() =>
        put(
          root,
          "model.py",
          "class Base[T]:\n    value: T\nclass Child(Base[str]):\n    def method(self):\n        return 'new'\n"
        )
      )
      const result = yield* prepare(updateEvent(root, "model.py", ["    def method(self):"]))
      expect(result.outcomes.filter((outcome) => outcome.status === "ready")).toHaveLength(0)
      const header = yield* prepare(updateEvent(root, "model.py", ["class Child(Base[str]):"]))
      expect(
        header.outcomes
          .filter((outcome) => outcome.status === "ready")
          .map((outcome) => outcome.prepared.input.declaration.name)
      ).toEqual(["Child"])
    })
  )
  it.effect("lexical rebindings cannot turn fieldless classes into framework review requests", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      for (const rebinding of [
        "ignored = (dataclass := lambda cls: cls)",
        "dataclass += helper",
        "ignored = dataclass = helper",
        "ignored = lambda value=(dataclass := helper): value",
        "del dataclass",
        "match helper:\n    case dataclass:\n        pass",
        "match helper:\n    case [*dataclass]:\n        pass",
        "match helper:\n    case Some() as dataclass:\n        pass",
        "with helper as dataclass:\n    pass",
        "try:\n    pass\nexcept Exception as dataclass:\n    pass"
      ]) {
        yield* Effect.promise(() =>
          put(root, "model.py", `from dataclasses import dataclass\n${rebinding}\n@dataclass\nclass Empty:\n    pass\n`)
        )
        const event = addEvent(root, ["model.py"])
        const observation = yield* adaptCodexDirectEvent(event)
        if (!observation) throw new Error("fixture adaptation failed")
        let requests = 0
        const result = yield* reviewCodexDirectEvent(event, {
          controlledWriter: true,
          advicee: observation.advicee,
          settings: { backend: DEFAULT_BACKEND, destination: DEFAULT_DESTINATION },
          rules: configuredRules,
          inputContract: TYPE_INPUT_CONTRACT
        }).pipe(
          Effect.provide(
            controlledDecisionModelLayer({
              onRequest: Effect.sync(() => {
                requests++
              })
            })
          )
        )
        expect(result.output, rebinding).toBeUndefined()
        expect(requests, rebinding).toBe(0)
      }
      expect(
        analyzeTypeFile(
          "model.py",
          "from dataclasses import dataclass\ndef helper():\n    dataclass = other\n@dataclass\nclass Empty:\n    pass\n"
        )
      ).toMatchObject({ status: "analyzed", units: [expect.objectContaining({ status: "ready" })] })
    })
  )
  it.effect("generic binders preserve local bounds and omit opaque external bounds for shipped rules", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      yield* Effect.promise(() =>
        put(
          root,
          "model.py",
          "class Bound:\n    id: str\nclass Model[T: Bound]:\n    value: T\ntype Alias[T: (Bound, str)] = list[T]\nclass Primitive[T: str]:\n    value: T\n"
        )
      )
      const local = yield* prepare(addEvent(root, ["model.py"]))
      const ready = local.outcomes.filter((outcome) => outcome.status === "ready")
      expect(ready.map((outcome) => outcome.prepared.input.declaration.name)).toEqual([
        "Bound",
        "Model",
        "Alias",
        "Primitive"
      ])
      for (const name of ["Model", "Alias"]) {
        const unit = ready.find((outcome) => outcome.prepared.input.declaration.name === name)!.prepared
        expect(unit.input.rules.map((rule) => rule.id).sort()).toEqual([
          "absence_confusion",
          "bare_domain_value",
          "meaningless_combinations"
        ])
        expect(preparedProviderInput(unit)?.evidence?.nodes).toEqual([
          expect.objectContaining({ name: "Bound", source: "class Bound:\n    id: str" })
        ])
      }
      yield* Effect.promise(() =>
        put(
          root,
          "model.py",
          "from external import Foreign\nclass Model[T: Foreign]:\n    value: str\ntype Alias[T: Foreign] = str\nclass Good:\n    id: str\n"
        )
      )
      const external = yield* prepare(addEvent(root, ["model.py"]))
      expect(
        external.outcomes
          .filter((outcome) => outcome.status === "ready")
          .map((outcome) => outcome.prepared.input.declaration.name)
      ).toEqual(["Good"])
    })
  )
  it("does not resolve class-local values to same-named module models", () => {
    for (const binding of ["Tag = helper", "def Tag(self): pass"]) {
      const result = analyzeTypeFile(
        "model.py",
        `class Tag:\n    id: str\nclass Model:\n    ${binding}\n    value: Tag\nclass Good:\n    id: str\n`
      )
      expect(result).toMatchObject({
        status: "analyzed",
        units: [
          expect.objectContaining({ status: "ready" }),
          expect.objectContaining({ status: "unsupported" }),
          expect.objectContaining({ status: "ready" })
        ]
      })
    }
    expect(
      analyzeTypeFile("model.py", "class Tag:\n    id: str\nclass Child(Tag):\n    Tag = helper\n    value: str\n")
    ).toMatchObject({
      status: "analyzed",
      units: [expect.objectContaining({ status: "ready" }), expect.objectContaining({ status: "ready" })]
    })
  })
  it("class compound bindings cannot establish builtin type evidence", () => {
    for (const statement of [
      "for str in [1]:\n        pass",
      "match helper:\n        case str:\n            pass",
      "with helper as str:\n        pass",
      "try:\n        pass\n    except Exception as str:\n        pass"
    ])
      expect(
        analyzeTypeFile("model.py", `class Model:\n    ${statement}\n    value: str\nclass Good:\n    id: str\n`)
      ).toMatchObject({
        status: "analyzed",
        units: [expect.objectContaining({ status: "unsupported" }), expect.objectContaining({ status: "ready" })]
      })
  })
  it.effect("conditional schema and type-parameter marker shadows omit only affected roots", () =>
    Effect.gen(function* () {
      for (const declaration of [
        "class Model:\n    value: str\n    if feature_enabled:\n        extra: Foreign\n",
        "class Model:\n    value: str\n    configure()\n",
        "class Model:\n    value: str\n    extra = configure()\n",
        "class Model[Field]:\n    value: Annotated[str, Field(description='opaque')]\n",
        "class Model[Literal]:\n    value: Literal['opaque']\n",
        "class Model[Annotated]:\n    value: Annotated[str, Field(description='opaque')]\n",
        "class Model[BaseModel](BaseModel):\n    value: str\n"
      ]) {
        const root = yield* Effect.promise(makeGitFixture)
        yield* Effect.promise(() =>
          put(
            root,
            "model.py",
            "from __future__ import annotations\nfrom remote import Foreign\nfrom typing import Annotated, Literal\nfrom pydantic import Field, BaseModel\n" +
              declaration +
              "class Good:\n    id: str\n"
          )
        )
        const omissions: string[] = []
        const result = yield* prepare(addEvent(root, ["model.py"]), (_path, name) => omissions.push(name))
        expect(
          result.outcomes
            .filter((outcome) => outcome.status === "ready")
            .map((outcome) => outcome.prepared.input.declaration.name)
        ).toEqual(["Good"])
        expect(omissions).toContain("Model")
      }
    })
  )
  it("class comments preserve complete exact model source", () => {
    const source =
      'class Model:\n    "Model documentation"\n    value: str\n    # authored field context\n    other: str\n'
    expect(analyzeTypeFile("model.py", source)).toMatchObject({
      status: "analyzed",
      units: [expect.objectContaining({ status: "ready" })]
    })
    expect(inspectGraphFile("model.py", source)!.declarations.get("Model")!.artifact.source).toBe(source.trimEnd())
  })
  it.effect("schema mutations are attributed and omitted without admitting shipped provider input", () =>
    Effect.gen(function* () {
      for (const statement of [
        '__annotations__["value"] = Foreign',
        'del __annotations__["value"]',
        "__annotations__ = Foreign",
        "other.value = Foreign",
        "value, other = Foreign",
        "assert configure()",
        "raise Foreign"
      ]) {
        const root = yield* Effect.promise(makeGitFixture)
        const source = `from remote import Foreign\nclass Model:\n    value: str\n    ${statement}\nclass Good:\n    id: str\n`
        yield* Effect.promise(() => put(root, "model.py", source))
        const omissions: string[] = []
        const added = yield* prepare(addEvent(root, ["model.py"]), (_path, name) => omissions.push(name))
        const ready = added.outcomes.filter((outcome) => outcome.status === "ready")
        expect(ready.map((outcome) => outcome.prepared.input.declaration.name)).toEqual(["Good"])
        expect(ready[0]!.prepared.input.rules.map((rule) => rule.id).sort()).toEqual([
          "absence_confusion",
          "bare_domain_value",
          "meaningless_combinations"
        ])
        expect(preparedProviderInput(ready[0]!.prepared)?.artifact.name).toBe("Good")
        expect(omissions).toEqual(["Model"])
        omissions.length = 0
        const updated = yield* prepare(updateEvent(root, "model.py", [`    ${statement}`]), (_path, name) =>
          omissions.push(name)
        )
        expect(updated.outcomes.filter((outcome) => outcome.status === "ready")).toHaveLength(0)
        expect(omissions).toEqual(["Model"])
      }
    })
  )
  it("Literal signed operands require actual integers rather than executable behavior", () => {
    for (const value of ["-make_code()", "+Foreign", "~1", 'f"{make_code()}"'])
      expect(
        analyzeTypeFile(
          "model.py",
          `from typing import Literal, TypeAlias\nfrom external import make_code, Foreign\nCode: TypeAlias = Literal[${value}]\nclass Good:\n    id: str\n`
        )
      ).toMatchObject({
        status: "analyzed",
        units: [expect.objectContaining({ status: "unsupported" }), expect.objectContaining({ status: "ready" })]
      })
    expect(
      analyzeTypeFile("model.py", "from typing import Literal, TypeAlias\nCode: TypeAlias = Literal[-1, +0xFF]\n")
    ).toMatchObject({ status: "analyzed", units: [expect.objectContaining({ status: "ready" })] })
  })
  it("interpolated defaults remain opaque executable behavior", () => {
    expect(
      analyzeTypeFile("model.py", 'class Model:\n    value: str = f"{helper()}"\nclass Good:\n    id: str\n')
    ).toMatchObject({
      status: "analyzed",
      units: [expect.objectContaining({ status: "unsupported" }), expect.objectContaining({ status: "ready" })]
    })
  })
  it("does not recognize shadowed markers or infer fields from methods", () => {
    for (const source of [
      "from dataclasses import dataclass\ndataclass = helper\n@dataclass\nclass Empty:\n    pass",
      "from pydantic import BaseModel\nBaseModel = helper\nclass Empty(BaseModel):\n    pass",
      "class Empty:\n    def f(self):\n        self.value = 1",
      "class Empty:\n    target.value: str"
    ])
      expect(inspectGraphFile("model.py", source)).toBeUndefined()
  })
})

describe("standard Python evidence identities", () => {
  it("resolves static imports beside unrelated executable initialization", () => {
    const source = `from support import Item
value = initialize()
class Bootstrap:
    config = Settings()
class Record:
    item: Item
`
    expect(inspectGraphFile("model.py", source)?.imports.get("Item")).toEqual({ path: "support", name: "Item" })
    expect(inspectGraphFile("model.py", source)?.declarations.get("Record")?.references).toContainEqual({
      kind: "named",
      name: "Item"
    })
  })
  it("retains source enum members and generic arguments with ordinary logging initialization", () => {
    const source = `import logging
from enum import StrEnum
from collections.abc import Mapping
from typing import TypeVar, Generic, Literal, TypeAlias
logger = logging.getLogger(__name__)
class Phase(StrEnum):
    READY = "ready"
Choice = Literal["first", "second"]
T = TypeVar("T", bound=Phase)
NonEmpty: TypeAlias = tuple[T, *tuple[T, ...]]
class Envelope(Generic[T]):
    phase: T
    choices: Mapping[str, tuple[Choice, ...]]
`
    const facts = inspectGraphFile("model.py", source)!
    expect(facts.declarations.has("Phase")).toBe(true)
    expect(facts.declarations.has("Choice")).toBe(true)
    expect(facts.declarations.has("T")).toBe(true)
    expect(facts.declarations.get("NonEmpty")?.references).toEqual([{ kind: "named", name: "T" }])
    expect(facts.declarations.get("Envelope")?.references.filter((ref) => ref.kind === "unsupported")).toEqual([])
    expect(facts.declarations.get("Phase")?.artifact.source).toContain('READY = "ready"')
  })
})

describe("Python model methods", () => {
  it.effect("delivers canonical constructor bindings for aliases in exact supporting source", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      for (const constructor of ["NewType", "N"]) {
        const source = `from typing import NewType${constructor === "N" ? " as N" : ""}
Key = ${constructor}("Key", str)
class Model:
    key: Key
`
        yield* Effect.promise(() => put(root, "model.py", source))
        const prepared = yield* prepare(addEvent(root, ["model.py"]))
        const selected = prepared.outcomes.find(
          (outcome) => outcome.status === "ready" && outcome.prepared.input.declaration.name === "Model"
        )
        if (selected?.status !== "ready") throw new Error("expected selected model")
        const input = preparedProviderInput(selected.prepared)!
        const key = input.evidence.nodes.find((node) => node.name === "Key")!
        expect(key.source).toBe(`Key = ${constructor}("Key", str)`)
        expect(key.bindings).toEqual([{ local: constructor, qualified: "typing.NewType" }])
      }
    })
  )
  it("resolves symbolic defaults through their unshadowed declaration owner", () => {
    const prefix = 'from enum import StrEnum\nclass Status(StrEnum):\n    READY = "ready"\n'
    const valid = inspectGraphFile("model.py", prefix + "class Model:\n    value: Status = Status.READY\n")!
    expect(valid.declarations.get("Model")?.references).toEqual([{ kind: "named", name: "Status" }])
    const shadowed = inspectGraphFile(
      "model.py",
      prefix + "class Model:\n    Status = 1\n    value: int = Status.READY\n"
    )!
    expect(shadowed.declarations.get("Model")?.references).toContainEqual({ kind: "unsupported", name: "binding" })
    expect(shadowed.declarations.get("Model")?.references).not.toContainEqual({ kind: "named", name: "Status" })
  })
  it("retains builtin-decorated methods without inventing computed fields", () => {
    for (const decorator of ["property", "classmethod", "staticmethod"]) {
      const source = `class Record:
    value: str
    @${decorator}
    def computed(self):
        return dynamic()
`
      const facts = inspectGraphFile("model.py", source)!
      expect(facts.declarations.get("Record")?.references).toEqual([])
      expect(facts.declarations.get("Record")?.artifact.source).toContain("return dynamic()")
      const shadowed = inspectGraphFile(
        "model.py",
        `property = custom
${source.replace(`@${decorator}`, "@property")}`
      )!
      expect(shadowed.declarations.get("Record")?.references).toContainEqual({ kind: "unsupported", name: "behavior" })
    }
  })
})

describe("Python canonical supporting type identities", () => {
  it("recognizes NamedTuple bases and StrictStr annotations without project declarations", () => {
    const source = `from typing import NamedTuple as TupleBase
from pydantic import StrictStr as Text
class Entry(TupleBase):
    value: Text
`
    const facts = inspectGraphFile("model.py", source)!
    expect(facts.declarations.get("Entry")?.references).toEqual([])
    const shadowed = inspectGraphFile("model.py", source.replace("class Entry", "Text = custom\nclass Entry"))!
    expect(shadowed.declarations.get("Entry")?.references).not.toEqual([])
  })
})

describe("Python descriptor value context", () => {
  it.effect("keeps imported literal values separate from type annotations", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      yield* Effect.promise(() => put(root, "names.py", 'LABEL = "external"\n'))
      const prefix = "from pydantic import BaseModel, Field, StrictStr\nfrom names import LABEL\n"
      const valid = prefix + "class Model(BaseModel):\n    y: int = Field(alias=LABEL)\n"
      yield* Effect.promise(() => put(root, "model.py", valid))
      const prepared = yield* prepare(addEvent(root, ["model.py"]))
      const model = prepared.outcomes.find(
        (outcome) => outcome.status === "ready" && outcome.prepared.input.declaration.name === "Model"
      )
      expect(model?.status).toBe("ready")
      if (model?.status === "ready")
        expect(preparedProviderInput(model.prepared)?.evidence.nodes).toContainEqual(
          expect.objectContaining({ kind: "constant-group", name: "LABEL", source: 'LABEL = "external"' })
        )
      for (const source of [
        prefix + "class Model(BaseModel):\n    x: LABEL\n    y: int = Field(alias=LABEL)\n",
        valid.replace("alias=LABEL", "alias=str"),
        valid.replace("alias=LABEL", "alias=StrictStr"),
        valid.replace("    y:", "    LABEL = custom\n    y:")
      ]) {
        yield* Effect.promise(() => put(root, "model.py", source))
        expect(
          (yield* prepare(addEvent(root, ["model.py"]))).outcomes.some(
            (outcome) => outcome.status === "ready" && outcome.prepared.input.declaration.name === "Model"
          )
        ).toBe(false)
      }
    })
  )

  it.effect("retains a literal alias as supporting value source without creating a constant root", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      const source = `from typing import Annotated, Final
from pydantic import BaseModel, Field, StrictStr, BeforeValidator
ALIAS: Final = "external_name"
def clean(value):
    return value
Text = Annotated[StrictStr, BeforeValidator(clean)]
class Model(BaseModel):
    value: Text = Field(alias=ALIAS)
`
      yield* Effect.promise(() => put(root, "model.py", source))
      const result = yield* prepare(addEvent(root, ["model.py"]))
      const ready = result.outcomes.filter((outcome) => outcome.status === "ready")
      const model = ready.find((outcome) => outcome.prepared.input.declaration.name === "Model")
      expect(model).toBeDefined()
      const input = preparedProviderInput(model!.prepared)!
      expect(input.evidence.nodes).toContainEqual(
        expect.objectContaining({ kind: "constant-group", name: "ALIAS", source: 'ALIAS: Final = "external_name"' })
      )
      expect(ready.some((outcome) => outcome.prepared.input.declaration.name === "ALIAS")).toBe(false)
      yield* Effect.promise(() =>
        put(root, "model.py", source.replace('ALIAS: Final = "external_name"', "ALIAS = dynamic()"))
      )
      expect(
        (yield* prepare(addEvent(root, ["model.py"]))).outcomes.some(
          (outcome) => outcome.status === "ready" && outcome.prepared.input.declaration.name === "Model"
        )
      ).toBe(false)
    })
  )
})

describe("Python observed same-file usage", () => {
  it("retains exact typed union reads and constructor functions without function roots", () => {
    const source = `class Record:
    value: str
class Other:
    value: str
Both = Record | Other
Alias = Both | None
def consume(renamed: Alias):
    return renamed.value

def construct():
    return Record()
`
    const file = inspectGraphFile("sample.py", source)!
    const contexts = file.declarations.get("Record")!.artifact.usageContexts!
    expect(contexts).toEqual([
      { source: "def consume(renamed: Alias):\n    return renamed.value", startLine: 7, endLine: 8 },
      { source: "def construct():\n    return Record()", startLine: 10, endLine: 11 }
    ])
    expect(file.declarations.has("consume")).toBe(false)
    expect(file.declarations.has("construct")).toBe(false)
  })

  it("does not infer uses through reassignment, nested bodies or a shadowed constructor", () => {
    const source = `class Record:
    value: str
def rebound(item: Record):
    item = other
    return item.value
def nested(item: Record):
    def inner():
        return item.value
def shadowed():
    Record = other
    return Record()
`
    expect(inspectGraphFile("sample.py", source)!.declarations.get("Record")!.artifact.usageContexts).toBeUndefined()
  })

  it("keeps the first four complete excerpts and skips oversized functions intact", () => {
    const small = Array.from(
      { length: 6 },
      (_, index) => `def read${index}(item: Record):\n    return item.value\n`
    ).join("\n")
    const huge = `def oversized(item: Record):\n    text = "${"x".repeat(4200)}"\n    return item.value\n`
    const source = `class Record:\n    value: str\n${huge}\n${small}`
    const contexts = inspectGraphFile("sample.py", source)!.declarations.get("Record")!.artifact.usageContexts!
    expect(contexts).toHaveLength(4)
    expect(contexts[0]!.source).toBe("def read0(item: Record):\n    return item.value")
    expect(contexts.every((context) => source.includes(context.source))).toBe(true)
  })
})

describe("Python usage linkage boundaries", () => {
  it("refuses parameter and generic binder shadowing and non-union expressions", () => {
    for (const extra of [
      "def consume(Record):\n    return Record()\n",
      "def consume[Record](value: Record):\n    return value.value\n",
      "Alias = (Record | Other) + Record\ndef consume(value: Alias):\n    return value.value\n"
    ]) {
      const source = `class Record:\n    value: str\nclass Other:\n    value: str\n${extra}`
      expect(inspectGraphFile("sample.py", source)?.declarations.get("Record")?.artifact.usageContexts).toBeUndefined()
    }
  })

  it("bounds repeated alias expansion without refusing the class declaration", () => {
    const aliases = Array.from(
      { length: 8 },
      (_, index) =>
        `A${index} = ${Array.from({ length: 16 }, () => (index === 0 ? "Record" : `A${index - 1}`)).join(" | ")}`
    ).join("\n")
    const source = `class Record:\n    value: str\n${aliases}\ndef consume(value: A7):\n    return value.value\n`
    const record = inspectGraphFile("sample.py", source)?.declarations.get("Record")
    expect(record).toBeDefined()
    expect(record!.artifact.usageContexts).toBeUndefined()
  })
})
