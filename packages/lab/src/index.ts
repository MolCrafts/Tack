/**
 * `@tack/lab`: plugins write their runs, documents and files in molab's
 * on-disk format (workspace · workflow · knowledge), so molab's workbench
 * shows them, without depending on molab: the files are the protocol.
 * @module @tack/lab
 */
export * from "./protocol.js";
export * from "./workspace.js";
export { parseDoc, readDoc, renderDoc, writeAtomic, writeDoc, type Doc } from "./files.js";
export { readRunView } from "./view.js";
