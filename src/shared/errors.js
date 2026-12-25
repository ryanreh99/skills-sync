// How a command can end other than well: the errors with a meaning of their own, their codes, and the exit codes.
// Tell errors apart by class or `code`, never by message: the wording may change, a code that a script reads may not.

export const EXIT_FINDINGS = 1; // The command did its work and found something to act on, such as drift.
export const EXIT_FAILURE = 2; // The command could not do its work.
export const EXIT_CANCELLED = 130; // The user stopped it. Shells report Ctrl+C with the same number.

/** The command line is wrong or incomplete. */
export class UsageError extends Error {
  code = "usage";
}

/** A command or an option that does not exist, with the closest one that does. */
export class UnknownNameError extends UsageError {
  constructor(subject, { code, suggestion = null }) {
    super(`${subject}.${suggestion ? ` Did you mean '${suggestion}'?` : ""} See: help`);
    this.code = code;
  }
}

/** The user backed out of a question. */
export class CancelledError extends Error {
  code = "cancelled";
}

/** The code `--format json` reports. Errors from Node and from libraries have codes of their own, which are not ours to promise. */
export function getErrorCode(error) {
  return error instanceof UsageError || error instanceof CancelledError ? error.code : "failed";
}
