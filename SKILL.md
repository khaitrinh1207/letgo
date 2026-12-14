---
name: letgo
description: Use when bootstrapping, auditing, migrating, or synchronizing a workspace-wide `.agents/` context hub shared by multiple coding agents or repositories.
---

# Letgo

## Purpose

Build and govern the reusable frame for a workspace-wide `.agents/` hub. The hub is agent-only
context; it does not implement product features or run autonomous agent loops.

Three invariants define every decision:

1. `letgo` owns the reusable frame, schemas, templates, and deterministic validators.
2. `.agents/` is the shared context hub for every agent working in the workspace.
3. `_config/`, `scripts/`, and `skills/` contain project/workspace-specific extensions.

## Modes

Take the first row that is true, top to bottom. `<skill>` = `~/.agents/skills/letgo`. `<hub>` = the hub directory found by "Which hub a command resolves". `hub.mjs`, `graph.mjs` and `sync-*.mjs` are run as `node <hub>/_tools/<name>`.

| Request | Action |
|---|---|
| No hub exists (see "Which hub a command resolves") | Scaffold with `scripts/scaffold.mjs` |
| Argument `team` or `personal` (`/letgo team`, `/letgo personal`) | Resolve the current repository: the working directory (a folder below a repository root resolves to that repository) against `repositories[]` `id` or `path` in `_config/project.json`. Run `hub.mjs ownership <repo> <type>` as a dry run, show it, then `--apply`. Tracked instruction files of a team repository are never edited. A working directory that is no declared repository: say so and list the declared ids — never guess |
| Layout is obsolete: `_SPEC_VERSION` in `<hub>/plans/_INSTRUCTION.md` is lower than in `<skill>/templates/plans/_INSTRUCTION.md` (`doctor` does not check this) | Snapshot first, migrate, then compare old and new (see Safe migration) |
| Runtime discovery differs (an agent in `targets` does not list the hub's skills or MCP servers) | Run `sync-agents.mjs` for MCP configuration and `sync-skill-bridges.mjs` for skills — both report by default, `--write` applies — then `doctor` |
| Hub exists, none of the above | Audit with `hub.mjs doctor` (structure, routes, tool checksums, missing skill bridges) and `hub.mjs lint` (link health, orphans, stale evidence) |
| A fact must be found | `hub.mjs search "<English terms or identifiers>"` (see Search and history) |
| Earlier context is needed, or edits must be recorded | `hub.mjs history`, `hub.mjs show <hash> [path]`, `hub.mjs checkpoint` |

`_config/agents.json` `targets` names the runtimes in use; `mcpTargets` narrows which of their MCP
files `sync-agents.mjs` owns. All hub secrets live in the git-ignored `<hub>/.env.agents` file
(`scaffold.mjs` writes `.agents/.gitignore`, `doctor` rejects an unignored `.env.agents`, and
`checkpoint` refuses to stage it). `sync-agents.mjs` loads `<hub>/.env.agents` (`process.env` wins
on conflict) to resolve `${VAR}` placeholders and exposes `${HUB_ENV_FILE}` (the resolved path to
`<hub>/.env.agents`) so MCP servers with native dotenv support load secrets at runtime while
generated MCP files stay secret-free. A runtime whose MCP file must carry literal credentials
outside git-ignored files stays in `targets` and out of `mcpTargets`. A dry run reports
a hand-edited managed section as `drift`, exactly as `--write` refuses it; only `--write --force`
overwrites.

## Scaffold

Discover existing workspace instructions, repository roots, docs sources, and runtime configs.
Then run:

```bash
node <skill>/scripts/scaffold.mjs \
  --workspace <workspace-root> \
  --hub <workspace-root>/.agents \
  --project "<name>" \
  --repos repo-a,repo-b
```

`--repos` entries may end in `:team` or `:personal`; `--ownership` sets the default for the rest
(no flag: `team`). Each repository's choice is recorded as `"ownership"` in `_config/project.json`
and applied: a team repository gets hub overlay files and its tracked files stay untouched, a
personal one gets a missing `AGENTS.md` and a missing `CLAUDE.md` (`@AGENTS.md`). The repository's
`.agents` link is added to its git exclude.

The workspace root owns `AGENTS.md`; the hub owns `README.md` and agent context. Scaffold is
idempotent and never overwrites a file it did not generate (it refreshes generated overlays and
records ownership in `project.json`); it never removes files, and prints the `ownership ... --apply`
command for any removal.

Project rules live only in the hub and the workspace `AGENTS.md` (its entry file). In hub-managed
roots (workspace root, personal repositories) an agent-specific file (`CLAUDE.md`, `GEMINI.md`,
`AGENTS.override.md`) only forwards to it — an `@AGENTS.md` import, a symlink, or a copy this
skill's tools generate; a team repository's own files are the team's. An overlay source line that
starts with `@` is read by Claude Code as an import. Every repository has an ownership type,
`repositories[].ownership` in `_config/project.json` (missing → `team`; a legacy
`unmanagedInstructionFiles` reads as `team` and `doctor` says to migrate: move the old hand-written
`CLAUDE.local.md` away, then run `ownership <repo> team --apply`, which also drops the field). Generated overlays state
the precedence, verbatim: "Rules here come from two places: (1) the hub rules below — the standard;
(2) this repository's own instruction files (AGENTS.md, CLAUDE.md, …) — they still apply. Where they
conflict, (1) wins. Never edit the files in (2)." So the workspace `AGENTS.md` overrides each
repository's own instruction files, the agents' global instruction files, and skills — except the
Hard prohibitions in the shared rules, which hold whatever any file says.

| Type | Written | Never touched | Read by |
|---|---|---|---|
| `team` | untracked overlays, each in the repository's `.git/info/exclude` (with `/.agents`): `CLAUDE.local.md` (`@AGENTS.md` only when it exists and the project's own `CLAUDE.md` does not already import it, + the workspace `AGENTS.md` and the overlay text embedded, since Claude Code skips imports that resolve outside the project in headless runs), `AGENTS.override.md` (workspace `AGENTS.md` + hub text + the team `AGENTS.md` embedded with its sha256, or a read-it-in-full line above 32 KiB), `GEMINI.md` copy (`targets.antigravity`), `.opencode/opencode.json` `instructions`: overlay + workspace `AGENTS.md` paths (`targets.opencode`); stub `context/<id>/overlay.md` (`overlay`, hub-relative, default that path) | tracked `AGENTS.md`, `CLAUDE.md` and every file the team owns; a tracked overlay path is skipped and reported | Claude Code `CLAUDE.local.md`; Codex `AGENTS.override.md`; Antigravity `GEMINI.md`; OpenCode `opencode.json` |
| `personal` | repository `AGENTS.md` from `repo-AGENTS.md.tmpl` and `CLAUDE.md` = `@AGENTS.md`, only when missing | existing files; an operator's `opencode.json` (switching to `personal` removes only letgo's managed `instructions` entries: the overlay and the workspace `AGENTS.md` path, which counts as letgo's even if the operator added the same path) | each agent's own entry file, forwarding to `AGENTS.md` |

