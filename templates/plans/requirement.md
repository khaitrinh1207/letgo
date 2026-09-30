# Requirement — <feature>

The business contract. This document answers "what must be true", never "how it is built" and never
"where it is deployed". It is returned by the `business` route, so it is what a reader gets when the
question is a rule rather than a code path.

## Source

Which specification, ticket, or conversation this requirement comes from, cited by stable id rather
than by a versioned filename. Record the date it was read: a requirement extract is point-in-time
and goes stale by design.

## Rules

One numbered rule per behavior, each written so it can be argued true or false against real data.
State the condition, the population it applies to, and the expected result. Where a rule excludes
something, say what and why — an unexplained exclusion is the first thing QC will ask about.

1.
2.

## Definitions

Each domain term used above, defined once. Keep the exact label the business uses, including its
original language, when translating it would change what it selects.

## Deliberately out of scope

Behavior a reader might reasonably expect here and will not find, with the reason. This is the
section that prevents a later agent from "fixing" a rule that was never meant to apply.

## Open questions

Anything the specification does not settle. An open question left visible is safer than an answer
invented to fill the gap; record who must answer it.
