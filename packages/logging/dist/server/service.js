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
import { isPlainObject, isValidInstallationIdValue, validateBatch, } from "../ingest/schema.js";
import { extractIncidents } from "../incidents/schema.js";
import { LOG_ADMIN_SCOPE, LOG_READ_SCOPE, LOG_WRITE_SCOPE, } from "./credentials.js";
import { serverObjectKey } from "./keys.js";
/**
 * A small in-memory limiter.
 *
 * The redemption is the only unauthenticated write of the receiver, so it
 * is rate limited per source. The limiter forgets a source when its
 * window ends, so a long running receiver does not grow without a bound.
 */
class AttemptLimiter {
    maxAttempts;
    windowMs;
    now;
    windows = new Map();
    constructor(maxAttempts, windowMs, now) {
        this.maxAttempts = maxAttempts;
        this.windowMs = windowMs;
        this.now = now;
    }
    allow(key) {
        const now = this.now();
        const window = this.windows.get(key);
        if (!window || window.resetAt <= now) {
            this.windows.set(key, { count: 1, resetAt: now + this.windowMs });
            return true;
        }
        if (window.count >= this.maxAttempts)
            return false;
        window.count += 1;
        return true;
    }
}
export class LogIngestService {
    credentials;
    outbox;
    index;
    incidents;
    incidentIndex;
    limits;
    pairing;
    limiter;
    now;
    constructor(options) {
        this.credentials = options.credentials;
        this.outbox = options.outbox;
        this.index = options.index;
        this.incidents = options.incidents;
        this.incidentIndex = options.incidentIndex;
        this.limits = options.limits ?? {};
        this.pairing = options.pairing;
        this.now = options.now ?? Date.now;
        this.limiter = new AttemptLimiter(options.redemptionLimit?.maxAttempts ?? 10, options.redemptionLimit?.windowMs ?? 5 * 60_000, this.now);
    }
    /** True when the ingest endpoint has at least one usable credential. */
    get configured() {
        return this.credentials.configured;
    }
    /**
     * Authenticate a presented bearer token.
     *
     * The HTTP layer uses it to reject a request before the body is read.
     */
    authenticate(token) {
        return this.credentials.authenticate(token);
    }
    /**
     * The answer of the receiver when the durable queue refuses a batch.
     *
     * A full queue is retryable: the client keeps the batch in its spool
     * and sends it again. A batch that can never be uploaded is refused for
     * good, so the client drops it instead of retrying it forever.
     */
    refusalOf(result) {
        if (result.reason === "too_large") {
            return {
                status: 413,
                body: {
                    error: "the batch is bigger than the receiver accepts",
                    code: "batch_too_large",
                },
            };
        }
        return {
            status: 503,
            body: {
                error: "the queue of the receiver is full",
                code: "queue_full",
                retryable: true,
            },
        };
    }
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
    ingest(body, bearerToken) {
        if (!this.credentials.configured) {
            return {
                status: 503,
                body: { error: "log ingest is not configured", code: "ingest_unconfigured" },
            };
        }
        const auth = this.credentials.authenticate(bearerToken);
        if (!auth) {
            return { status: 401, body: { error: "unauthorized", code: "unauthorized" } };
        }
        if (!auth.scopes.includes(LOG_WRITE_SCOPE)) {
            return { status: 403, body: { error: "forbidden", code: "forbidden" } };
        }
        const validation = validateBatch(body, { limits: this.limits });
        if (!validation.ok) {
            return {
                status: 400,
                body: { error: validation.error.message, code: validation.error.code },
            };
        }
        const incoming = validation.batch;
        // The limits of the credential against the batch: the machine
        // binding and the project limit. A limit belongs to the
        // credential and not to the request, so the server applies it.
        const limited = this.limitFailure(auth, incoming);
        if (limited)
            return limited;
        const batch = {
            tenantId: auth.tenantId,
            installationId: incoming.installationId,
            batchId: incoming.batchId,
            app: incoming.app,
            sentAt: incoming.sentAt,
            records: incoming.records,
        };
        if (incoming.appVersion)
            batch.appVersion = incoming.appVersion;
        if (incoming.hostLabel)
            batch.hostLabel = incoming.hostLabel;
        if (incoming.sessionId)
            batch.sessionId = incoming.sessionId;
        if (incoming.project)
            batch.project = incoming.project;
        try {
            const result = this.outbox.enqueue(batch);
            // The queue refuses a batch it cannot take. The refusal is the
            // answer of the durable queue, so the client is told what it
            // has to do: a full queue is retryable, a batch that can never
            // be uploaded is not.
            if (!result.accepted) {
                return this.refusalOf(result);
            }
            // The durable queue decides what was accepted, and it decides
            // it durably: the key of the batch is a digest of tenant,
            // installation and batch id, and the queue keeps the batch in
            // its pending or done directory until the retention ends.
            //
            // A re-delivered batch (the acknowledgement of the first
            // delivery was lost, so the client presents the same batch
            // again) is therefore ONE delivery. The archive holds it once,
            // so the views of the archive must hold it once too: the
            // metadata index would otherwise answer the query with the
            // same record twice, and the derived incidents would count
            // one occurrence twice.
            if (!result.duplicate) {
                // The metadata index is best effort: a failing index never
                // loses the batch itself. The store counts the failure, so
                // the drift between the queue and the index is visible in
                // the health route instead of silent, and the rebuild can
                // repair it from the durable queue.
                this.index.append(batch, serverObjectKey(batch));
                // The same holds for the derived incidents: they are a view
                // of the batch, never a precondition for accepting it.
                this.recordIncidents(batch);
            }
            return {
                status: 202,
                body: {
                    accepted: batch.records.length,
                    batchId: batch.batchId,
                    duplicate: result.duplicate,
                    tenantId: batch.tenantId,
                    queued: true,
                },
            };
        }
        catch (error) {
            return {
                status: 503,
                body: {
                    error: `log queue unavailable: ${error instanceof Error ? error.message : String(error)}`,
                    code: "queue_unavailable",
                },
            };
        }
    }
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
    limitFailure(auth, batch) {
        if (auth.installationId && auth.installationId !== batch.installationId) {
            return {
                status: 403,
                body: {
                    error: "the credential is bound to another installation",
                    code: "installation_mismatch",
                },
            };
        }
        const projects = auth.filters?.projects;
        if (projects && projects.length > 0 && !projects.includes(batch.project ?? "")) {
            return {
                status: 403,
                body: {
                    error: "the credential may not write this project",
                    code: "project_mismatch",
                },
            };
        }
        return null;
    }
    /**
     * Query the metadata index for the tenant of the caller.
     *
     * The `tenantId` of the request is ignored on purpose - only the
     * credential decides whose records are visible.
     */
    query(params, bearerToken) {
        if (!this.credentials.configured) {
            return {
                status: 503,
                body: { error: "log ingest is not configured", code: "ingest_unconfigured" },
            };
        }
        const auth = this.credentials.authenticate(bearerToken);
        if (!auth) {
            return { status: 401, body: { error: "unauthorized", code: "unauthorized" } };
        }
        if (!auth.scopes.includes(LOG_READ_SCOPE)) {
            return { status: 403, body: { error: "forbidden", code: "forbidden" } };
        }
        const result = this.index.query(this.effectiveQuery(params, auth));
        const body = {
            entries: result.entries,
            hasMore: result.hasMore,
            scannedFiles: result.scannedFiles,
            truncated: result.truncated,
            tenantId: auth.tenantId,
        };
        if (result.nextCursor)
            body.nextCursor = result.nextCursor;
        return { status: 200, body };
    }
    /**
     * The query of the caller, limited by the filters of its credential.
     *
     * A filter is a limit of the CREDENTIAL and not a label of the
     * request: the server applies it, so a querying agent cannot widen
     * its own view by naming another machine in the body.
     */
    effectiveQuery(params, auth) {
        const effective = { ...params, tenantId: auth.tenantId };
        const filters = auth.filters;
        if (!filters)
            return effective;
        const installations = filters.installationIds;
        if (installations && installations.length > 0) {
            if (params.installationId !== undefined) {
                // The request names a machine: it may only be one of the
                // machines of the credential.
                effective.installationId = installations.includes(params.installationId)
                    ? params.installationId
                    : "";
            }
            else {
                effective.installationIds = [...installations];
            }
        }
        const sessions = filters.sessions;
        if (sessions && sessions.length > 0) {
            if (params.sessionId !== undefined) {
                effective.sessionId = sessions.includes(params.sessionId) ? params.sessionId : "";
            }
            else {
                effective.sessions = [...sessions];
            }
        }
        const projects = filters.projects;
        if (projects && projects.length > 0) {
            effective.projects = [...projects];
        }
        return effective;
    }
    /**
     * Derive the incidents of a batch and store them.
     *
     * The tenant comes from the credential that was authenticated, never
     * from the batch itself. A failing store or a failing Qdrant never
     * affects the acceptance of the batch.
     */
    recordIncidents(batch) {
        if (!this.incidents && !this.incidentIndex)
            return;
        const derived = extractIncidents(batch.records, batch.tenantId, batch.installationId);
        if (derived.length === 0)
            return;
        if (this.incidents)
            this.incidents.append(derived);
        if (this.incidentIndex)
            void this.incidentIndex.upsert(derived);
    }
    /**
     * Query the incidents of the tenant of the caller.
     *
     * The `tenantId` of the request is ignored on purpose - only the
     * credential decides whose incidents are visible.
     */
    queryIncidents(params, bearerToken) {
        if (!this.credentials.configured) {
            return {
                status: 503,
                body: { error: "log ingest is not configured", code: "ingest_unconfigured" },
            };
        }
        const auth = this.credentials.authenticate(bearerToken);
        if (!auth) {
            return { status: 401, body: { error: "unauthorized", code: "unauthorized" } };
        }
        if (!auth.scopes.includes(LOG_READ_SCOPE)) {
            return { status: 403, body: { error: "forbidden", code: "forbidden" } };
        }
        if (!this.incidents) {
            return {
                status: 503,
                body: { error: "incident storage is not configured", code: "incidents_unconfigured" },
            };
        }
        const result = this.incidents.query({ ...params, tenantId: auth.tenantId });
        return {
            status: 200,
            body: {
                incidents: result.incidents,
                truncated: result.truncated,
                scannedFiles: result.scannedFiles,
                tenantId: auth.tenantId,
            },
        };
    }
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
    issueCredential(body, bearerToken) {
        const admin = this.requireAdmin(bearerToken);
        if (admin.error)
            return admin.error;
        const input = decodeManagementRequest(body);
        const installationId = isValidInstallationIdValue(input.installationId)
            ? input.installationId
            : null;
        const filters = input.filters ?? null;
        const label = input.label?.trim().slice(0, 64) ?? "";
        const expiresAt = input.expiresAt;
        const issued = this.credentials.issue({
            tenantId: admin.credential.tenantId,
            scopes: manageableScopes(input.scopes),
            installationId,
            filters,
            ...(label ? { label } : {}),
            ...(expiresAt ? { expiresAt } : {}),
        });
        return {
            status: 201,
            body: {
                credentialId: issued.credential.id,
                tenantId: issued.credential.tenantId,
                scopes: issued.credential.scopes,
                installationId: issued.credential.installationId,
                filters: issued.credential.filters,
                token: issued.token,
            },
        };
    }
    /**
     * Issue a pairing invitation.
     *
     * The caller is an administrator of the management and the tenant
     * comes from that credential, never from the body. The plaintext of
     * the invitation travels in this response and nowhere else.
     */
    issueInvitation(body, bearerToken) {
        const admin = this.requireAdmin(bearerToken);
        if (admin.error)
            return admin.error;
        if (!this.pairing) {
            return {
                status: 501,
                body: { error: "pairing is not configured", code: "pairing_unconfigured" },
            };
        }
        const input = decodeManagementRequest(body);
        const installationId = input.installationId;
        if (!isValidInstallationIdValue(installationId)) {
            return {
                status: 400,
                body: {
                    error: "installationId is missing or malformed",
                    code: "invalid_installation_id",
                },
            };
        }
        const label = input.label?.trim().slice(0, 64) ?? "";
        const ttlSeconds = input.ttlSeconds !== undefined && input.ttlSeconds > 0 ? input.ttlSeconds : undefined;
        const issued = this.pairing.issue({
            tenantId: admin.credential.tenantId,
            installationId,
            scopes: manageableScopes(input.scopes),
            ...(label ? { label } : {}),
            ...(ttlSeconds ? { ttlSeconds } : {}),
        });
        return {
            status: 201,
            body: {
                invitationId: issued.invitation.id,
                secret: issued.secret,
                tenantId: issued.invitation.tenantId,
                installationId: issued.invitation.installationId,
                scopes: issued.invitation.scopes,
                expiresAt: issued.invitation.expiresAt,
            },
        };
    }
    /**
     * Redeem a pairing invitation.
     *
     * The invitation IS the credential of the redemption, so this is the
     * only unauthenticated write of the receiver: it is rate limited per
     * source, the invitation is bound to one machine, and its consumption
     * is atomic.
     */
    redeemInvitation(body, source) {
        if (!this.pairing) {
            return {
                status: 501,
                body: { error: "pairing is not configured", code: "pairing_unconfigured" },
            };
        }
        const input = decodeManagementRequest(body);
        const secret = input.invitation;
        if (!secret) {
            return {
                status: 400,
                body: { error: "the invitation is missing", code: "invalid_invitation" },
            };
        }
        const installationId = input.installationId;
        if (!isValidInstallationIdValue(installationId)) {
            return {
                status: 400,
                body: {
                    error: "installationId is missing or malformed",
                    code: "invalid_installation_id",
                },
            };
        }
        if (!this.limiter.allow(source)) {
            return {
                status: 429,
                body: { error: "too many redemption attempts", code: "rate_limited" },
            };
        }
        const result = this.pairing.redeem(secret, { installationId });
        if (!result.ok) {
            return {
                status: redemptionStatus(result.reason),
                body: { error: redemptionMessage(result.reason), code: result.reason },
            };
        }
        const invitation = result.invitation;
        const issued = this.credentials.issue({
            tenantId: invitation.tenantId,
            scopes: manageableScopes(invitation.scopes),
            installationId: invitation.installationId,
            ...(invitation.label ? { label: invitation.label } : {}),
        });
        this.pairing.markCredential(invitation.id, issued.credential.id);
        return {
            status: 200,
            body: {
                credentialId: issued.credential.id,
                tenantId: issued.credential.tenantId,
                installationId: issued.credential.installationId,
                scopes: issued.credential.scopes,
                token: issued.token,
            },
        };
    }
    /**
     * List the credentials of the tenant of the caller.
     *
     * The list never holds a hash and never a token.
     */
    listCredentials(bearerToken) {
        const admin = this.requireAdmin(bearerToken);
        if (admin.error)
            return admin.error;
        const credentials = this.credentials
            .list()
            .filter((credential) => credential.tenantId === admin.credential.tenantId);
        return { status: 200, body: { credentials, tenantId: admin.credential.tenantId } };
    }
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
    rebuildIndex(bearerToken) {
        const admin = this.requireAdmin(bearerToken);
        if (admin.error)
            return admin.error;
        const tenantId = admin.credential.tenantId;
        const batches = this.outbox
            .listPayloads()
            .filter((batch) => batch.tenantId === tenantId);
        const report = this.index.rebuild(batches);
        return { status: 200, body: { ...report, tenantId } };
    }
    /**
     * Revoke a credential of the tenant of the caller.
     *
     * A credential of another tenant is unknown here: the management of
     * one tenant never reaches into another one.
     */
    revokeCredential(body, bearerToken) {
        const admin = this.requireAdmin(bearerToken);
        if (admin.error)
            return admin.error;
        const id = decodeManagementRequest(body).id;
        if (!id) {
            return {
                status: 400,
                body: { error: "the credential id is missing", code: "invalid_credential_id" },
            };
        }
        const known = this.credentials
            .list()
            .find((credential) => credential.id === id && credential.tenantId === admin.credential.tenantId);
        if (!known) {
            return { status: 404, body: { error: "unknown credential", code: "unknown_credential" } };
        }
        this.credentials.revoke(id);
        return { status: 200, body: { id, revoked: true } };
    }
    /**
     * Rotate a credential of the tenant of the caller.
     *
     * The new token keeps the binding and the scopes, and the old token
     * stops working. The other credentials of the tenant are untouched.
     * The plaintext of the new token travels in this response only.
     */
    rotateCredential(body, bearerToken) {
        const admin = this.requireAdmin(bearerToken);
        if (admin.error)
            return admin.error;
        const id = decodeManagementRequest(body).id;
        if (!id) {
            return {
                status: 400,
                body: { error: "the credential id is missing", code: "invalid_credential_id" },
            };
        }
        const known = this.credentials
            .list()
            .find((credential) => credential.id === id && credential.tenantId === admin.credential.tenantId);
        if (!known) {
            return { status: 404, body: { error: "unknown credential", code: "unknown_credential" } };
        }
        const rotated = this.credentials.rotate(id);
        if (!rotated) {
            return { status: 404, body: { error: "unknown credential", code: "unknown_credential" } };
        }
        return {
            status: 200,
            body: {
                credentialId: rotated.credential.id,
                revokedId: id,
                tenantId: rotated.credential.tenantId,
                installationId: rotated.credential.installationId,
                scopes: rotated.credential.scopes,
                token: rotated.token,
            },
        };
    }
    /**
     * Authenticate an administrator of the management.
     */
    requireAdmin(bearerToken) {
        const auth = this.credentials.authenticate(bearerToken);
        if (!auth) {
            return { error: { status: 401, body: { error: "unauthorized", code: "unauthorized" } } };
        }
        if (!auth.scopes.includes(LOG_ADMIN_SCOPE)) {
            return { error: { status: 403, body: { error: "forbidden", code: "forbidden" } } };
        }
        return { credential: auth };
    }
}
/** Decode the body of a management request. */
function decodeManagementRequest(body) {
    if (!isPlainObject(body))
        return {};
    const decoded = {};
    if (typeof body.installationId === "string")
        decoded.installationId = body.installationId;
    if (typeof body.label === "string")
        decoded.label = body.label;
    if (typeof body.expiresAt === "string")
        decoded.expiresAt = body.expiresAt;
    if (typeof body.ttlSeconds === "number")
        decoded.ttlSeconds = body.ttlSeconds;
    if (typeof body.id === "string")
        decoded.id = body.id;
    if (typeof body.invitation === "string")
        decoded.invitation = body.invitation;
    const scopes = stringList(body.scopes);
    if (scopes)
        decoded.scopes = scopes;
    const filters = readFilters(body.filters);
    if (filters)
        decoded.filters = filters;
    return decoded;
}
/**
 * Read the filters of a read credential.
 *
 * The filters are the limits of the credential, and the server applies
 * them: a request never widens them.
 */
