/** An error that retrying cannot fix (bad data, unknown SKU, 4xx other than 408/429). Parks immediately. */
export class PermanentError extends Error {
  override name = 'PermanentError';
}

/** The message body is not valid JSON or not a Daloy envelope. */
export class UnparseableMessageError extends PermanentError {
  override name = 'UnparseableMessageError';
}
