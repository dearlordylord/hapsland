import { CLI_NAME } from "@hapsland/runtime-environment/runtime/cli-names"
import {
  CUSTOM_RULE_EXAMPLE_ID,
  CUSTOM_RULE_EXAMPLE_PATH,
  ruleCommandReference,
  type RuleAction
} from "@hapsland/administration/rules/cli-definition"
import {
  RULE_SCHEMA_VERSION,
  DEFAULT_RULE_THRESHOLD,
  decodeRuleDocument
} from "@hapsland/review-definition/rules/schema"
import { TYPE_CAPABILITIES } from "@hapsland/review-definition/rules/targets"

/** One executable authoring example; generated Markdown is its presentation. */
export const authoringRuleExample = {
  version: RULE_SCHEMA_VERSION,
  id: CUSTOM_RULE_EXAMPLE_ID,
  title: "No primitive obsession",
  question:
    "Does any primitive-valued position declared in the reviewed artifact have an established domain meaning that its static type does not distinguish? Resolve static types first, then assess the meaning of each unprotected position.",
  criteria: {
    true: "Report if a position declared by the reviewed artifact has both (1) a bare primitive static type, including a transparent alias or a primitive inside an optional or container, and (2) a specific semantic role established by its declaration, documentation, or use. Names in context can establish what a value denotes; an explicit restriction, validation, substitution warning, second field, or demonstrated bug is unnecessary. A value that denotes a particular concept is not unrestricted merely because its annotation accepts every string or number. Assess each position independently: nominal protection elsewhere does not protect this position. Storage, persistence, serialization, and transport do not erase semantic meaning. A declaration that says what the value denotes establishes meaning even without additional constraints. This includes quantities of a particular thing: arithmetic and range checks do not represent that distinction in the static type. Optionality and container membership do not weaken this evidence. Observed usage contexts can establish the role directly when code consumes a value as an established concept. Distinguish that from code which interprets text to produce a separate structured result: decisions inside that interpretation establish the result meaning, not a domain contract on the input. Evaluate the actual operation together with the declaration; do not infer an established input meaning merely from branching on text.",
    false:
      "First resolve the declared type of each reviewed position. A nominal type, including Python typing.NewType imported directly or under an alias, represents the distinction and is protected even when its runtime base is primitive. Do not unwrap a nominal type into a bare primitive or require its constructor to enforce provenance or validation. Transparent aliases alone provide no protection. Report nothing if all reviewed positions are protected, structured types, or genuinely unrestricted primitives. An explicit contract allowing arbitrary text or numbers overrides suggestive names. Supporting definitions establish type meaning only: their own fields are not reviewed positions. A reference to a structured supporting type is not a bare primitive. No universal requirement to wrap primitives applies. Distinguish a value already interpreted as a domain concept from uninterpreted input text awaiting parsing. If supporting definitions establish that a position accepts raw text for a later parser, its contract is textual input, not the parser output concept; a name describing the source does not alone change that contract. This is a semantic distinction, not an exemption for storage or transport. Apply the parsing distinction at the reviewed position: passing a raw textual value into a function that interprets it does not make the input the interpreted result. A containing record may combine such raw input with already parsed structured values; neither the structured values nor the parser result make the raw input a separate finding. Trace the observed operation to decide whether it interprets raw input or consumes an already interpreted value."
  },
  message: "Give distinct domain concepts distinct types so their values cannot be accidentally interchanged.",
  threshold: DEFAULT_RULE_THRESHOLD,
  inputs: [{ languages: ["typescript"], kind: "type", requires: [...TYPE_CAPABILITIES] }]
}

export const authoringSourcePath = "src/primitive-obsession-examples.ts"
export const authoringSourceExample = `export type LooseOrder = {
  customerId: string
  orderId: string
}

export type CustomerId = { readonly kind: "customer-id"; readonly value: string }
export type OrderId = { readonly kind: "order-id"; readonly value: string }

export type Order = {
  customerId: CustomerId
  orderId: OrderId
}`

const commands = ruleCommandReference()
export const ruleExampleCommand = (action: RuleAction, argumentsText = ""): string => {
  const command = commands.find((command) => command.name === action)
  if (command === undefined) throw new Error(`missing rule example command: ${action}`)
  return `${CLI_NAME} rules ${command.name}${argumentsText === "" ? "" : ` ${argumentsText}`}`
}
const lineContaining = (text: string): number => {
  const matches = authoringSourceExample.split("\n").flatMap((line, index) => (line === text ? [index + 1] : []))
  if (matches.length !== 1) throw new Error("expected one authoring example selection line")
  return matches[0]!
}
export const authoringSelections = [
  { declaration: "LooseOrder", line: lineContaining("  customerId: string") },
  { declaration: "Order", line: lineContaining("  customerId: CustomerId") }
] as const
const fenced = (language: string, text: string): string => `\`\`\`${language}\n${text}\n\`\`\``
export const authoringCheckCommands = authoringSelections.map(({ line }) =>
  ruleExampleCommand("check", `--path ${authoringSourcePath} --line ${line} --id ${CUSTOM_RULE_EXAMPLE_ID}`)
)
const authoringCommands = {
  create: ruleExampleCommand("create", `--id ${CUSTOM_RULE_EXAMPLE_ID} --scope project`),
  disable: ruleExampleCommand("disable", `--id ${CUSTOM_RULE_EXAMPLE_ID} --scope project`),
  show: ruleExampleCommand("show", `--id ${CUSTOM_RULE_EXAMPLE_ID}`),
  connect: ruleExampleCommand("connect", `--path ${CUSTOM_RULE_EXAMPLE_PATH} --scope project`),
  enable: ruleExampleCommand("enable", `--id ${CUSTOM_RULE_EXAMPLE_ID} --scope project`),
  explain: ruleExampleCommand("explain", `--id ${CUSTOM_RULE_EXAMPLE_ID} --path ${authoringSourcePath}`)
}
export const authoringCommandExamples = [...Object.values(authoringCommands), ...authoringCheckCommands]

export const authoringExampleFacts = () => {
  decodeRuleDocument(authoringRuleExample, "generated authoring example")
  return [
    {
      name: "authoring-create",
      text: fenced("sh", [authoringCommands.create, authoringCommands.disable, authoringCommands.show].join("\n"))
    },
    { name: "authoring-rule", text: fenced("json", JSON.stringify(authoringRuleExample, null, 2)) },
    { name: "authoring-connect", text: fenced("sh", authoringCommands.connect) },
    {
      name: "authoring-enable",
      text: fenced("sh", [authoringCommands.enable, authoringCommands.show, authoringCommands.explain].join("\n"))
    },
    {
      name: "authoring-source",
      text: `**5. Test a violation and an acceptable case.** Create \`${authoringSourcePath}\` with a loose domain type and a version using distinct ID types:\n\n${fenced("ts", authoringSourceExample)}`
    },
    { name: "authoring-check", text: fenced("sh", authoringCheckCommands.join("\n")) }
  ].map((fact) => ({ ...fact, path: fact.name === "authoring-connect" ? "docs/rules.md" : "docs/write-first-rule.md" }))
}