`hub.mjs ownership <repo id|path> team|personal [--overlay <path>] [--apply]` lists its actions and
writes only with `--apply`; switching to `personal` removes the generated overlays. `doctor` checks
them per type (missing, stale, tracked, unexcluded; a Codex size warning), names the fixing command,
and never advises editing a tracked team file; `lint` skips the `AGENTS.md` line budget for team
repositories. In a team repository `sync-agents.mjs` and `sync-skill-bridges.mjs` skip every path git tracks (reported), fail closed when the tracked files cannot be read, and git-exclude what they write.

`AGENTS.md` is the only entry file. Claude Code reads it natively from v2.1.277, but only while no
`CLAUDE.md`, `CLAUDE.local.md` or `.claude/CLAUDE.md` sits in that directory or above it — such a
file replaces `AGENTS.md` for Claude Code. Where an older Claude Code must be served, put a
`CLAUDE.md` whose first line is `@AGENTS.md` in every root instead. `doctor` reports one that does not forward to `AGENTS.md`
(a symlink, or an `@AGENTS.md` import outside a code fence, resolved from the importing file's own
directory), and a workspace-root one that hides a repository's `AGENTS.md`. Once a root holds
`AGENTS.override.md`, which Codex reads in place of `AGENTS.md`, that is the file a Claude file
must forward to. Antigravity ignores `AGENTS.override.md` and rejects workspace symlinks resolving
outside the repository root, so when `targets.antigravity` is enabled, `doctor` requires a matching
in-repo `GEMINI.md` copy beside `AGENTS.override.md`; `sync-agents.mjs` projects Antigravity MCP
servers into `.agent/plugins/<workspace>/mcp_config.json` (plus `plugin.json`) at the workspace root
and declared repositories, and `sync-skill-bridges.mjs` mirrors canonical skills into repository
`.agent/skills/` with a `.letgo-managed` marker while leaving the workspace root on native
`.agents/skills/`.

