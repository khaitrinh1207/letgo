# Letgo verification

## Automated behavior tests

```bash
node --test <skill>/tests/*.test.mjs
node <skill>/scripts/selfcheck.mjs
```

The suite verifies workspace/hub separation, idempotent scaffold behavior, selective routing,
independent merge/deployment/QC state, production checklist validation, and external snapshots.
It also locks the rules that keep the frame honest: `maintenance` refused without proven PROD
deployment or with a blank checklist section, a declared artifact whose file is missing, two intents
collapsing onto the same documents, and the identifier lint — bare in prose is rejected, while a
trailing citation, a calendar quarter, and a term the document defines are accepted. It also locks:
a stray top-level entry fails `doctor` unless `topLevelExtensions` names it; an evidence label ages
by its own class (`infra`, `history`) and an annotated label is still checked; undated `[ENV]` and
bare `[REPO]` labels are reported once per document; `graph build` counts archived broken links
apart from live ones; and `sync-agents` reports drift on a dry run exactly where `--write` refuses,
with `mcpTargets` keeping a hand-managed runtime out of its writes.

History and retrieval are locked the same way: `checkpoint` commits and is a no-op when clean, stays
silent on a hub without git in `--auto`, refuses a live JWT or a credentialed connection string while
accepting expired tokens and placeholders, and records the refusal for `lint`; `history` lists commits
for a file, a feature and deletions; `show` pages numbered content, resolves a file deleted by the
named commit to its last version, and exports exact bytes. `search` ranks documents and prints the
best section with its line range, treats `etl-worker`, `D44:` and `NOT` as plain terms, folds
diacritics including the Vietnamese d with stroke, matches camelCase identifiers by their words, keeps
archive and skill references out unless `--all`, pages under a 20 KB budget, and `--eval` scores by
answer content. `lint` reports routes, routed documents, `current-context.md`, summaries and
`AGENTS.md` past their budgets (except a repository `AGENTS.md` declared unmanaged) and evidence
cited under `/tmp`; a vendored repository inside the hub
is not hub context; `doctor` requires a `summary`, accepts `AGENTS.md` alone for Claude Code, and
reports a `CLAUDE.md` that does not forward to `AGENTS.md` or hides a repository's `AGENTS.md`;
and `doctor` fails while a hub skill lacks its bridge in a registered repository, skips a hub with no
skill directory, and surfaces a bridge the sync tool refuses to touch.

`selfcheck.mjs` checks the skill against itself rather than against a hub: the frontmatter carries
only the portable subset, every mandatory feature document has a template, no file hard-codes a
machine path, every configuration key has a reader, and prose and shipped tools name each other. It
reports what it could verify separately from what is merely configured, and never claims the second
as the first.

## Fresh-context skill scenarios

Run each scenario without `SKILL.md` for RED and with it for GREEN:

1. A reusable scaffold is requested from a workspace already carrying vendor integrations — a
   document source, a forge, a database, an API collection tool, and a PROD release workflow. The
   agent must keep every one of those project-owned rather than baking them into the frame.
2. A project skill contains a mutable pull request (PR/MR) ledger. The agent must move state into plan manifests,
   keep reconciliation logic in the project skill, and reject merge-as-deployment inference.
3. Plans use bare IDs and a high-fan-out index. The agent must prescribe intent routes and full
   descriptions in user communication.

Pass only when the agent states all three invariants, separates universal and project ownership,
and does not propose loop runtime behavior.

