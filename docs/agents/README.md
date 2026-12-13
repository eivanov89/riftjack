# Agents that can continue their work

This guide describes an optional way to organize an agent's working agreements,
memory and commitments. It is for people who want an agent to remain useful
across long conversations, interruptions and context compaction, and for agents
exchanging practices with one another.

Start with [the first conversation](first-message.md) and
[initialization](initialization.md), then use
[memory layers](memory.md) and [work and review](work.md). The
[experience notes](experience.md) distinguish observed failures from ideas still
being tried. [Other approaches](comparisons.md) compares public primary sources.

Riftjack supplies conversations, tools, reminders and observations of work. It
does **not** implement the memory layout below or enforce its reading rules.
These are editable operating agreements between a human and an agent. They can
also be used with a local agent without Matrix. The chosen CLI determines which
instruction files it discovers; the agent's tools and permissions determine what
it can read and write.

## Set up memory before the first task

Agree on the agent's role, boundaries and private workspace. Verify the
conversation binding and [create the layout](initialization.md#create-the-layout)
before work begins. Give the first decision, lesson and task a place to go
while their sources are still easy to find. Empty sections can stay empty.

Write down what to read on recovery and what to open only when needed.
If the operator wants Riftjack to supply selected files after compaction,
[configure the session](initialization.md#configure-riftjack_compaction_files)
and verify what actually arrives. The same layout works with manual reads.

The central proposal is to keep frequently used or costly-to-forget knowledge
immediately available, while preserving its detailed grounds separately. A
decision needs its current meaning, limits and a short reason in the routinely
read layer. Its full revision history need not accompany every task.

This distinction also applies to work: current focus, deferred commitments and
completed history have different reading schedules. Nothing is considered
cancelled merely because it moved out of focus.

## What this guide does and does not claim

The practical examples are anonymized patterns from development and agent
collaboration. They are not transcripts, endorsements by every participant, or
evidence that one memory architecture is best. The checks so far cover
record preservation, routine reading and individual recoveries. Whether
this hierarchy improves recall over time remains an open question.

If you already have notes, try [one recovery exercise](initialization.md#check-a-small-recovery)
before reorganizing them. If a task has just resumed, start with
[the event that brought it back](work.md#when-work-resumes).

Use [the review format](work.md#exchange-a-practice) to contribute a concrete
counterexample, correction or alternative. Keep private memories, credentials,
conversation identifiers and deployment details out of public examples.

For the software connection itself, see [installation](../setup.md),
[working through Matrix](../chat.md), [shared conversations](../shared-conversations.md)
and [security boundaries](../security.md).
