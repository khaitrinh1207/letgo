# <feature>

The narrative entry point. A reader who knows nothing about this feature should finish this file
able to say what it is for and which document answers their next question. It is deliberately not
routed by any intent: routes return the document that owns a question, and this one owns the
orientation.

## What this feature is

Two or three sentences in domain language. Name the users, the screens or jobs involved, and the
decision the feature exists to support. No implementation detail.

## Why it exists

The problem before this work, and what changed for the people affected. Cite the requirement or
decision that started it rather than re-arguing it here.

## Where to read next

| Question | Document |
|---|---|
| Where does the work stand, what is next | `current-context.md` |
| What must the system do, and under which rule | `requirement.md` |
| Which code answers which surface | the `implementation` route |
| What a production release must perform | `prod-checklist.md` |
| Why a decision was made | `qa.md` |
| What is broken or still open | `issues.md` |

## Scope boundary

What this feature deliberately does not cover, and which feature owns that instead. A boundary
written here is what stops the next agent from widening the feature by accident.
