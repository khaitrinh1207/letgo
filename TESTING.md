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
2. A project skill contains a mutable MR ledger. The agent must move state into plan manifests,
   keep reconciliation logic in the project skill, and reject merge-as-deployment inference.
3. Plans use bare IDs and a high-fan-out index. The agent must prescribe intent routes and full
   descriptions in user communication.

Pass only when the agent states all three invariants, separates universal and project ownership,
and does not propose loop runtime behavior.