function readFilters(value) {
    if (!isPlainObject(value))
        return null;
    const filters = {};
    const installations = stringList(value.installationIds);
    if (installations)
        filters.installationIds = installations;
    const sessions = stringList(value.sessions);
    if (sessions)
        filters.sessions = sessions;
    const projects = stringList(value.projects);
    if (projects)
        filters.projects = projects;
    return Object.keys(filters).length > 0 ? filters : null;
}
/** Read a list of strings. An empty or broken list is undefined. */
function stringList(value) {
    if (!Array.isArray(value))
        return undefined;
    const list = value.filter((entry) => typeof entry === "string");
    return list.length > 0 ? list : undefined;
}
/**
 * The scopes an administrator may hand out.
 *
 * The admin scope is never issued: an administrator that could issue
 * another administrator could escalate its own tenant without a trace.
 */
function manageableScopes(scopes) {
    if (!scopes || scopes.length === 0)
        return [LOG_WRITE_SCOPE];
    const allowed = scopes.filter((scope) => scope === LOG_WRITE_SCOPE || scope === LOG_READ_SCOPE);
    return allowed.length > 0 ? [...new Set(allowed)] : [LOG_WRITE_SCOPE];
}
/** The status of a refused redemption. */
function redemptionStatus(reason) {
    switch (reason) {
        case "expired":
            return 410;
        case "consumed":
            return 409;
        case "installation_mismatch":
            return 403;
        default:
            return 404;
    }
}
/** The message of a refused redemption. */
function redemptionMessage(reason) {
    switch (reason) {
        case "expired":
            return "the invitation has expired";
        case "consumed":
            return "the invitation was already used";
        case "installation_mismatch":
            return "the invitation belongs to another machine";
        default:
            return "unknown invitation";
    }
}
//# sourceMappingURL=service.js.map