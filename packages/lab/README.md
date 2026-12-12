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

## Mapping

| molab | what a plugin puts there |
|---|---|
| project | the plugin's area (`taskforge`, `superagent`, …) |
| experiment | one kind of work (a question flow, a repository) |
| run | one unit of work, named by its parameters (`batch=…_item=…`) |
| execution `eNN` | one attempt: `execution.json` (status, `executor.dsh_session_id`), `workflow.json` (one journal task per stage), `run.log`, `alive` |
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

- Records are written once; reopening an entity by name reads its id.
- `execution.json` carries only molab's fields; anything else goes in
  `executor`. A sealed execution is never written again; a restart starts a
  new one (`mode: "resume"`, `basedOn`).
- Every write is a temporary file and a rename.
- The derived `index:` blocks are molab's: `molab validate` reports them as
  drift until `molab index sync` rebuilds them.

The protocol values (ids, hashes, directory names) are pinned in
`tests/unit/lab.test.ts` to what molab's own functions return.
