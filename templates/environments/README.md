# Environment capability matrix

Record implementation constraints by resource, not as isolated environment narratives. This
directory answers "what will this environment let the design do". Per-feature delivery state does
not belong here — it belongs in each feature's `feature.yml`.

| Resource | DEV | STG | PROD | Evidence | Observed at | Design impact |
|---|---|---|---|---|---|---|
| Application topology | unknown | unknown | unknown | unknown | unknown | Reconcile before capacity-sensitive design. |
| Request timeout | unknown | unknown | unknown | unknown | unknown | A path slower than the shortest timeout fails only where that timeout is lowest. |
| Datastore size | unknown | unknown | unknown | unknown | unknown | A query acceptable on DEV volumes may not be on PROD volumes. |
| Connection budget | unknown | unknown | unknown | unknown | unknown | Pool sizes multiply by replica count; the budget is per cluster, not per pod. |

Use `unknown`; never copy PROD assumptions into DEV or STG. A Git ref does not prove deployment.
The columns and labels here use the default environments; a hub that declares its own in
`_config/project.json` `environments` uses those ids, in upper case, instead.

## Evidence labels

Every claim carries how it was established:

| Label | Means | Expires after |
|---|---|---|
| `[DEV 2026-03-14]` `[STG …]` `[PROD …]` | A value measured in that environment on that date | 30 days (`measurementDays`) |
| `[PROD 2026-03-14 infra]` | Infrastructure shape observed on that date — topology, members, a configured limit | 90 days (`infrastructureDays`) |
| `[PROD 2026-03-14 history]` | A record of what was seen then, stated as history, not as the value today | Never — it claims nothing about now |
| `[REPO path/to/file.ts:12]` | A default declared in source | Never — it asserts the default, not the running value |
| `[UNKNOWN]` | Not established; say which source would settle it | — |

Two environments sharing one observation write `[DEV/STG 2026-03-14]`. A note may follow a comma —
`[PROD 2026-03-14 infra, read on a secondary]` — and the label is still checked.

Two shapes are reported as weak metadata because they can never expire: an environment label with
no date (`[PROD]`) and a repository citation with no location (`[REPO]`). The first hides when the
value was seen; the second cannot be checked against source, which is the only thing it claims.

A dated label does not get weaker with age; it gets **wrong**, silently, while still reading as
fact. `hub.mjs lint` reports labels past their limit. When one expires, re-observe it, lower the
claim to `[UNKNOWN]` with the reason, or mark it `history` if the sentence only records what was
seen then. Do not leave it standing because it was true once.

Override the limits per hub in `_config/project.json`:

```json
{
  "evidenceFreshness": {
    "measurementDays": 30,
    "infrastructureDays": 90,
    "documentDays": 180,
    "infrastructureDocuments": ["environments/infrastructure.md"]
  }
}
```

`infrastructureDocuments` sets the default class for a whole document; a label's own class wins
over it, so a measurement inside the infrastructure document still ages as a measurement.

A `[REPO …]` label is never proof of a deployed value. An environment that overrides the default
makes the source correct about the code and wrong about the environment at the same time.