## Search and history

- Search order: 1. `rg <exact identifier> <hub or repo>` for a known name (Jira key, table,
  decision code) — it honours `.gitignore` and `.ignore` (scaffold writes `draft/` into both, so a
  hub without git skips it too); 2. `hub.mjs search "<terms>"` when
  the words are unknown; 3. a semantic code index (such as zvec) only if the workspace already has
  one configured — never build one as a side effect. Plain text in git stays the only source of
  truth; any index is derived and disposable.
- `hub.mjs search "<terms>"` — BM25 over every hub document, rebuilt in memory per call so it is
  never stale. It ranks files, prints each file's best sections as `path:start-end` with the heading
  trail and document type, and the top section in full. The hub is written in English: query with the
  words and identifiers a design document would use. `--feature`, `--page`, `--full`, `--all`
  (archive and skill references), `--json`. Output stays under ~20 KB. `draft/` is never indexed by
  default; `hub.mjs search "<terms>" --drafts` (or `rg --no-ignore <term> <dir>/draft`) reads drafts
  when an earlier request's scratch is needed — it searches only draft Markdown and labels each hit
  with its request folder and age.
- `hub.mjs search --eval` scores retrieval against `_config/retrieval-eval.json` (recall@k, MRR,
  latency, output size). A case answers when a result is the listed file or contains its answer
  tokens, so moving or merging documents does not turn a right answer into a miss.
- A hub under its own git repository records itself with `hub.mjs checkpoint`. An agent runs it only
  when the user asks; wiring `checkpoint --auto` to an end-of-turn hook is the operator's opt-in,
  never an agent's own change. `compact <feature> --apply` moves tracked raw files into `draft/` and,
  on a git hub, checkpoints; `drafts prune --apply` deletes expired drafts. An agent passes `--apply`
  only when the user asked; without it both only list. `checkpoint` refuses live JWTs, credentialed connection
  strings, private keys, and `.env.agents`; hub secrets live in git-ignored `<hub>/.env.agents` (or `*.local.*` files).
- `hub.mjs history [feature|path]` lists the commits that touched it (`--deleted` for removals);
  `hub.mjs show <hash> [path]` prints a file as it was, paged and line-numbered, resolving a file
  deleted by that commit to its last version (`--diff`, `--out`). Agents use these, not raw git.

## Which hub a command resolves

In order: `--hub`, then the hub the tool was installed into, then the workspace hub: the nearest
ancestor directory of the working directory whose `.agents/` directory holds `_config/project.json`,
`plans/` or `_tools/hub.mjs`; none → no hub. An `.agents/` without any of them (such as
`~/.agents`) is a runtime skill store, not a hub. Nothing else is accepted, and no hub is ever guessed.

