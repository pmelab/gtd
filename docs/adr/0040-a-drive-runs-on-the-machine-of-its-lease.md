# A drive runs on the machine of its lease, not of its worktree

Status: accepted. Amends ADR 0035: a drive no longer runs where its worktree is.
Touches ADR 0034 and ADR 0037: a machine can hold no space and run only legs.

After ADR 0035, a drive runs on the machine of its project's space, so a process
can move only while that machine is awake. When a laptop sleeps, its space's
gates cannot be answered and its items cannot be triaged. But a process keeps
its whole state in the history of its process branch (ADR 0002) and its driver
in its pin (ADR 0019, ADR 0032). A process at rest can continue on any machine
that has its branch.

We decided that the supervisor places each **leg** of a process on a machine.
The worktree, its gates and its space process stay on the space's machine. Only
the driver moves.

1. **A leg** is one driver (`gtd drive`) of one process on one machine, from a
   wake (dispatch, a signal, a Proceed, an orphan restart) to the next rest that
   needs no driver (a human gate, a wait for a signal, idle, an error, a stall).
   At that rest the leg hands back to the box. Every gate is answered on the
   box.
2. **The supervisor places legs.** At each wake it picks a machine, starts the
   leg there and takes the hand-back. The workspace config only names machines,
   capabilities and needs.
3. **Capabilities and needs.** A machine declares capabilities, such as `xcode`
   or `ios-device`; its own name is a capability too. A project declares the
   needs of all its processes, and a workflow of a project may add needs. A
   project that declares no needs needs the box's name, so it stays on the box.
   An empty list means any machine. A leg runs only on a machine that has all
   its needs. Needs live in the workspace config, not in the pin. Per-step needs
   are out of scope.
4. **Placement order.** Among the machines that fit and have a free drive slot
   (`machines.<m>.maxDrives`), the supervisor prefers the machine of the
   process's last leg, then the box. When no machine fits, the process waits in
   the queue with a reason, such as `waiting for a machine with xcode`.
5. **A working copy per leg.** Each project has a persistent bare mirror on a
   machine. Each leg adds its own worktree from that mirror and removes it at
   the hand-back. The box's worktree stays and follows every commit that the leg
   pushes: the supervisor sets `receive.denyCurrentBranch=updateInstead` in the
   box's repository when it commits the lease, so git itself moves the
   worktree's files, index and HEAD with the ref.
6. **A git channel without ssh.** The box serves git on a Unix socket that it
   forwards to the machine. A leased driver pushes after each landing, with
   `--atomic --force-with-lease`: the process branch, the user branch and
   `refs/gtd/*`. Nothing of a leg goes to a shared remote (ADR 0011).
7. **One driver per process is a lease in the history.** Before a leg on another
   machine starts, the supervisor commits a **lease** commit on the process
   branch (`gtd(check): leg → mbp`, with a `Gtd-Leg` trailer that holds the leg
   id and the machine). The leg ends with a **hand-back** commit. Replay reads
   both, but they are not steps. Every driver reads the open lease and drives
   only if it is the leg that the lease names, so a `gtd drive` started by hand
   on the box stops too. Only a pin that knows lease commits can take legs. A
   leg on the box writes no lease: it drives as before. A leased driver exits at
   a human gate; it does not wait in its pane.
8. **Take back.** The person can take a leg back from the dashboard. The box
   writes the hand-back commit, and the process rests at the last commit that
   the leg pushed; work the leg did not push is lost. gtd never rewrites history
   (ADR 0007), so the leg's later pushes are not fast-forwards and are refused.
   A refused push ends the leg, which removes its worktree.
9. **A machine that goes away.** A leg pauses when its machine sleeps and
   continues when it wakes. There is no timeout. The dashboard shows
   `leg on mbp, unreachable since …`. A leg that crashes before its hand-back
   looks the same; Take back handles both.
10. **The person's view.** A leg's pane opens on the machine's rex server. The
    supervisor's socket is forwarded to the machine, so the leg reports its
    status as a driver on the box does. The dashboard shows `leg on mbp` with a
    link to the pane. An agent session does not resume across machines: a turn
    that was cut off starts a fresh session on the next leg.
11. **Stacks on a leg.** A leg brings up its project's service stack in its
    worktree on the machine and stops it at the hand-back. The stack starts
    fresh in each leg; nothing is kept. A hold keeps a stack up only on the box.

## Considered options

- **Single steps on the machine**, with the driver on the box: an agent turn
  edits files and builds in one tree, so every step would need a sync.
- **The driver waits at a human gate on the machine**: the machine must be awake
  to answer the gate, and the gate's document is not on the box.
- **A wrapper around `gtd drive`**, with gtd unaware of legs: the supervisor
  already owns the limits and every driver start, and one place must make sure
  that only one driver runs.
- **A shared remote (GitHub) as the exchange for a leg's commits**: ADR 0011
  forbids a pushed ref that names gtd.
- **A detached box worktree during a leg**: a push could then never be refused
  for a change in that worktree, but the supervisor would have to move the
  worktree after each push and put it back on its branch at the hand-back, and
  `gtd next` reads the process from the branch that is checked out.
  `updateInstead` refuses a push while the worktree has uncommitted changes,
  which protects a person's edit there.
- **ssh from the machine to the box with a `git-shell` key**: simpler, but a
  second transport beside rex.
- **A copy of the workspace on each machine**: the machine should know nothing
  beyond what a leg needs.
- **A lease file in the box worktree's git directory**, checked by a pre-receive
  hook: no commits in the history, but a second record beside it, and a hook
  that must know every leg. The lease commit keeps the history the only state
  (ADR 0002), at two commits per leg.
- **Stacks out of scope**: a project with a stack must be able to run legs on
  another machine too.

## Consequences

- A machine can hold no space: it has `rex`, `maxDrives` and `capabilities`, and
  runs only legs.
- `gtd next`, the history view and the dashboard show lease and hand-back
  commits, but the rest and next step of a process are the same as without them.
  A hand-back without a lease, or a lease while one is open, is an error in the
  history.
- A pin built before lease commits cannot drive a leased process. The supervisor
  checks the pin before it places a leg away from the box.
- A workspace with no capabilities and no needs places every leg on the box and
  drives as before.
- While a machine sleeps, its legs pause and new legs that only it fits wait;
  the space stays usable on the box.
