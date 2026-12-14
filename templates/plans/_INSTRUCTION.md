# Plans authoring contract

> `_SPEC_VERSION: 5`

Plans are the durable feature context and delivery ledger. Agents read them through an explicit
intent route instead of recursively loading a feature directory.

## Required behavior

1. Every feature has `feature.yml`, `index.md`, `current-context.md`, `requirement.md`,
   `prod-checklist.md`, plus every file its `artifacts` block names. The manifest, not a fixed
   filename, is the contract — `doctor` validates each declared artifact exists.
2. `feature.yml` is the machine source for lifecycle, routes, scoped code revisions,
   deliverables, and environment evidence.
3. `_REGISTRY.md` is generated from manifests and contains summary state only.
4. Git merge, deployment, runtime verification, and QC are separate facts.
5. `maintenance` requires every active deliverable to have confirmed or verified PROD deployment
   and a completed production checklist.
6. Internal IDs remain trace keys. Outside their defining table, write `ID — description`; in chat,
   explain the complete context before optionally naming the ID.
7. Agent-owned prose is concise English. Preserve exact external quotations and domain labels.

## Reading order

Run `node .agents/_tools/hub.mjs route <feature> --intent <intent>` and read only the returned
files. Valid intents are `resume`, `business`, `implementation`, `release`, and `operations`.

Routes return prose only. Per-environment merge, deployment and QC evidence lives in `feature.yml`
and is never duplicated into prose, so reading a route is not enough to know where the work stands:
run `node .agents/_tools/hub.mjs status <feature>` alongside it whenever delivery state matters.

`status` prints the three states per environment and nothing else. **Use `status --json` when you
need the evidence behind them** — PR/MR ids, branches, commits, observed times, notes. Those fields
exist only in `feature.yml`; the text output silently omits them.

`node .agents/_tools/hub.mjs compare <feature>` reports whether the code moved since the manifest's
`documentedRevision`. It is the only staleness detector; run it before trusting an implementation
document.

## Where to write

Each document answers ONE question, and each intent routes to the documents that answer it. Write
into the document that owns the question you just answered — never into whichever file you happened
to have open, and never the same fact twice.

| You learned | It belongs in | Routed by |
|---|---|---|
| Where the work stands and what to do next | `current-context.md` | every intent |
| A business rule, a filter, a column definition, an answer from the business side | `requirement.md`, `flow.md` | `business` |
| Which code answers a surface, which store or index it reads | `implementation-map.md` | `implementation` |
| The as-built request path through services and stores | `artifacts/runtime-flow.md` | `implementation`, `operations` |
| A step a production release must perform | `prod-checklist.md` — the nine-section contract | `release` |
| The executable procedure for ONE deployment | `releases/golive-NN/` — outside `plans/` | not routed — cite it |
| How to run, watch or repair the thing in an environment | a `topics/` note | `operations` |
| A decision and its reasoning | the decision log (`qa.md`) | not routed — cite it, do not copy it |
| A defect or open question | `issues.md` | not routed — cite it, do not copy it |
| A failed approach — what was tried and why it did not work | `issues.md`, section "Failed approaches"; compaction never removes it | not routed — cite it |
| An approved plan | `work/<NN>-<slug>/plan.md`; hub-level work: `plans/_<topic>-plan.md` | not routed — cite it |

A project may add rows for its own document kinds; it may not move a fact out of the document that
owns it. Rules that follow from this:

- **Work in progress stays in `work/`.** Run scratch (ledger, task briefs, review packages) goes in
  `work/<NN>-<slug>/.sdd/`, which the hub's git ignores. When the run ends, its task reports and
  rulings move next to `plan.md`, `.sdd/` is deleted, and distilled facts move into the owning
  documents above.
- **Do not restate a decision.** The decision log defines it; every other document states the
  behaviour in its own words and cites the identifier parenthetically. Copying the rationale creates
  a second source that will drift.
- **Do not widen a route to compensate for writing in the wrong place.** If a route does not answer
  its question, the answer is missing from the owning document, not from the route.
- **Two intents must never return the same documents.** `doctor` rejects that: it means at least one
  intent has stopped answering its own question.
- **An identifier is a trace key, never the content.** Write the behaviour, then cite the
  identifier, so a reader who loaded only this route still understands the sentence. Identifiers are
  feature-scoped: the same one means different things in different features, so never carry one
  across a feature boundary without naming the feature.

## Writing for retrieval

Agents reach hub text through search hits and single sections, so each piece must stand alone:

- The first line of each document, and of each section, answers the question it serves.
- A heading is self-contained: read alone in a search hit, it still names its subject.
- One owning document per fact (table above); everywhere else links to it.
- When the domain has its own language, add the domain term in parentheses on first use of a
  concept, so a query in either language finds it.
- State an agent must update belongs in a JSON manifest such as `feature.yml`, not in prose.

## Evidence updates

- Record a source revision only after inspecting the corresponding code.
- Reconcile pull request (PR/MR) evidence for every environment when the user reports a merge or
  asks for live status.
- Never infer deployment from a pull request or branch ref.
- Keep unavailable evidence as `unknown`; do not fill gaps from expectation.
- Update `artifacts/runtime-flow.md` after the as-built request path changes.
- Evidence never points at `/tmp/`, `.superpowers/` or another ephemeral path. Copy it into the
  feature's `verification/`, or cite a hub commit and read it back with
  `node .agents/_tools/hub.mjs show <hash> <path>`.

## Required checks

After plan changes:

```bash
node .agents/_tools/hub.mjs doctor
node .agents/_tools/hub.mjs registry check
node .agents/_tools/graph.mjs build     # rewrites _graph.json
node .agents/_tools/hub.mjs lint        # reads _graph.json, so build first
```

`doctor` answers whether the hub is structurally valid: manifests, routes, checklists, runtime
entry files, and the checksums of the tools in `_tools/`. `lint` answers whether it is still true —
broken and ambiguous links (inline ones included), required documents never written, orphans,
headings promising an answer they do not contain, and evidence past its refresh limit. `lint`
reports; it never edits and never commits. Repair each finding as its own reviewed change.

`doctor` enforces the identifier rule on routed documents only. `doctor --all-documents` sweeps
every feature document except `archive/`; treat its output as a cleanup backlog, not a gate.

`plans/_snapshots/` holds manifests only. The snapshot payload is copied outside the hub on purpose,
so a migration that goes wrong cannot have damaged its own backup.

## Compaction

When `lint` reports a document over its budget, apply these steps in order until it fits:

1. **Promote** — a lesson that can become a lint rule, test, schema or hook moves there; the hub
   keeps a one-line pointer.
2. **Distill** — durable facts move to their owning document (§Where to write); duplicates become
   links.
3. **Split** — an over-budget document splits at its H2 headings into `topics/`.
4. **Archive** — finished work moves to `archive/`.
5. **Prune** — only with owner approval. Git history keeps the text; `hub.mjs history` and
   `hub.mjs show` read it back.

Raw verification output (logs, JSON, CSV, text, screenshots) older than 14 days leaves the working
tree for history; the scripts, fixtures and QC tools that reproduce it stay.
`node .agents/_tools/hub.mjs compact <feature> --apply` commits it, removes it, and appends to
`verification/raw-index.md` each file and the commit to read it from. Because it commits, run
`--apply` only when the user asks; without it the command only lists. `lint` reports what is due,
run scratch (`.sdd/`) left untouched for 14 days, and a hub past its storage budget
(`_config/project.json` → `budgets.hubMegabytes`, 20 MB when unset).

