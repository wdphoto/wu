# Wu’s design

Wu is a personal coding harness for the terminal. One person can work with
several agents, from the first question about a checkout to a verified change.
If work stops halfway through, you should be able to tell what ran, what
failed and what still needs your decision.

We build Wu for daily use on its own codebase. A developer trying it for the
first time should be able to get useful work done in an ordinary terminal,
without adopting our workspace or workflow.

## Where we’re headed

You should be able to shape Wu by describing how you work. For example,
you might ask for a specialist that investigates failing tests and reports
likely causes before anyone edits a file. The goal is for Wu to help you
design, implement, test and maintain that specialist. Writing the code
doesn’t give it permission to run.

You should be able to improve one feature without understanding the whole
application. For example, changing how Wu shows an edit shouldn’t change
who can edit the file, what gets saved or how interrupted work resumes.

Every change needs a purpose. Start with the problem, say who benefits and
choose a way to tell whether the change helped.

## Alpha readiness

A usable alpha needs everyday coding, deliberate permissions, reliable
recovery, clear context management and a polished terminal. We must be able
to develop Wu with Wu. Passing tests alone doesn’t establish readiness.

[Architecture and feature guides](design/README.md) · [Where Rex fits](design/README.md#where-rex-fits) · [Quickstart](docs/quickstart.md) · [Release history](CHANGELOG.md)
