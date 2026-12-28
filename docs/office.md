# The office: decisions and roadmap

The office is the page of `ardhan ui` (`ui/index.html`), and the only one: it replaced the column board. What it shows is described in `reference.md`.

## Decisions

1. It is a view of `/api/board`, not a control plane. It writes which model a role uses, after a review of the change, it pauses or cancels a run, and it takes a yes to a spec, a ship or a resume only as a Windows Hello signature over exactly what was read: a plain button could be pressed by an agent. Answers stay in the chat, the other settings in the files.
2. Movement means recorded work. An idle coworker is still, and Vega walks only while a cross-check runs. A run whose engine is gone shows as stopped, never as work.
3. A worker's claim and a proof never look the same. Only a review's verdict on a criterion shows as proved.
4. The log is made safe before it is stored and lives only as long as the worker, because every poll of the board reads every run record.
5. Several workers of one role share one animal (`×2`) and have one card each.

## Known limits

- The current item comes from the worker's todo list. A worker that updates it late shows the earlier item.
- A test command that names no file (`npm test`) shows only the command's program. Whether that test run passed is not shown: a pipe can hide the exit code.
- A tester's cases read pass or fail only after it ends.
- Workers under the DeepSeek Harness plugin have the current action and checklist, but no log.

## Later, each its own change

1. Run depth by risk: a lighter run for a small change, the full one for a risky change; required checks stay.
2. Walking, sitting and handing over for every coworker; separate rooms when many projects run at once.
3. A dependency view.
4. Schedules, ticket intake and CI triage, only through the integrations Ardhan already has.
