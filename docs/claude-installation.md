# Set up Hapsland for Claude Code

**Purpose:** Explain Claude Code hooks, conversational rule authoring, registration, updates, and removal.
**Audience:** End users of Claude Code; rule authors; contributors maintaining its integration.
**Status:** Maintained installation guidance.
**Authority:** Operational guidance for implemented lifecycle operations; exact compatibility claims are limited to the evidence cited below.
**Expected use:** Install, update, troubleshoot, or remove the Claude Code integration.
**Lifecycle:** Update with installer or onboarding changes; review when host versions accepted by the adapter, runtime profiles, or trust behavior change.

## Guided setup and updates

Start with a verified package from the [installation guide](installation-workflows.md), then run:

```sh
hapsland setup claude
```

Setup previews the selected integration and asks before installing it. If you need a
Jev key, you can enter it without displaying it in the terminal. Setup also
offers to check the key with a built-in greeting that contains no project code;
it asks before sending the request.

When setup finishes, finish your current Claude Code session, restart Claude
Code, and approve its trust prompts. The integration is installed for your user
account. Use [file settings](configuration.md) to choose which repositories and
files Hapsland reviews.

To set up several agents at once, run `hapsland setup`. Installed agents start
checked in the selector; unchecking one leaves its installation alone. Each
selected agent gets a separate preview and confirmation.

