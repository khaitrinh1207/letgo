# Project scripts

This directory contains **project-specific** or **workspace-specific** operational scripts. Portable
tooling belongs in `_tools/`, which is synchronized from the `letgo` skill and must not be forked
here.

Register each script before agents use it. An unregistered script is one an agent will either avoid
or run without knowing what it touches, and both are worse than a row in this table.

| Script | Purpose | Inputs | Side effects | Environments | Approval |
|---|---|---|---|---|---|
| `reconcile-delivery.mjs` | Read merge-request state from the forge and compare it against what `feature.yml` records | `--feature`, `--repository` | None by default; `--write` updates the manifest | dev, stg | Not needed to read; owner approval to write |

Fill the columns honestly:

- **Side effects** distinguishes a script that reports from one that changes something. Say which
  files or systems it writes, and name the flag that turns writing on.
- **Environments** is where the script may run, not where it happens to work. A script that can
  reach production belongs to a different conversation than one that reads a local database.
- **Approval** states what an agent must ask before running it. "Not needed" is a valid answer and
  should be given when it is true, so the entries that do need approval carry weight.
