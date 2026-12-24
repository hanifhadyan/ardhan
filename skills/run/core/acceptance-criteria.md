Sources: ECC skills/intent-driven-development (MIT), shortened; manual versus agent-checkable split is new.

# Acceptance criteria

Write criteria an agent can check, not hopes.

- Read the repo first for technical facts: current behavior, conventions, test commands. Ask only what the repo cannot answer.
- Business rules, compliance, pricing, retention and target users come from the user or a product document, never from code or names. List unproven ones as assumptions.
- One outcome per criterion: starting condition, trigger, expected observable result, and what must not happen.
- Name the check for each: a test file and name, a command with its expected output, or a probe. Words like "correct", "secure", "fast", "robust" need a measurable threshold, or the criterion is marked manual.
- Mark each criterion agent-checkable or manual (real device, visual review, third-party account, production data). An agent cannot prove a manual one: do not write it as a checkbox in the Acceptance criteria list; put it under Risks for the human.
- For sign-in or sessions, deletes, once-per-period locks or async requests, add criteria for state that can change under the user: another account or a sign-out while the view is open, a late response after a newer one, a retry that must not change mode, a storage write that fails, a remount after a delete.
- For a screen change, name the view's main action, any destructive action, every state the screen has and the real target width (a 320 px popup, a phone), and write Real test cases for those states.
- Cover only boundaries that apply: bad input rejected, access limits, stored data or migration effects, public contract compatibility, failure and retry behavior, repeated or concurrent calls, accessibility.
- State scope: goal in one sentence; In (files and behavior to deliver); Out (tempting adjacent work). Assumptions and blocking decisions go under Risks, not in Scope.
- Name every file, caller, test and fixture the change must reach, so no criterion hides a second place to edit.
- Keep the list short: 3 to 7 for a small change. Go longer only for security, data, migration or cross-system work.
- A criterion that cannot hold for an architectural reason is revised in the open: mark it revised and say why. Never drop it quietly.
