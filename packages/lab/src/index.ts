/**
 * `@tack/lab`: plugins write their runs, documents and files in molab's
 * on-disk format (workspace · workflow · knowledge), so molab's workbench
 * shows them, without depending on molab: the files are the protocol.
 *
 * Loaded as a DSH plugin (`tack-lab`), it is the one writer of molab Plans:
 * the `lab_plan_*` tools (./plugin.ts).
 * @module @tack/lab
 */
export { hideRecords } from "./hide.js";
export * from "./protocol.js";
export type { AgentRef, AssetInput, AssetRecord } from "./assets.js";
export * from "./workspace.js";
export * from "./plan.js";
export * from "./session.js";
export { apply, directoryScope, inject, type LabConfig, name, PLAN_OPERATIONS, type PlanOperation, type PlanScope, renderResult, runPlanOperation } from "./plugin.js";
export { parseDoc, peekRecord, readDoc, readState, renderDoc, writeAtomic, writeDoc, writeJsonAtomic, type Doc } from "./files.js";
export { readRunView } from "./view.js";
