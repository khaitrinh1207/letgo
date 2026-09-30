# Golive NN — <date>

Written once, executed once. Every section holds an action with the evidence to look for, or
`N/A — reason`. A blank section means the session is not ready.

## Scope

The features and deliverables this session ships, each cited as `plans/<feature>` and
`deliverable-id — description`. Their `prod-checklist.md` files are the contract; cite, do not copy.

## Setup the operator performs

| Category | Action | Evidence it happened |
|---|---|---|
| New service | | |
| New endpoint or route | | |
| New environment variable | | |
| Datastore change | | |
| Index | | |

## Rehearsal on the pre-production environment

What was rehearsed, what differed from production, and what the rehearsal could not exercise.
Write the findings back into the sections above.

## Deployment order

Numbered steps, each naming the service, the artifact, and the dependency that fixes its place.

## Validation

The checks that prove the session works in production, with the expected reading of each.

## Rollback

Per step: how to undo it, and what cannot be undone once done.

## Outcome

Filled after execution: what shipped, what was skipped and why, and the evidence written back into
each `feature.yml`.