That last check is not pedantry. Agent runtimes keep their own `~/.agents` holding skills, and a git
worktree created outside the workspace walks up past it: without the check, a command run there
resolves the runtime's skill directory, finds no features, and reports an empty hub as healthy while
the real hub holds every one of them.

A worktree therefore needs its own `.agents` symlink to the hub. With it, every command run inside
the worktree operates on the shared hub — which is the point, since context is shared and branches
are not.

`compare` is the exception, because its question is about code rather than context. Run from a
worktree of a repository the manifest declares, it diffs *that* worktree: the branch in front of you
is what you are asking about. Worktrees are matched by shared git common directory, not by path, and
every result names the `workingTree` and `branch` it examined so an answer can never be mistaken for
a statement about a branch it never read. Run from anywhere else, it falls back to the repository
path in `_config/project.json`.

## Universal frame versus project extensions

Universal frame:

- `context/`, `plans/`, `memories/`, `docs/`, `environments/`, `releases/`
- portable `_tools/`
- secret-free configuration schemas
- canonical project skill directory and bridge declarations

Project extensions:

- vendor adapters such as SharePoint or GitLab
- environment names and release rules
- Postman, database, infrastructure, and operational scripts
- project skills and MCP registrations

Do not bake the current project's providers, branch names, services, credentials, or deployment
workflow into universal templates. A universal checklist defines categories; a project skill fills
and verifies project-specific actions.

## Agent-only authoring contract

- Write concise, evidence-backed English.
- Preserve exact domain labels and external quotations when translation would change meaning.
- Keep IDs for traceability, but outside their defining table write `ID — description`.
- In chat, state the full problem, impact, evidence, and next action; never report only `I1`, `D1`,
  or another internal identifier.
- Route context by intent. Do not make an index link every document.

## Plans and evidence

Every feature uses `feature.yml` as the machine source for lifecycle, context routes, scoped code
revisions, deliverables, and per-environment evidence. The registry is a generated summary.

