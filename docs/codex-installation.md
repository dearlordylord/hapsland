# Codex installation lifecycle

**Purpose:** Explain Codex CLI registration, setup, updates, and removal.
**Audience:** End users of the named agent runtime; contributors maintaining its integration.
**Status:** Maintained installation guidance.
**Authority:** Operational guidance for implemented lifecycle operations; exact compatibility claims are limited to the evidence cited below.
**Expected use:** Configure a selected client profile and diagnose ownership or readiness problems.
**Lifecycle:** Update with installer or onboarding changes; review when host versions accepted by the adapter, runtime profiles, or trust behavior change.

## Guided setup and updates

`hapsland setup` opens a checkbox selector for Claude Code, Codex CLI, and Pi. Installed clients are checked by default. Choose the clients to set up; unchecking a client preserves its installation. Each selected client gets its own preview and confirmation. The named commands below bypass selection. `hapsland update` updates every registered Claude/Codex/Pi client with one target and one confirmation of the previewed changes; `hapsland update codex` limits the operation to this client.

After acquiring a verified package through the [installation lanes](installation-workflows.md):

```sh
hapsland setup codex
```

Setup previews selected owned integration changes, asks before installation, offers masked entry for a
missing Jev key, and reports offline readiness. Guided setup then offers a separately confirmed Jev key check using a built-in greeting, without project code; declining sends no request. Finish
current client work, restart the client, and complete its native trust prompts.
The default registration is user-wide: [file settings](configuration.md) control
which repositories and files can be reviewed.

