# Document adapters

Adapters are project-owned readers for external sources such as a document site, local hard copies,
or URLs. They resolve an entry in `../registry.yml` to something readable on this machine. They are
a project extension, not part of the frame: the frame states that a document lives elsewhere and
must be re-fetched, and the adapter is how this project does that.

## Contract

An adapter is any executable. Register it in `_config/project.json` under `documentAdapters` with a
stable `id`, and name that id in each registry entry's `adapter` field. `hub.mjs lint` reports a
registry entry naming an adapter nobody declared.

| Command | Must do |
|---|---|
| `list` | Print every registry entry this adapter serves, with the source's current revision or last-modified date |
| `get <id>` | Fetch if the source changed, convert to readable text, print the local path on stdout |
| `find <keyword>` | Search the source so a missing `locator` can be filled in |

Rules every adapter follows:

- **Read-only at the source.** An adapter never writes back. A specification is owned by the people
  who wrote it, and an agent editing it is a defect, not a feature.
- **Cache outside the workspace.** Converted text is derived data. Keeping it in the repository
  makes a point-in-time copy look like a maintained document.
- **Report the revision it actually read.** The caller records that in `checkedAt` and `revision`.
  An adapter that cannot determine a revision says so rather than inventing one.
- **Fail closed on ambiguity.** Two candidate sources for one id is an error, not a guess.

## Registering one

```json
{
  "documentAdapters": [
    {"id": "sharepoint", "script": ".agents/docs/adapters/sharepoint.py"},
    {"id": "local", "root": ".agents/docs/local"}
  ]
}
```

A `local` adapter needs no script: it serves hard copies for sources that have no reachable system.
Record in the registry entry why the document is served locally, so the exception stays deliberate.
