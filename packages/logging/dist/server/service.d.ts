/**
 * The log ingest service.
 *
 * The HTTP handler is a thin adapter around this class, so the whole ingest
 * and query policy is testable without a socket:
 *
 *   - authentication happens BEFORE the body is parsed,
 *   - the tenant comes from the credential, never from the request body,
 *   - a batch is only acknowledged after it is durably queued,
 *   - a query is always scoped to the tenant of the caller.
 */
import { type BatchValidationLimits } from "../ingest/schema.js";
import { type LogIncident } from "../incidents/schema.js";
import { type AuthenticatedCredential, type LogCredentialStore } from "./credentials.js";
import type { LogIndexStore, LogQueryParams, LogQueryResult } from "./index-store.js";
import type { IncidentQueryParams, IncidentStore } from "./incident-store.js";
import type { IncidentQdrantWriter } from "./incident-qdrant.js";
import type { LogOutbox } from "./outbox.js";
import type { PairingInvitationStore } from "./pairing.js";
export interface IngestSuccess {
    accepted: number;
    batchId: string;
    duplicate: boolean;
    tenantId: string;
    queued: true;
}
export interface IngestFailure {
    error: string;
    code: string;
    /**
     * True when the client may send the batch again.
     *
     * A full queue is retryable: the client keeps the batch in its spool.
     * A batch that can never be uploaded is not.
     */
    retryable?: boolean;
}
export interface IngestResult {
    status: number;
    body: IngestSuccess | IngestFailure;
}
export interface QuerySuccess {
    entries: LogQueryResult["entries"];
    nextCursor?: string;
    hasMore: boolean;
    scannedFiles: number;
    truncated: boolean;
    tenantId: string;
}
export interface LogIngestServiceOptions {
    credentials: LogCredentialStore;
    outbox: LogOutbox;
    index: LogIndexStore;
    /** Durable storage of the derived incidents. Optional. */
    incidents?: IncidentStore;
    /** Searchable view of the incidents. Optional. */
    incidentIndex?: IncidentQdrantWriter;
    /** Validation limits for an inbound batch. */
    limits?: Partial<BatchValidationLimits>;
    /**
     * The pairing invitations of the receiver.
     *
     * Without it the receiver has no pairing: the routes of the pairing
     * refuse with a clear status instead of pretending to work.
     */
    pairing?: PairingInvitationStore;
    /** The rate limit of the redemption attempts. Optional. */
    redemptionLimit?: {
        maxAttempts: number;
        windowMs: number;
    };
    /** The clock (tests). */
    now?: () => number;
}
/** The result of an operation of the management of the credentials. */
export interface ManagementResult {
    status: number;
    body: Record<string, unknown>;
}
export interface IncidentQuerySuccess {
    incidents: LogIncident[];
    truncated: boolean;
    scannedFiles: number;
    tenantId: string;
}
export declare class LogIngestService {
    private readonly credentials;
    private readonly outbox;
    private readonly index;
    private readonly incidents;
    private readonly incidentIndex;
    private readonly limits;
    private readonly pairing;
    private readonly limiter;
    private readonly now;
    constructor(options: LogIngestServiceOptions);
    /** True when the ingest endpoint has at least one usable credential. */
    get configured(): boolean;
    /**
     * Authenticate a presented bearer token.
     *
     * The HTTP layer uses it to reject a request before the body is read.
     */
    authenticate(token: string | undefined): AuthenticatedCredential | null;
    /**
     * The answer of the receiver when the durable queue refuses a batch.
     *
     * A full queue is retryable: the client keeps the batch in its spool
     * and sends it again. A batch that can never be uploaded is refused for
     * good, so the client drops it instead of retrying it forever.
     */
    private refusalOf;
    /**
     * Accept a batch.
     *
     * The status codes matter:
     *   503 - no credential is configured (fail closed), the queue is
     *         unavailable, or the queue is full (the code `queue_full`).
     *         The client keeps the batch in its spool and sends it again.
     *   413 - the batch can never be uploaded (the code `batch_too_large`).
     *         The client drops it instead of retrying it forever.
     *   401 - the credential is missing or unknown.
     *   403 - the credential may not write.
     *   400 - the batch does not match the schema.
     *   202 - the batch is durably queued.
     */
    ingest(body: unknown, bearerToken: string | undefined): IngestResult;
    /**
     * The limits of the credential against a batch.
     *
     * The machine binding and the project limit belong to the
     * credential, and the server applies them: a label is not
     * authorization, and a request never widens a limit.
     *
     * A credential without a limit (the legacy shared token and the
     * legacy entries of the file) keeps working exactly as before.
     */
    private limitFailure;
    /**
     * Query the metadata index for the tenant of the caller.
     *
     * The `tenantId` of the request is ignored on purpose - only the
     * credential decides whose records are visible.
     */
    query(params: Omit<LogQueryParams, "tenantId">, bearerToken: string | undefined): {
        status: number;
        body: QuerySuccess | IngestFailure;
    };
    /**
     * The query of the caller, limited by the filters of its credential.
     *
     * A filter is a limit of the CREDENTIAL and not a label of the
     * request: the server applies it, so a querying agent cannot widen
     * its own view by naming another machine in the body.
     */
    private effectiveQuery;
    /**
     * Derive the incidents of a batch and store them.
     *
     * The tenant comes from the credential that was authenticated, never
     * from the batch itself. A failing store or a failing Qdrant never
     * affects the acceptance of the batch.
     */
    private recordIncidents;
    /**
     * Query the incidents of the tenant of the caller.
     *
     * The `tenantId` of the request is ignored on purpose - only the
     * credential decides whose incidents are visible.
     */
    queryIncidents(params: Omit<IncidentQueryParams, "tenantId">, bearerToken: string | undefined): {
        status: number;
        body: IncidentQuerySuccess | IngestFailure;
    };
    /**
     * Issue a credential.
     *
     * The administrator of the tenant issues it; the tenant comes from
     * the credential of the administrator and never from the body. The
     * plaintext of the token travels in this response and nowhere else.
     *
     * The scopes are limited to the reading and the writing of the logs:
     * an administrator never hands out the administration itself.
     */
    issueCredential(body: unknown, bearerToken: string | undefined): ManagementResult;
    /**
     * Issue a pairing invitation.
     *
     * The caller is an administrator of the management and the tenant
     * comes from that credential, never from the body. The plaintext of
     * the invitation travels in this response and nowhere else.
     */
    issueInvitation(body: unknown, bearerToken: string | undefined): ManagementResult;
    /**
     * Redeem a pairing invitation.
     *
     * The invitation IS the credential of the redemption, so this is the
     * only unauthenticated write of the receiver: it is rate limited per
     * source, the invitation is bound to one machine, and its consumption
     * is atomic.
     */
    redeemInvitation(body: unknown, source: string): ManagementResult;
    /**
     * List the credentials of the tenant of the caller.
     *
     * The list never holds a hash and never a token.
     */
    listCredentials(bearerToken: string | undefined): ManagementResult;
    /**
     * Rebuild the metadata index of the tenant of the caller.
     *
     * The durable queue holds the truth of what was accepted: the payload
     * of every accepted batch stays in the queue until the retention ends.
     * The rebuild re-derives the entries of those batches, so a write of
     * the index that failed is repaired, and it never doubles an entry.
     *
     * The batches of another tenant are never touched: the payload
     * carries its own tenant, and only the payloads of the tenant of the
     * caller are rebuilt.
     */
    rebuildIndex(bearerToken: string | undefined): ManagementResult;
    /**
     * Revoke a credential of the tenant of the caller.
     *
     * A credential of another tenant is unknown here: the management of
     * one tenant never reaches into another one.
     */
    revokeCredential(body: unknown, bearerToken: string | undefined): ManagementResult;
    /**
     * Rotate a credential of the tenant of the caller.
     *
     * The new token keeps the binding and the scopes, and the old token
     * stops working. The other credentials of the tenant are untouched.
     * The plaintext of the new token travels in this response only.
     */
    rotateCredential(body: unknown, bearerToken: string | undefined): ManagementResult;
    /**
     * Authenticate an administrator of the management.
     */
    private requireAdmin;
}
//# sourceMappingURL=service.d.ts.map