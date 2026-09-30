---
relates-to: [plans/_INSTRUCTION]
---

# Project Memory Index — shared hub

Traps that cost an agent a wrong diagnosis, shared across **all** agents (Claude Code, Codex,
Cursor, OpenCode, …). Read these before making assumptions about local workflows, data state, or
prior decisions.

**A new memory may be written for exactly two things:**

1. **A confirmed system defect** — infrastructure, environment, tooling or data behaving in a way
   that will mislead the next agent, established with evidence in-session (a log line, a query
   result, a reproduced failure), never from reasoning alone.
2. **An operating mistake an agent actually made** — the wrong move and what to do instead. An
   operator correction lands here as the same thing seen from the other side.

Everything else stays out: architecture, conventions, how a feature works, design decisions, handy
commands, anything the code or git history already records. Stable repository facts belong in
`context/<repo>/`; per-feature design and decision history belongs in `plans/<feature>/`. When
something feels worth remembering but fits neither case, say so in chat and let the operator decide.

A defect in the project's **own application code** is not case 1: it belongs in the owning feature's
`issues.md`. The exception is one nobody is going to fix — that behaves like an environment defect
and may be recorded here, saying why it will not be fixed.

**Delete a memory the session its defect is confirmed fixed**, along with its index line. A defect
that no longer exists misleads the next agent precisely as much as one nobody recorded.

**Ask the operator before writing.** The hub lives outside the repositories, so a write here is not
reviewed with the code.

**Convention:** one fact per file (kebab-case slug). Body may carry light frontmatter
(`description`, `type`) and link related memories with `[[slug]]`. Declare durable relations in
`relates-to` frontmatter; `node .agents/_tools/graph.mjs build|neighbors` walks them. A memory that
qualifies goes **here**, not in any agent-private memory store. One line per file below — hook only,
content lives in the file.

## Index

**System defects and environment traps** (case 1)

- (none yet)

**Operating mistakes and the operator corrections that followed** (case 2)

- (none yet)
