# Follow-up runs (`run --continue`) — checks before ship

- Check the planner's spec against the goal for exact design values (font sizes, colours, sizes). The planner can drop one (it dropped "16px" for a heading), and the run still goes READY. Diff the spec's numbers against the goal before the run starts, and again against the mockup at READY.
- The final real-test manifest after a repair round can hold only the re-tested cases. The earlier round's files may be gone. Note which ACs have no proof at the final head, and either run them in the main chat or say so.
- `ship-preview` on a continued run gives the earlier phase only its Summary and To-do, not its real-test proof. After ship (with the user's yes), insert the earlier run's `mr-section.md` (already uploaded URLs) as "Phase N real test proof" before the `<!-- ardhan:begin <RUN> -->` marker via the MR API. Add one line saying which shots show UI that a later phase replaced.
- The generated Summary can carry local paths (for example a mockup under a home folder). Check the preview for `/home/` before showing it and swap in a neutral reference.
- A `unit` "already failing before any change" note in a fresh worktree has been a false alarm every time so far. Confirm at READY by running the tests yourself.
