# The office: decisions and roadmap

The office is the page of `ardhan ui` (`ui/index.html`), and the only one: it replaced the column board. What it shows is described in `reference.md`.

## Decisions

1. It is a view of `/api/board`, not a control plane. It writes which model a role uses, after a review of the change, it pauses or cancels a run, and in Orca it takes the user's click on a waiting run (a spec, answers, a ship, a resume, a review post) as the yes to exactly what was read. Only the Orca plugin's worker can send that click: an agent can press any plain button or route, and the hook and the CLI refuse an agent that starts a board of its own. A program that can control Orca's window or write `~/.ardhan`, or that gets past both checks, can still get around this. The other settings stay in the files.
2. A coworker is at its desk and types only for recorded work. Without work it leaves the desk: coffee, a book, plants, a nap on the sofa. It never idles or sleeps at a desk, so its place tells the two apart, and its tooltip says "idle". Vega carries a cross-check to Prism and back. A step of Ardhan's own (setup, checks) is Echo's work, so somebody is always at work while a run moves. An animal holds a book only while it reads; one whose art cannot type works on a laptop. With the art paused or reduced motion everyone stands where they belong. A run whose engine is gone shows as stopped, never as work.
3. A worker's claim and a proof never look the same. Only a review's verdict on a criterion shows as proved.
4. The log is made safe before it is stored and lives only as long as the worker, because every poll of the board reads every run record.
5. Several workers of one role share one animal (`×2`) and have one card each.
6. The page is plum, the art's own backdrop. What floats over it (dialogs, dropdowns, the signs in the room) and what waits for the user is walnut with a brass edge, like the room. Gold fills only the one main action; a chosen tab has a gold word. Motion is short, shows what opened or changed, and is off with reduced motion.
7. A dropdown is the browser's own `<select>`, drawn by the page (`appearance: base-select`). A browser without it shows its own list, with the same choices and keys.
8. Running work is said in words: a phase and one sentence, built once in the read model (`src/board.js`) from the step's key, round and task. The page keeps no table of its own.
9. "Live" follows this computer's clock and the usual season of its time zone, not the real weather: no service, location or new picture. The picture changes at one moment (the two rooms differ, so a crossfade would show furniture twice) and the tint carries the smooth part.

## Known limits

- The current item comes from the worker's todo list. A worker that updates it late shows the earlier item.
- A test command that names no file (`npm test`) shows only the command's program. Whether that test run passed is not shown: a pipe can hide the exit code.
- A tester's cases read pass or fail only after it ends.
- Workers under the DeepSeek Harness plugin have the current action and checklist, but no log.

## Later, each its own change

1. Run depth by risk: a lighter run for a small change, the full one for a risky change; required checks stay.
2. Handing over work between coworkers; separate rooms when many projects run at once.
3. A dependency view.
4. Schedules, ticket intake and CI triage, only through the integrations Ardhan already has.