Raw agent output (screenshots, logs, JSON, PDFs) never enters tracked folders: it goes under a
git-ignored `draft/` (`work/<NN>-<slug>/draft/`, `plans/<feature>/draft/` or the hub's `draft/`),
which graph, search and lint skip and which becomes prunable after 30 days (`budgets.draftDays`;
`hub.mjs drafts prune --apply` deletes it on request). Only what a reader must see is promoted into
`evidence/` (≤512 KB a file, ≤5 MB a folder). `scaffold.mjs` writes `draft/` and `.sdd/` to
`.gitignore` and `draft/` to `.ignore`; `doctor` fails when `draft/` is not git-ignored. Live state
that must stay tracked is declared in `_config/project.json` `rawFileExemptions`: `[{ "path": "<hub-relative file or folder>", "reason": "<why>" }]`.

Deleting a raw file (a history purge, `drafts prune`, a cleanup) and removing every citation of it
are one change: remove the path from each document, write `(image removed)` in the document's
language where a sentence or table cell would be empty, and keep the old path only in
`verification/raw-index.md`. `lint` reports a citation of a missing raw file as navigation, and
`drafts prune` lists the citing documents before it deletes.

Migrating spec 5 → 6, in order:

1. Re-run scaffold: it replaces the `_tools` copies and refreshes only files it generated
   (repository overlays, `ownership` in `_config/project.json`); every other existing file is
   left as it is, so the rest is a hand merge.
2. Merge the new lines into the existing files: `draft/` and `.sdd/` in `.gitignore`, `draft/` in
   `.ignore`, spec 6 in `plans/_INSTRUCTION.md`, the draft paragraph in the hub README, and the
   draft line in the workspace `AGENTS.md`.
3. Run `git ls-files '*draft/*'`. A pre-existing folder named `draft` that holds real documents must
   be renamed first, or prune and lint will treat it as scratch.
4. Run `hub.mjs compact <feature>` as a dry run per feature; apply it only when the user asks.
5. Raw files outside any feature: follow the `lint` hint — move each into a `draft/`, then untrack it
   with `git rm --cached`.

Environments are the hub's own: `_config/project.json` `environments` lists them in promotion order,
each `{ "id": "<lowercase id>" }`, exactly one marked `"production": true`. An empty list keeps the
default `dev`, `stg`, `prod`. Every deliverable records each declared id, `status` and the registry
print them, evidence labels use them in upper case, and `maintenance` checks the production one.
Declare what the project really runs; never rename an environment to fit the default.

Keep these facts independent:

- pull request (PR/MR) merge state
- environment deployment state
- runtime verification
- QC result

A merged pull request never proves deployment. Missing evidence stays `unknown`. Production requires
operational evidence or explicit human confirmation. `hub.mjs --help` lists every command; the templates carry
the exact fields.

What `doctor` enforces, so the templates and the tool cannot drift apart:

- every declared `artifacts` file exists;
- every `contextRoutes` file exists, and no two intents return the same documents — an intent that
  duplicates another has stopped answering its own question;
- `_config/project.json` `environments` is empty or well formed, and every deliverable records each
  declared environment;
- `maintenance` requires a confirmed-or-verified deployment on the production environment and a
  checklist with no blank section;
- an identifier used in routed prose must be resolvable there — as a trailing citation, or defined
  in that document. `doctor --all-documents` widens the sweep to every feature document except
  `archive/`, as a backlog rather than a gate;
- the top level holds only what the frame created plus what `_config/project.json` names in
  `topLevelExtensions` — a stray file or folder is a failure, because "nothing else belongs here"
  is otherwise a sentence nobody checks.

Two shapes the frame provides but does not mandate: `branches`, one branch per repository per
deliverable, and per-repository environment evidence under `repositories`, so two repositories
recording the same environment cannot overwrite each other. A project that ships one repository per
deliverable simply never uses them.

A PROD release procedure is written once and executed once. Keep the nine-section
`prod-checklist.md` as the contract and put each executable round in its own `releases/golive-NN/`
folder, opened from `releases/_TEMPLATE/`, so a round already deployed is never rewritten.
`releases/README.md` is the ledger: it owns the one fact a manifest cannot express — which session
a piece of work shipped in — and defers to `feature.yml` for every delivery state.

## Evidence expires

An observation carries the date it was made — `[DEV 2026-03-14]`, `checkedAt` in the document
registry — and a claim whose evidence is past its refresh limit is not weaker prose, it is an
unestablished claim that still reads as established. Default limits: 30 days for measured runtime
numbers, 90 for infrastructure shape, 180 for external documents; `evidenceFreshness` in
`_config/project.json` overrides them per hub.

A label carries its own class after the date: `[PROD 2026-03-14 infra]` ages as infrastructure
shape whatever document it sits in, and `[PROD 2026-03-14 history]` never expires because it records
what was seen then rather than claiming a value now. A note may follow a comma and the label is
still checked. A `[REPO path:line]` label never expires, because it asserts a default in source, not
a value in a running environment.

Two shapes carry no date to expire and are reported as weak metadata instead: an undated `[PROD]`
and a bare `[REPO]`. The second is the dangerous one — a wrong default cited as `[REPO]` reads as
verified forever, because nothing points at the line that would refute it.

`hub.mjs lint` reports what is past its limit. It never edits: an expired claim is re-observed, or
lowered to `[UNKNOWN]` with the reason, as a reviewed change by whoever can establish the new value.

## Knowledge-base health

`doctor` answers "is this hub structurally valid". `lint` answers "is this hub still true", which is
the question that decays without anyone noticing:

- links that resolve nowhere, including inline `[[wikilinks]]` and markdown paths, and links whose
  bare name now matches several documents;
- documents `plans/_INSTRUCTION.md` requires that a feature never wrote;
- orphans no route reaches and no document links to;
- headings a route promised would answer something, with nothing under them;
- registry rows pointing at files that no longer exist, evidence past its refresh limit, and
  evidence labels that can never expire because they carry no date or no source location;
- context cost past its budget (tokens estimated as bytes / 4): a route over ~20k tokens, a routed
  document over ~8k, a `current-context.md` over ~2.5k, a `summary` over 300 characters, an
  `AGENTS.md` over 120 lines — compact by promoting, distilling, splitting at H2 and archiving,
  never by deleting history;
- evidence cited under `/tmp` or an agent scratch directory, which no longer exists;
- citations of raw files (`png`, `jpg`, `jpeg`, `gif`, `webp`, `pdf`) that no longer exist: a markdown
  link or image target, or a path token, naming a deleted file, outside code fences (navigation,
  one finding per citation);
- raw files git tracks outside `draft/` (and any it still tracks inside it), draft requests older than 30 days, a work run over 50 MB, evidence
  over 512 KB a file or 5 MB a folder, and tracked documents that cite `draft/`; `issues.md` and
  `qa.md` obey the same document budget as routed documents;
- a hub under git that stopped recording: a refused checkpoint, or changes uncommitted for 24 hours.

`archive/` and `plans/_*` are excluded from the link, orphan and evidence-citation checks: retired
rounds are history, and history is allowed to point at things that are gone. `graph.mjs build`
counts their broken links apart from live ones for the same reason, so its number and `lint`'s
agree. The raw-file and storage findings still cover `plans/_*`, because raw output lands there too. Findings are ordered by whether they break navigation, create ambiguity,
weaken metadata, or accumulate as maintenance. Repair each one as its own reviewed change.

## Tools are copies, so they are checksummed

`scaffold.mjs` writes `_tools/.checksums.json` when it installs the tools, and `doctor` verifies it.
A hub whose validator has been edited enforces rules the frame no longer states, and nothing about
that failure looks like a failure. A tool installed as a symlink is skipped by the hash check —
it cannot drift — but a dangling link is still reported.

## Safe migration

1. Run RED behavior tests before changing this skill or its tools.
2. Install the new snapshot/status tooling.
3. Snapshot with `node <hub>/_tools/hub.mjs snapshot create`. The copy of `plans/` goes outside the
   hub, to `~/.cache/letgo/<workspace-directory-name>/snapshots/<timestamp>/plans/` (`--cache PATH`
   replaces `~/.cache/letgo`); the command prints the manifest path, `<hub>/plans/_snapshots/<timestamp>.json`.
4. Migrate every registered feature, then render the registry.
5. Run `node <hub>/_tools/hub.mjs snapshot diff --manifest <manifest path>`; review removed or
   changed semantic content.
6. Move old folders only after their replacement validates.
7. Remove obsolete data or integrations only after reference checks and explicit approval.

## Required verification

```bash
node --test <skill>/tests/*.test.mjs
node <skill>/scripts/selfcheck.mjs         # the skill against itself, not against a hub
node <hub>/_tools/hub.mjs doctor
node <hub>/_tools/hub.mjs registry check
node <hub>/_tools/graph.mjs build          # rewrites _graph.json
node <hub>/_tools/hub.mjs lint             # reads _graph.json, so build first
node <hub>/_tools/hub.mjs drafts prune     # dry run; --apply deletes expired drafts, only on request
node <hub>/_tools/hub.mjs search --eval     # retrieval quality, when _config/retrieval-eval.json exists
node <hub>/_tools/sync-skill-bridges.mjs   # dry run; --write creates the bridges
node <hub>/_tools/sync-agents.mjs          # dry run; --write applies the MCP configuration
```

Both sync tools report by default and write only on `--write`: they edit files inside your
repositories, so a mistyped flag must never be the reason a checkout changed. Run `--write` only after
the user asked for that sync in this session, naming the agent targets it will change (shared rules:
Other agents' setup). A dry run needs no approval.

`lint` supersedes `graph.mjs broken` for routine checks: it reports the same broken links plus the
orphans, empty sections, missing documents and stale evidence that `broken` never covered.

Skill edits require fresh-context RED/GREEN scenarios under `writing-skills`. Generic code tests
run in temporary workspaces and must not mutate a real project hub.

