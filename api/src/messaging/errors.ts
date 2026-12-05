/** An error that retrying cannot fix (bad data, unknown SKU, 4xx other than 408/429). Parks immediately. */
export class PermanentError extends Error {
  override name = 'PermanentError';
}

/** The message body is not valid JSON or not a Daloy envelope. */
export class UnparseableMessageError extends PermanentError {
  override name = 'UnparseableMessageError';
}

/** The broker accepted the message but no queue was bound to receive it (it would be dropped). */
export class UnroutableError extends Error {
  override name = 'UnroutableError';
}

/** The broker connection is down and did not come back within the publish timeout. */
export class BrokerUnavailableError extends Error {
  override name = 'BrokerUnavailableError';
}