For a fixed checkout snapshot, use
`mise exec bun@1.3.14 -- npm run dev-install -- --host=claude`.
Rerun the same command after source changes: it rebuilds and activates the new
snapshot through guided setup. `--update` optionally selects the dedicated
update flow; it is not required for repeated installation. See the
[personal development workflow](installation-workflows.md#personal-development-on-your-own-clients).

To update the Claude Code integration:

```sh
hapsland update claude
```

Updates show the proposed hook changes and ask before applying them. Add
`--channel=next` to try a published candidate. Run `hapsland update` without an
agent name to update all registered agents with one preview and confirmation.

If setup or review is not working, diagnose it without changing files:

```sh
hapsland doctor claude
```

Run it from the project where review is not working. Its `hook-scope` check reads
`.claude/settings.json` in that directory, `.claude/settings.local.json` there and
at the main checkout root, the selected profile's `settings.json`, and the
platform's `managed-settings.json` with its `managed-settings.d/` files. It
reports `conflict`, with the file and key, in these cases:

- `disableAllHooks` is `true` after Claude Code's settings precedence applies.
- Managed settings set `allowManagedHooksOnly` to `true`.
- Project or local settings hold a copy of a Hapsland hook. Remove that copy.

Otherwise the check is `unknown` and lists the files it read and those it could
not read. It does not read plugin, `--settings`, server-managed or MDM settings.
To confirm that the hook before an edit runs, make an edit and run
`hapsland status`.

The doctor's `hook-definitions` check compares the installed Hapsland hooks with
the ones `hapsland update claude` would install, keeping the Claude Code version
recorded in them. It expects an `Interrupt` hook only when that version is 2.1.335
or later. A package
upgrade behind the stable hook launcher can leave older hooks in place, and those
hooks cannot register edits for review. The check then reports `missing` and names
the affected events. Run `hapsland update claude` and restart Claude Code. Until
then, an older hook without the `--host-timeout-ms` flag does no work. The hooks
before and after each edit and at each prompt add a notice to the agent's context
that asks you to run `hapsland update`.

Choose a recovery or removal command based on the problem:

| Command | Action |
| --- | --- |
| `hapsland repair claude` | Restore missing owned hooks, MCP registration, and the companion skill. |
| `hapsland reinstall claude` | Replace damaged marked Hapsland handlers while preserving user settings and credentials. |
| `hapsland uninstall claude` | Preview and remove this integration. |

See [recovery and removal](installation-workflows.md#disablement-removal-and-recovery)
for conflicting hooks or interrupted operations. Without an agent name, these
commands apply to all registered Claude Code and Codex CLI installations.

## Optional MCP and rule authoring

Install the MCP server and companion skill without hooks:

```sh
hapsland setup claude --integrations=mcp
```

Use `--integrations=hooks` for hooks or `--integrations=both` for both choices.
Without this flag, a new profile defaults to hooks. An existing profile keeps
its recorded selection during setup, update, and repair. An explicit selection
change appears in the preview before application.

Use `--claude-home=/absolute/profile` to select a custom user profile.
`CLAUDE_CONFIG_DIR` also selects a custom profile when an explicit home is absent.
Hapsland uses these profile locations:

| Profile | MCP registration | Companion skill |
| --- | --- | --- |
| Default | `~/.claude.json` | `~/.claude/skills/hapsland-rule-authoring/SKILL.md` |
| Custom `PROFILE` | `PROFILE/.claude.json` | `PROFILE/skills/hapsland-rule-authoring/SKILL.md` |

Hook settings remain in the selected profile's `settings.json`. MCP-only
installation adds no hooks. Hapsland preserves unrelated hooks, MCP servers, and Claude
metadata. Modified owned entries or skill files produce a conflict during
update and removal, including reinstall. Inspect those files before repair.

The retained Hapsland release runs the stdio server with `hapsland mcp`.
Its two tools are `derive_rule` and `check_rules`. Every request supplies an
absolute repository path, and every result identifies that repository.

The companion skill turns reusable operator corrections into complete rule
proposals. It inspects existing rules, checks unsaved candidates, and offers
Save, Revise, or Skip for the exact final content and effects. Automatic advice
continues to use existing rules. See [Rules](rules.md) for evidence and review
boundaries. Tool permission or an automatic transport response does not replace
your approval to save a rule.

Restart Claude Code after registration or skill changes. To reconnect an
existing server, use Claude Code's `/mcp` menu. Print mode needs a new invocation.
The installation result reports whether registration or skill changes require
reconnection.

## Compatibility and review behavior

Setup accepts stable Claude Code releases without a fixed version list. This
check lets installation proceed; it does not guarantee that every release works
with Hapsland.

User-profile MCP registration locations were observed with Claude Code 2.1.330.
Full rule-authoring conversation and human-approval qualification is tracked
separately in [#304](https://github.com/dearlordylord/hapsland/issues/304).

Automated trials have observed Claude Code receiving review findings and
repairing code, including a run with live Jev. Interactive sessions and how
consistently Claude follows advice still need validation. The
[native test results](https://github.com/dearlordylord/hapsland/blob/e0a071afea12c1808f54aefba4ff2d44bc825341/evidence/native-136/index.json)
and [compatibility scope](https://github.com/dearlordylord/hapsland/blob/e0a071afea12c1808f54aefba4ff2d44bc825341/evidence/host-94/decision-and-evidence.md)
record what was tested and the remaining limits. For supported source languages,
see the [language table](../README.md#languages-and-limits).

Hapsland installs hooks before and after edits, at prompts, and when Claude or a
subagent finishes. The edit hook can return advice while Claude is working; the
Stop hook can deliver advice that becomes ready later. Claude has no background
collector for post-edit advice.

The hook before an edit registers it, and the edit hooks after it wait for every
registered edit of the same agent. When you deny an edit or press Esc at its
permission prompt, the edit never runs and Claude Code runs no Stop hook. Claude
Code 2.1.335 and later run an `Interrupt` hook instead, which Hapsland installs to
retire the registration so that later edits do not wait for it. Earlier versions
skip an unknown hook event and warn about it at every launch, so Hapsland installs
no `Interrupt` hook for them. There the registration lasts until the next Stop
hook, and each later edit hook waits its full collection time. After you upgrade
Claude Code to 2.1.335 or later, run `hapsland update claude` to add the hook.

The edit hook allows five seconds, with about 3.5 seconds reserved for collecting
review results. A review may take longer, so an edit does not always receive
immediate advice.

Claude Code controls workspace trust and hook approval. Hapsland does not change
those permissions. Review also needs accessible Jev credentials and file settings
that allow the file. `hapsland doctor claude` checks these conditions without
changing files. Trust behavior in automated sessions can differ from interactive
sessions.

## Hook ownership and recovery

The setup preview lists hooks, timeouts, commands, and configuration files before
you approve changes. Hapsland tracks its own hooks under `~/.claude/.hapsland/`
and preserves your other settings and hooks.

If Hapsland hooks are missing, use `repair` or `update`. If they have been modified
or duplicated, use `reinstall` to replace the marked Hapsland handlers. Uninstall
removes the integration even if some hooks are already missing, while preserving
unrelated hooks.

## Lifecycle automation

This section is for scripts that need the JSON interface instead of guided setup.

The versioned JSON operations use `host: "claude"`, `claudeHome` (default `~/.claude`), and optionally `claudeExecutable` (default `claude`). Preview is read-only and returns `proposal.digest`. Apply that digest to install or update. The first uninstall call is also a preview; pass its digest to remove the owned entry.

The optional `integrations` field selects `{ "hooks": false, "mcp": true }`,
`{ "hooks": true, "mcp": false }`, or `{ "hooks": true, "mcp": true }`.
MCP includes the canonical companion skill. Omit this field on updates to keep
the recorded selection.

```sh
printf '%s\n' '{"version":1,"operation":"install-preview","host":"claude"}' | hapsland --install-preview
printf '%s\n' '{"version":1,"operation":"install","host":"claude","proposalDigest":"<digest>"}' | hapsland --install
printf '%s\n' '{"version":1,"operation":"update-preview","host":"claude"}' | hapsland --update-preview
printf '%s\n' '{"version":1,"operation":"update","host":"claude","proposalDigest":"<digest>"}' | hapsland --update
printf '%s\n' '{"version":1,"operation":"uninstall","host":"claude"}' | hapsland --uninstall
printf '%s\n' '{"version":1,"operation":"uninstall","host":"claude","proposalDigest":"<digest>"}' | hapsland --uninstall
```

The installer also verifies that the packaged Hapsland command uses Bun
`1.3.14`. Installation adds synchronous `PreToolUse` and `PostToolUse` hooks;
the latter matches `Edit|Write`. Prompt, Stop, SubagentStop and, from Claude Code
2.1.335, Interrupt hooks share the same resident review state.

If the settings change between preview and apply, the proposal digest will no
longer match. Request a fresh preview before trying again.

For automation, `install-preview` and `install` accept `reinstall: true` to
replace marked Hapsland hooks and damaged ownership metadata. The same
proposal-digest approval applies. See
[recovery and removal](installation-workflows.md#disablement-removal-and-recovery)
for interrupted operations and cases where ownership cannot be safely recovered.
