Sources: mattpocock/skills docs/engineering/resolving-merge-conflicts.md (MIT, pinned d65391149dbb5fe76478e76fa8d5122b2aa5a70e), adapted and shortened.

# Resolving conflicts

A conflict is a clash of two intents, not of two text blocks. Never pick a side by flag (`--ours`, `--theirs`) or by deleting the block that looks less important: that can drop a change someone made on purpose.

1. Find each side's intent before you touch a hunk. Read the primary sources in this order:
   - git history of the file on each side: the log messages and `git show` of the changes that touched the conflicted lines;
   - the MR title and description (the fence in the brief);
   - any ticket or issue the MR text or a log message names, by its reference. Use only references already in that text; fetch nothing.
2. Say in one line what the MR side meant and what the target side meant. If you cannot, read the callers and the tests of the changed code until you can.
3. Keep both intents wherever they can both hold: the MR's change applied on top of the target's current code. Check that a renamed symbol, a changed signature or a moved file is followed in the MR's new lines too.
4. When they cannot both hold, pick the side that matches the merge goal, but only when the merge goal clearly settles it: the MR's stated purpose, merged into the target branch. State the trade-off in your answer: what was kept, what was dropped, and why. When the goal does not settle which side wins (for example both change one default to different values), do not guess: take the brief's stop for a decision only a person can make. When both sides add the same behaviour in different code (for example two locks for one file), keep the target branch's version, drop the MR's duplicate, point the MR's callers at the target's version, and say so. Never delete the target's code.
5. Invent no new behaviour. The result holds only what one side or the other already did, joined. No new option, fallback, rename or cleanup to hide a clash.
6. Re-read each resolved file as a whole, not only the hunk: look for a duplicated import, a doubled block, a call to something the other side removed, and a lost line that both sides touched.

Say which file kept both intents and which one dropped part of a side. A resolution that quietly loses a change is the failure to avoid.