For a fixed checkout snapshot, use
`mise exec bun@1.3.14 -- npm run dev-install -- --host=codex`.
Rerun the same command after source changes: it rebuilds and activates the new
snapshot through guided setup. `--update` optionally selects the dedicated
update flow; it is not required for repeated installation. See the
[personal development workflow](installation-workflows.md#personal-development-on-your-own-clients).

Update this integration separately:

```sh
hapsland update codex
```

Use `--channel=next` to select a published candidate. Updates stage or reuse a
verified package, preview selected integration changes, and ask before applying them. Public
lifecycle commands then follow the active package.

If setup or review is not working, diagnose it without changing files:

```sh
hapsland doctor codex
```

Its `hook-definitions` check compares the installed Hapsland hooks with the ones
`hapsland update codex` would install, keeping the Codex version recorded in them. A package upgrade
behind the stable hook launcher can leave older hooks in place, and those hooks
cannot register edits for review. The check then reports `missing` and names the
affected events. Run `hapsland update codex` and restart Codex. Until then, an
older hook without the `--host-timeout-ms` flag does no work. The hooks before
and after each edit add a notice to the agent's context that asks you to run
`hapsland update`.

Run recovery or removal only for the action you intend:

| Command | Action |
| --- | --- |
| `hapsland repair codex` | Restore missing owned integration resources or resume an interrupted operation with a resumable journal. |
| `hapsland reinstall codex` | Replace damaged marked Hapsland handlers while preserving user settings and credentials. |
| `hapsland uninstall codex` | Preview and remove this integration. |

See [recovery and removal](installation-workflows.md#disablement-removal-and-recovery)
for ownership conflicts and interrupted operations. Omitting the client name
checks or acts on every registered Claude/Codex profile; setup opens the selector.

## Optional MCP and companion skill

Choose the integration in the selected user profile:

```sh
hapsland setup codex --integrations=mcp
hapsland setup codex --integrations=both
hapsland setup codex --integrations=hooks
```

`mcp` installs the bundled stdio server and the single canonical
`hapsland-rule-authoring` skill independently of hooks. `both` installs both
integrations. Existing callers that omit the choice keep their recorded
selection; a new profile defaults to hooks. Changing an existing selection is
included in the approval preview, including removal of previously owned hooks
or MCP resources. Pi does not support this MCP selection.

Registration uses `[mcp_servers.hapsland]` in the selected Codex home's
`config.toml`, launching the retained package's `hapsland mcp` command. The
companion skill is copied to `skills/hapsland-rule-authoring/SKILL.md` in that
same home. `--codex-home` selects the destination; start Codex with that profile
separately. Installation creates no project-local MCP configuration.

Every `derive_rule` and `check_rules` call supplies an absolute `repository` and
returns the resolved Git working-tree root. Inspection and preview make no
classifier requests. Checks use the configured backend, file policy and
credentials and may incur charges. The skill obtains approval of the exact
validated proposal before saving a rule; tool permission is not that approval.

The owned registration forwards `REVIEW_USER_CONFIG_PATH` by name using Codex's
[`env_vars` allowlist](https://learn.chatgpt.com/docs/extend/mcp#stdio-servers).
Its value is read from the Codex process environment when the MCP child starts;
the installer does not save that value in the registration. This preserves the
selected user configuration's privacy exclusions, backend settings and Personal
rule destinations. Start Codex with that selector when using a custom profile.

Codex filters other environment variables. An environment-only review credential
may therefore be unavailable in the MCP child. Explicitly configure the needed
credential name in Codex's host environment allowlist, or use Hapsland's eligible
[key files or native credential store](installation-workflows.md#credentials-and-login).
Hapsland does not automatically forward provider keys or store their values in
MCP configuration. A missing credential produces an unavailable check, not a
clear result. Host tool permission still does not approve saving a rule.

Update and repair preserve the recorded integration selection. They can restore
missing owned registrations or skill files. Unrelated MCP servers and settings
are preserved. A modified owned server entry, modified skill or unowned name
collision produces a conflict; ordinary update or removal does not overwrite
it. Removal deletes only the owned registration and unchanged skill, leaving
rule files and credentials intact.

After installation or changed server/skill resources, finish current work and
restart the selected Codex profile to reconnect MCP and refresh skills. This is
separate from native hook trust when hooks are selected. Disposable-profile
probes on Codex CLI 0.171.0 established user-profile registration and skill
lookup; deterministic lifecycle fixtures establish preservation mechanics.
These observations do not establish human approval, classifier quality or
support for other versions/platforms. Integrated installed-host qualification
is recorded separately.

## Lifecycle automation

For source languages and limitations, see the
[language table](../README.md#languages-and-limits).

For a person using a normal Codex profile, start with the
[installation lanes](installation-workflows.md) and `hapsland setup codex` after the
registry release. The JSON operations below remain the versioned automation
interface. `hapsland` is the product command; Jev is the external backend.

After installation, diagnose the selected host and repository without mutation or a
provider call:

```sh
printf '%s' '{"version":1,"operation":"doctor","cwd":"/worktree","codexHome":"/home/user/.codex"}' \
  | hapsland --doctor
```

Treat `unknown` host trust or credential accessibility as an explicit state and follow
the single action reported for that stage. Doctor never prompts, launches or repairs the
resident, changes Codex configuration, or calls Jev.

The packaged `hapsland` CLI exposes versioned, noninteractive JSON operations for the
Codex CLI lifecycle-hook contract with Bun 1.3.14 on Linux arm64 and macOS arm64.
Compilation and installed execution evidence are recorded separately in the compatibility guide.
Its public commands select the matching platform's standalone Bun executable.
They run without Node or Bun on PATH.
The archive carries prebuilt native helpers and parser bindings for each declared profile. Installation does not run
the product's lifecycle scripts or require a compiler; `npm install --ignore-scripts=true` is a
valid installation path. Release assembly uses the helper sources and platform build hosts. If a helper
is missing or cannot start, setup and doctor report recovery instead of claiming credential
readiness.
Release assembly builds and probes the native helpers and parser bindings on each declared
platform. The resulting `native/prebuilt/linux-arm64` and `native/prebuilt/darwin-arm64` trees are
combined before running `npm run pack:release`, which rejects missing or wrong-architecture
artifacts. The release archive is then tested with install scripts disabled on both platforms.
Codex CLI has a retained authenticated macOS arm64 host run through a controlled offline
backend. The real Jev first-review milestone was observed with Codex CLI on Linux arm64;
this historical run does not expand the current runtime and platform support profile.
The direct-event capture envelope remains narrower where documented. Every lifecycle automation request is supplied on
stdin and every result is a single version-1 JSON object on stdout.
Exit code 0 covers successful previews, completed operations, and idempotent no-ops. Code 2 is
an invalid request, 3 is an unsupported host, 4 is a configuration/digest conflict, and 5 is
journaled partial completion that requires recovery. Code 6 means setup needs user action;
standalone credential-store failures also use code 6.

Guided login defaults to the user plaintext credential file and offers project-local or
native saving as explicit alternatives; see the generated [credential policy](installation-workflows.md#credentials-and-login).
When native storage is selected, Linux uses the session's persistent Secret Service
collection and macOS uses the owned generic password in the selected default Keychain.
It does not search, replace, or delete a matching item from another Keychain.
Interactive login reads from one scoped controlling-terminal session with hidden input.
Automation must opt into stdin explicitly; credential values are never accepted as arguments.

```sh
hapsland --login
printf '%s\n' "$TYPESAFE_API_KEY" | hapsland --login --credential-stdin
hapsland --logout
```

Login does not contact Jev. A definitively failed or cancelled replacement preserves the prior item.
If the helper loses its transport or deadline after Secret Service may have committed, login reports
`indeterminate`, suspends saved-key use, and requires an explicit login or logout recovery instead of
claiming that either value won. Background
hooks and the resident never request native-store interaction: Linux lookup omits the Secret
Service unlock flag, and macOS lookup suppresses Keychain UI. Lookup runs in a disposable helper
process with a 750 ms deadline. Missing, locked, unavailable, timed-out,
invalid and administratively suspended states are reported without the value by
`--inspect-credentials` and status output. Unlock the login keyring in the desktop session and retry
login when Linux storage is locked; start a Secret Service provider for that user session when
unavailable. On macOS, unlock or authorize the selected default Keychain from an explicit login.

Setup and hooks share key lookup: explicit process environment, repository `.env.local`,
repository `.env`, then the user Hapsland configuration directory’s `.env`; see
[credential lookup](installation-workflows.md#credentials-and-login).
These sources take precedence over the native saved item. Selecting
`credentialEnvVar` in user or project configuration is an explicit environment/file choice;
missing, empty or invalid selected values do not fall back to the saved default. Replacement and
logout advance a nonsecret generation file. Resident work captured under an older generation is
dropped before a provider call. Logout deletes only the owned credential item.
If deletion fails, saved-key use is suspended until a later successful login or logout. Logout
reports when `TYPESAFE_API_KEY` remains active and cannot recall a request already sent to Jev.

Installation writes the adapter hook and an ownership record into the selected Codex home.
Once the installed runtime runs with Jev credentials, effective file settings select
otherwise eligible files by default. User exclusions can narrow the set or turn review off.
Installation requires the digest returned by its preview.
The install preview's `proposal.ownedChanges` identifies the exact runtime executable,
entrypoint, Node/platform/architecture, feature key, hook event, matcher, command, timeout, and
ownership-record path. It does not echo unrelated configuration values.

## Primary setup flow

`--setup` composes installation, credential selection, file-settings inspection, execution-context
diagnosis, and native-trust handoff without calling Jev. Start with no approval digests. A headless
request returns `needs-user-action` with at most four ordered actions and exits 6. The installation
action contains the exact proposal digest needed for the next request:

```sh
printf '%s\n' '{"version":1,"operation":"setup","host":"codex","scope":{"cwd":"/absolute/repository","review":"enabled"},"credential":"environment","codexHome":"/absolute/codex-home"}' \
  | hapsland --setup

printf '%s\n' '{"version":1,"operation":"setup","host":"codex","scope":{"cwd":"/absolute/repository","review":"enabled"},"credential":"environment","codexHome":"/absolute/codex-home","installProposalDigest":"<install-digest>"}' \
  | TYPESAFE_API_KEY=... hapsland --setup
```

Do not substitute a digest from another preview. If installation stops after a write, setup reports
`partial`, exits 5, and returns `resume-installation` with the original digest. Repeat the same
request and digest; recovery revalidates completed state before continuing. Repeating completed
setup is idempotent and does not duplicate the owned hook.

For a saved credential, set `credential` to `saved` and `interactive` to `true`. Setup reads the
credential through the same masked `/dev/tty` path as `--login`; it never echoes the value. A
headless caller instead performs `--login --credential-stdin` explicitly, then reruns setup. Setup
does not claim native trust is complete: restart Codex normally after current work and accept its
native repository and exact hook-definition review when prompted.

To finish setup while keeping review off, set user `excludes` to `["**/*"]`, then
set `scope.review` to `disabled` and `credential` to `skip`. Setup checks that
user-owned exclusion and reports execution context as unknown. It leaves old
grant files untouched.

The lower-level operations below remain available for diagnosis and explicit lifecycle control.

```sh
printf '%s\n' '{"version":1,"operation":"install-preview","codexHome":"/absolute/codex-home"}' \
  | hapsland --install-preview

printf '%s\n' '{"version":1,"operation":"install","codexHome":"/absolute/codex-home","proposalDigest":"<preview-digest>"}' \
  | hapsland --install

printf '%s\n' '{"version":1,"operation":"uninstall","codexHome":"/absolute/codex-home"}' \
  | hapsland --uninstall
```

Updates are explicit and run from the target local package. They never poll for releases or
emit an update-available notice. Preview compares the installed package/runtime and owned hook
with the target package, then apply the returned digest:

```sh
printf '%s\n' '{"version":1,"operation":"update-preview","codexHome":"/absolute/codex-home"}' \
  | /path/to/target/hapsland --update-preview

printf '%s\n' '{"version":1,"operation":"update","codexHome":"/absolute/codex-home","proposalDigest":"<preview-digest>"}' \
  | /path/to/target/hapsland --update
```

The preview names both package versions, runtime and entrypoint paths, resident protocol, the
new owned hook, and the exact files that would change. Update accepts only a compatible resident
protocol and requires the target package to contain a nonempty package version plus valid,
versioned runtime metadata; missing or malformed metadata is rejected before any mutation.
Update changes the ownership record and owned hook groups and can restore a missing hooks-feature entry. Old grant files,
credentials, user rules, independent hooks, current source work and running resident processes
remain untouched. A changed hook reports that Codex must be restarted after current work finishes
and that native hook trust may need renewal; the updater does not edit trust state or stop a
process. A repeated update returns `already-current`.

The ownership-record write precedes the hook replacement, so a failure after the first update
step leaves the previous hook working. Every `partial` update result includes a structured
`recovery.command` with the original digest. Rerun that exact request from the same target package.
Recovery binds the exact target package version, executable, argument vector, and resident protocol.
It treats the journal as untrusted input: the operation reproduces every recorded transformation
from its recorded original content and cross-checks the before, after, and proposal digests before
continuing. Completed and pending files are then validated against current state, preserving
concurrent user edits rather than restoring an old whole-file snapshot. A later uninstall uses
the updated fingerprint normally.

The first uninstall call is a preview. Repeat it with its `proposalDigest` to remove only the
owned hook and ownership record. Uninstall preserves old grant files, credentials, user rules,
unrelated hooks, native trust records, and settings required by remaining hooks. Set user
`excludes` to `["**/*"]` when future review dispatch must stop.
Requests already sent to Jev cannot be recalled.

Before writing configuration, the installer executes a probe with a timeout through the selected
standalone executable and requires it to report Bun 1.3.14 on the declared arm64 platform. `/bin/true` or another merely
executable file is not accepted as the package command. The CLI, parser, and resident packaged commands
must all be executable regular files, and a declared Codex CLI version must be ready. The
installer validates `config.toml` and `hooks.json`, preserves object and array order, and
ordinary installation/update rejects malformed or unreadable files, duplicate owned markers, explicit hook disablement, and
locally changed owned entries. Missing recorded hooks can be restored by repair/update. Explicit
reinstall replaces marked handlers and unusable journals while preserving independent handlers
and current user settings. Explicit hook disablement remains authoritative. TOML edits locate parsed table/key spans, including quoted table
names, and ignore table-like text inside multiline strings; the resulting TOML and hooks semantic
state are parsed again before writing. It uses a 1.5-second configuration lock, digest-based
concurrent-change checks, atomic per-file replacement, and a versioned journal. The lock is a
persistent generation directory: each generation points to a unique immutable owner record, and
release or stale recovery marks that exact owner before a contender atomically creates the next
generation. The canonical lock directory is never removed during recovery. A generation whose
recorded process is dead can be reclaimed only after a stale-owner recovery interval; live, recent, or
malformed generations remain conflicts. After publishing a new owner, the installer retains at
most eight generations and removes only inactive unreferenced owner directories; a live contender's
unpublished owner directory is preserved. A `partial`
result includes the original proposal digest and completed-file count. Rerun the same operation
with that digest to resume. Recovery revalidates the runtime, journal targets, completed outputs,
pending prerequisites, preexisting `features.hooks = true` state, and generated configuration.
If another tool changed a completed or
pending file, recovery returns an actionable conflict and leaves the newer file untouched.
Recovery conflicts remain `partial` outcomes and report the original proposal digest, completed
and total file counts, completed step descriptions, and a next action; the journal stays
in place for an explicit retry.

Codex owns repository and hook trust. The installer does not edit trust records or use bypass
flags. Start Codex normally in the enabled repository and approve the native repository and hook
review prompts. Managed policy or an explicit `features.hooks = false` remains authoritative.
Uninstall removes an owned feature entry only when its recorded semantic fingerprint still
matches `features.hooks = true`; an explicitly false value produces a conflict and
is preserved.

## Optional first-review demo

Installation and local setup checks remain offline. Guided setup separately offers a
confirmed synthetic Jev key check; declining sends no request. The optional demo is a separate two-step operation and its
preview performs no Jev request. Preview creates a small disposable Git root containing only a
known synthetic `session.ts`, discloses that the input deliberately permits a logged-out session
with a user ID and a logged-in session without one, and does not tell Codex how to repair it.

```sh
printf '%s\n' '{"version":1,"operation":"demo","selection":"preview","codexHome":"/absolute/codex-home"}' \
  | hapsland --demo
```

The preview declares a 4,096-byte limit for the JSON-encoded provider input (declaration source
plus metadata), at most two provider calls, and a 180-second wall-clock limit. These bounds
limit source transmission and prevent an unattended run from growing indefinitely; they are
not a reason to avoid useful live validation. The preview returns a live-selection
digest for the exact disposable root. A matching confirmation is consumed atomically
before budget setup, so concurrent or replayed confirmations cannot start another live execution.

```sh
printf '%s\n' '{"version":1,"operation":"demo","selection":"live","demoId":"<id>","selectionDigest":"<selection-digest>","codexHome":"/absolute/codex-home"}' \
  | hapsland --demo
```

The demo uses the installed hook and queries the actual Codex version while retaining normal
repository and hook trust. It does not pass a trust-bypass or sandbox-bypass flag. Its result
reports host completion, finding submission, model reaction, independent invalid-state
validation, and follow-up review separately. Reaction requires evidence independently correlated
to a delivered finding. Follow-up completion requires a terminal clear, findings, or submitted
state after the validated repair. Generic host messages, file changes, validation success, and
event counts cannot establish either claim. When the host does not expose the required
instrumentation, both stages remain `unavailable` and the result is `inconclusive`. A model miss,
unavailable response, invalid repair, or exceeded budget is also `inconclusive`; it is never
replaced with a controlled backend.
Only counts, versions, timestamps and stage outcomes are returned. The provider response
and synthetic source are not retained. The disposable root is removed after every live
attempt. To abandon a preview without a Jev call, send `selection: "cancel"` with its `demoId`.

The preview reports fixture setup actions and time independently from live review latency. A live
run still requires an authenticated Codex profile, completed native trust, and a Jev credential
available to the real hook context.

For automation, `install-preview` and `install` accept `reinstall: true` with the same proposal-digest authorization. This explicitly replaces marked Hapsland entries and can replace damaged ownership metadata. See [recovery and removal](installation-workflows.md#disablement-removal-and-recovery) for journal recovery and the limits of safe reconstruction.

## Codex upgrades and installation eligibility

Installation does not use a version allowlist. A `codex --version` probe
with a timeout must identify a stable semantic version, and `codex features list` must
advertise the `hooks` capability. The enabled/disabled feature configuration,
owned hooks and native trust are checked separately; an upgrade does not bypass
those checks. Hook commands retain the observed version, while adapter and IPC
validation enforce the payload and identity contract.

`package-runtime.json` records `codex.testedVersions` as observation coverage,
not allowed versions. Earlier exact-version trials remain historical evidence;
accepting an installation on a newer version is not a claim of native repair,
all modes or all race cases having been tested there. If Codex changes a required
capability or payload, report that concrete incompatibility rather than rejecting
it solely because its version number changed.
