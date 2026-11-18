/** Every failure paper-core reports on purpose carries a stable code. */
export type PaperCoreErrorCode =
  | "EXTRACTOR_UNAVAILABLE"
  | "EXTRACTOR_FAILED"
  | "ID_UNSTABLE"
  | "INVALID_INPUT"
  | "LINK_REJECTED"
  | "LEDGER_RULE"
  | "RESIDUAL_RULE"
  | "NOT_FOUND";

export class PaperCoreError extends Error {
  readonly code: PaperCoreErrorCode;
  readonly detail: unknown;

  constructor(code: PaperCoreErrorCode, message: string, detail?: unknown) {
    super(message);
    this.name = "PaperCoreError";
    this.code = code;
    this.detail = detail;
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
