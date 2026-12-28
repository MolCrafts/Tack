# @tack/lab

Plugins write their runs, documents and files in molab's on-disk workspace
format, so molab's workbench (`molab serve` on the same directory) shows
them. Nothing here imports or calls molab: the files are the protocol. A
plugin that uses this package moves to another DSH-based host unchanged.

## Where records go

A plugin keeps no root of its own. `resolveWorkspaceRoot(cwd, hostWorkspaces)`
takes the molab workspace enclosing the session's working directory (an
`index.md` with `type: workspace.root`), else the deepest DSH workspace
directory containing it, which `openWorkspace` then makes a workspace root.
A directory whose `index.md` is the project's own is refused: nothing is
written over that file.

## Mapping

| molab | what a plugin puts there |
|---|---|
| project | the plugin's area (`taskforge`, `superagent`, …) |
| experiment | one kind of work (a question flow, a repository) |
| run | one unit of work, named by its parameters (`batch=…_item=…`) |
| execution `eNN` | one attempt: `execution.json` (status, `executor.dsh_session_id`), `workflow.json` (one journal task per stage), `run.log`; its directory is touched while it goes on, which is molab's heartbeat |
| asset | a produced file or directory, in its `<run>--<title>` slot |
| knowledge | a document under `knowledges/` of the workspace, a project, an experiment or a run |

```ts
import { openWorkspace, resolveWorkspaceRoot } from "@tack/lab";

const root = resolveWorkspaceRoot(cwd, dshWorkspaces);
const run = openWorkspace(root!).project("taskforge").experiment("question flow").run({ item: "q1" });
const execution = run.start({ createdBy: { id: "tack", type: "software" }, executor: { dsh_session_id }, tasks: [{ id: "stage01" }] });
const stop = execution.keepAlive();
execution.task("stage01", { status: "running" });
// …
execution.seal("succeeded");
stop();
```

## Rules the writer keeps

- Records are written once; reopening an entity by name reads its id. Two
  names with the same slug are two entities: the later directory ends in a hash
  of its name.
- An asset is made whole beside its slot and then put in its place. The same
  title replaces it and keeps its id; another title that gives the same slot
  gets its own, `<slot>-<hash>` (molab itself refuses such a title, and
  `molab check tree` reports the slot as `asset.slot`).
- `knowledge()` writes no Plan and replaces none.
- A checkout's own git ignores the records (`hideRecords`); a workspace whose
  history molab keeps is left alone, since molab commits them there.
- `execution.json` carries only molab's fields; anything else goes in
  `executor`. A sealed execution is never written again; a restart starts a
  new one (`mode: "resume"`, `basedOn`).
- Every write is a temporary file and a rename.
- The derived `index:` blocks are molab's: `molab check tree` reports them as
  drift until `molab index sync` rebuilds them.

The protocol values (ids, hashes, directory names) are pinned in
`tests/unit/lab.test.ts` to what molab's own functions return.

## Plans

Loaded as a DSH plugin (`tack-lab`, in every profile), this package is the
one writer of molab `Plan` documents. A Plan is created once and then grows
by appended segments; nothing rewrites it.

```ts
import { appendPlan, createPlan, readPlan } from "@tack/lab";

createPlan(root, { host: "projects/polymer", name: "Tg plan", body: "# Tg plan\n…", sources: ["projects/polymer/knowledges/goal.md"], createdBy: "claude-code" });
const plan = readPlan(root, { host: "projects/polymer", name: "Tg plan" });
appendPlan(root, { host: "projects/polymer", name: "Tg plan", title: "Phase II: cooling rates", body: "…", createdBy: "codex", session: "session-…", base: plan.revision });
```

- The first segment is the body the Plan was created with. Each appended
  segment starts with `<!-- tack:plan-segment n=… at=… by=… session=… -->`
  and its `## <title>`; molab renders the comment as nothing.
- Appending keeps the frontmatter and every earlier byte; new sources join
  the trailing relations list (documents as `cites`, everything else as
  `derived_from`, document targets relative to the Plan's folder).
- `base` is the revision the writer read (a hash of the file). A write over
  a newer revision throws `PlanError("conflict")` with the current Plan;
  writes to one file are serialised across processes.
- A create needs at least one source, and refuses an existing name.

The same four operations (`PLAN_OPERATIONS`) back the agent tools
`lab_plan_list / read / create / append`, the command `tack lab plan`, and the
MCP tools of `tack mcp serve`.
