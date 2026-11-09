# Releases — the production ledger

One folder per production session. `plans/` answers why a feature is built the way it is and where
each deliverable stands; this directory answers **what a production session actually shipped**,
because a merge into the release branch and a production deployment are separated in time.

## The model

- A session is written once, executed once, and never rewritten. When the newest session has been
  deployed, open a new folder from [`_TEMPLATE/`](_TEMPLATE/checklist.md).
- Per-deliverable merge, deployment and QC state lives in each feature's `feature.yml` and is read
  with `hub.mjs status <feature>`; when the ledger and a manifest disagree, the manifest wins. The
  ledger owns the one fact a manifest cannot express: which session a piece of work belongs to.
- A tag, an image or a merged pull request is not a deployment, and a deployment is not QC. A cell without
  evidence stays `unknown`.
- Each feature's `prod-checklist.md` is the contract a session executes. A session cites it and
  never copies it.

## Layout

```
releases/
├── README.md          this ledger
├── _TEMPLATE/         skeleton for a new session
└── golive-NN/
    └── checklist.md   what the operator does, in order, with the evidence to look for
```

A project adds its own files to a session — a datastore runbook, a read-only checker — and names
them in its instruction file.

## Ledger

| Session | Date | Features shipped | Release identifier | Deployed | Verified |
|---|---|---|---|---|---|
| (none yet) | | | | | |

`Release identifier` is whatever the project uses to say what was built — a tag, or the merge
commits when no tag was cut. Write `none` when the decision was not to cut one; a blank cell means
the decision is still pending.
