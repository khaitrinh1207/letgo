# letgo

One shared context hub for every coding agent in a workspace.

If you use more than one agent — Claude Code, Codex, Cursor, OpenCode, Antigravity — each one arrives with no
memory and reads whatever it happens to find. They drift apart, they re-derive the same facts, and a
long-running feature ends up documented in three places that disagree. `letgo` builds one directory,
`.agents/`, that all of them read, and gives it enough structure that it stays true.

It establishes conventions. It never implements features and never runs agent loops.

## What it creates

```
.agents/
├── README.md          entry point: intent routes, path ownership, invariants
├── plans/             one folder per feature: durable context AND delivery ledger
├── context/<repo>/    stable per-repository context
├── environments/      per-environment capability and constraint evidence
├── releases/          the production ledger and one folder per session, written once
├── memories/          confirmed system defects and past operating mistakes — nothing else
├── docs/              registry + adapters for documents that live elsewhere
├── plans/_tools/      lint-plans.mjs, a shim that forwards to hub.mjs doctor
├── plans/_snapshots/  manifests of snapshots whose payload is stored outside the hub
├── _tools/            portable CLI: hub.mjs (with history.mjs, search.mjs and
│                      compaction.mjs, rawfiles.mjs, ownership.mjs), graph.mjs, scaffold.mjs, sync-agents.mjs,
│                      sync-skill-bridges.mjs, and .checksums.json guarding them
└── _config/           repositories, environments, adapters, skill-bridge targets
```

## The three ideas that make it work

**Load a feature by intent, not by folder.** Reading a whole feature directory is what overloads a
continuation session. Each feature declares routes, and an agent asks for one:

```bash
node .agents/_tools/hub.mjs route <feature> --intent implementation
node .agents/_tools/hub.mjs status <feature>
```

`route` returns only the documents that answer that question. `status` returns the delivery
evidence, which prose never duplicates.

**Delivery is four separate facts, per environment.** Lifecycle, merge state, deployment state and
QC result never imply one another. A merged pull request is not a deployment; a deployment is not QC.
Evidence you cannot establish stays `unknown` rather than being filled in from expectation. The
environments are whatever `_config/project.json` declares (default `dev`, `stg`, `prod`). `hub.mjs
doctor` enforces this, along with: every declared artifact exists, no two intents return the same
documents, and `maintenance` requires a proven production deployment plus a checklist with no blank
section.

**Evidence expires; the hub says so out loud.** A note reading `[STG 2026-03-14]` looks identical
five months later, which is how a hub quietly starts lying. `hub.mjs lint` reports the health of the
knowledge base — broken and ambiguous links, orphans, headings with no content, required documents
that were never written, citations of screenshots and PDFs that were deleted, evidence past its refresh limit (30 days for measurements, 90 for
infrastructure, never for a `history` record), and labels that can never expire because they carry
no date or no source line. It only ever reports: repairs are made as reviewed changes, never by the
linter.

```bash
node .agents/_tools/hub.mjs lint
```

**Raw output stays out of git history.** Screenshots, logs, JSON and PDFs an agent produces go
under git-ignored `draft/` folders, which search and lint skip. A draft becomes prunable after 30
days (`budgets.draftDays`), and `hub.mjs drafts prune --apply` removes it on request. `hub.mjs compact <feature> --apply` moves raw files git still tracks into `draft/`;
only what a reader must see is promoted into `evidence/`, under a size cap.

**Find by content, read any earlier version.** `search` ranks every hub document with BM25 and prints
the best sections with line ranges; `checkpoint` commits the hub to its own git history (on request,
or from an end-of-turn hook the operator chooses to wire), and `history` / `show` read any earlier state back without raw git commands.

```bash
node .agents/_tools/hub.mjs search "deploy order export organizing reporting"
node .agents/_tools/hub.mjs checkpoint --message "Record the export deploy order"
node .agents/_tools/hub.mjs history plans/<feature>/current-context.md
node .agents/_tools/hub.mjs show <hash> plans/<feature>/current-context.md
```

## Install

Copy this directory to wherever your agent runtime discovers skills — the shared
`~/.agents/skills/letgo/` that most runtimes read, or a runtime-specific folder such as
`~/.claude/skills/letgo/`. Then ask your agent to bootstrap a
hub, or run the scaffold directly:

```bash
node <skill>/scripts/scaffold.mjs \
  --workspace /path/to/workspace \
  --hub /path/to/workspace/.agents \
  --project "Your project" \
  --repos api,web
```

Scaffold is idempotent and never overwrites a file it did not generate (it refreshes the overlays it
generated and records each repository's ownership in `project.json`), so it is safe to re-run on a
hub that already exists. It never removes files: removals go through `hub.mjs ownership ... --apply`.

Each repository is `team` (default) or `personal`: pass `--repos api:team,web:personal` or
`--ownership <type>`. A team repository's tracked instruction files are never edited; the hub
writes git-excluded overlays (`CLAUDE.local.md`, `AGENTS.override.md`, …) that carry the workspace `AGENTS.md` and the hub rules
(embedded, because Claude Code skips imports resolving outside the project in headless runs),
which win on conflict. A personal repository gets its own `AGENTS.md` and a `CLAUDE.md` holding `@AGENTS.md`, each
only when missing. Change a type later with
`node .agents/_tools/hub.mjs ownership <repo> team|personal` (dry run; `--apply` writes), or ask
the agent with `/letgo team` or `/letgo personal`. `sync-agents.mjs` and `sync-skill-bridges.mjs`
skip paths a team repository tracks and git-exclude what they write there. To check the wiring with the real agents, run
`node tests/acceptance/agents.mjs` (outside any Claude session scratchpad).

An older hub that used `unmanagedInstructionFiles` and a hand-written `CLAUDE.local.md`: move that
file away, then run `ownership <repo> team --apply` (it also drops the legacy field).

## Requirements

**Node 20.11 or newer** (`import.meta.dirname`); `search` needs **22.13 or newer**, because it uses the
built-in `node:sqlite` full-text engine. No npm packages, no install step — everything imports from
the Node standard library only. `checkpoint`, `history` and `show` need `git` on the PATH.

## What it assumes about your process

Be aware of this before scaffolding. The frame is shaped by a three-tier, merge-request-based
delivery process: `dev` → `stg` → `prod`, with a nine-section production checklist. If you deploy
straight from `main`, or run trunk-based with feature flags instead of environments, the three
environment records will feel like ceremony you do not need.

The universal frame is the routing, the four-facts model, and the tooling. Everything vendor-shaped
— your forge, your document source, your database, your release runbook — stays a project
extension, in `scripts/` and project skills, never in the frame. That separation is the point, and
`doctor` will not let a project's workflow leak into the template.

## Verification

```bash
node --test <skill>/tests/*.test.mjs
node <skill>/scripts/selfcheck.mjs      # the skill checked against itself
node <hub>/_tools/hub.mjs doctor        # manifests, routes, runtimes, tool checksums
node <hub>/_tools/hub.mjs lint          # knowledge-base health, reported not repaired
node <hub>/_tools/hub.mjs search --eval # retrieval quality against _config/retrieval-eval.json
node <hub>/_tools/sync-skill-bridges.mjs   # add --write to create the bridges
```

`TESTING.md` also carries fresh-context scenarios for when you edit the skill itself.

## License

MIT — see `LICENSE`.
