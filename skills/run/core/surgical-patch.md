Sources: caveman skills/surgical-patch (Apache-2.0), extended with repair-round notes.

# Surgical patch

Reproduce the failure first when cheap; otherwise capture the strongest evidence you have.

- Trace the symptom to the mechanism that owns it.
- Change the narrowest layer that owns the wrong behavior.
- Preserve unrelated behavior and other people's changes.
- No cleanup, renaming or abstraction outside the fix.
- Add only regression proof that fits the task.

In a repair round:
- Take each finding on its own. Fix the stated defect, not a nearby one.
- Check the sibling call paths for the same flaw and fix the class once, in the shared code.
- Add the test that would have caught the finding, then see it pass.
- If a finding is wrong, show the evidence in your reply instead of changing code.

Run the focused proof plus the nearest affected gate. Stop when the failure is fixed and the regression proof passes.
