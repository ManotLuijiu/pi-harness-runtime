/**
 * The refusal of a transport.
 *
 * A refusal is not a failure: the transport answered, and the answer says
 * that the batch was not accepted. Two kinds of refusal exist:
 *
 *   - a retryable one (the receiver is busy, the service is down): the
 *     batch stays in the local spool and is sent again later.
 *   - a permanent one (the batch is bigger than the receiver accepts): the
 *     batch can never be accepted, so retrying it would block the spool
 *     forever and every later batch with it. The client drops it and
 *     counts it, so the loss is visible instead of silent.
 *
 * The statuses that refuse the batch itself are the permanent ones. A
 * refused credential or a refused schema is a moment of the receiver, not
 * a verdict about the batch, so it stays retryable and the evidence is
 * kept. The status that means "this batch can never be uploaded" is the
 * permanent one: the receiver cannot take a batch that is bigger than it
 * accepts, and sending it again would fail the same way forever.
 */
/** The statuses that refuse the batch itself. */
const PERMANENT_STATUSES = new Set([413]);
export class LogTransportRefusal extends Error {
    /** The status the transport answered with. */
    status;
    /** True when the batch may be sent again later. */
    retryable;
    constructor(status, message) {
        super(message ?? `the transport refused the batch with HTTP ${status}`);
        this.name = "LogTransportRefusal";
        this.status = status;
        this.retryable = !PERMANENT_STATUSES.has(status);
    }
}
/**
 * True when the error is a refusal that will not change.
 *
 * A network error is not a refusal: it may succeed later, so the batch
 * stays in the spool.
 */
export function isPermanentRefusal(error) {
    return error instanceof LogTransportRefusal && !error.retryable;
}
//# sourceMappingURL=refusal.js.map