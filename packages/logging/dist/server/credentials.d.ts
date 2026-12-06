/**
 * Scoped ingest credentials.
 *
 * The tenant is derived from the credential, never from the request body:
 * a client cannot claim a tenant it does not own.
 *
 * Two credential shapes are supported:
 *
 *   1. A credential store (`log-ingest-credentials.json`) with one entry per
 *      installation. Tokens are stored as SHA-256 hashes, so the file is safe
 *      to keep in the key directory and a token can be revoked by removing
 *      or revoking its entry.
 *   2. A single shared token (`LOG_INGEST_TOKEN` or the
 *      `log-ingest-token.txt` key file) for a single-tenant deployment. It
 *      maps to the tenant `LOG_INGEST_TENANT` (default `default`).
 *
 * When neither is configured the store is NOT configured: the ingest
 * endpoint then refuses every write (fail closed) instead of accepting
 * anonymous batches.
 *
 * A third property belongs to a credential of a machine: the BINDING. A
 * write credential of a paired machine names the installation it belongs
 * to, and the server compares that binding with the installation of the
 * incoming batch. A label is not authorization, so the binding is a real
 * field and not the free text of `label`. A credential without a binding
 * (the legacy shared token, or a legacy entry of the file) keeps working
 * exactly as before: the binding is enforced only where it exists.
 *
 * The store also owns the MANAGEMENT of the credentials. Issuing a
 * credential returns the plaintext of the token exactly once and only the
 * hash is stored; revoking stops a token; rotating issues a new token for
 * the same binding and invalidates the old one without touching the other
 * credentials of the tenant.
 */
/**
 * The limits of a read credential.
 *
 * A filter is a limit of the CREDENTIAL, not a label of a request: the
 * server applies it, so a querying agent cannot widen its own view by
 * naming another machine in the body.
 */
export interface CredentialFilters {
    /** The installations the credential may see. */
    installationIds?: string[];
    /** The sessions the credential may see. */
    sessions?: string[];
    /** The projects the credential may see. */
    projects?: string[];
}
export interface LogCredential {
    /** Stable id of the credential (safe to log). */
    id: string;
    /** The tenant this credential may write for. */
    tenantId: string;
    /** Human readable label, e.g. "laptop". */
    label?: string;
    /** Allowed scopes, e.g. ["logs:write", "logs:read"]. */
    scopes: string[];
    /** SHA-256 hash of the token, prefixed with the algorithm. */
    tokenHash: string;
    createdAt: string;
    /** Set when the credential was revoked. */
    revokedAt?: string | null;
    /**
     * The machine this credential is bound to.
     *
     * Null (or absent) means "not bound": the credential may present any
     * installation. That is the shape of the legacy shared token and of the
     * legacy entries of the file, and it keeps working.
     */
    installationId?: string | null;
    /** The moment the credential stops working. */
    expiresAt?: string | null;
    /** The limits of a read credential. */
    filters?: CredentialFilters | null;
    /** The credential this one replaces (a rotation). */
    rotatedFrom?: string | null;
}
export interface CredentialFile {
    credentials: LogCredential[];
}
export interface AuthenticatedCredential {
    credentialId: string;
    tenantId: string;
    scopes: string[];
    /** True when the credential came from the shared token. */
    shared: boolean;
    /** The machine the credential is bound to, when it is bound. */
    installationId?: string | null;
    /** The limits of the credential, when it has any. */
    filters?: CredentialFilters | null;
}
export interface LogCredentialStoreOptions {
    /** Path of the credential store file. */
    path?: string;
    /** Environment used for the shared token. */
    env?: Record<string, string | undefined>;
    /** Directory holding the key files. */
    keysDir?: string;
    /** The clock (tests). */
    now?: () => number;
}
export declare const DEFAULT_TENANT_ID = "default";
export declare const LOG_WRITE_SCOPE = "logs:write";
export declare const LOG_READ_SCOPE = "logs:read";
/** The scope of the management of the credentials of a tenant. */
export declare const LOG_ADMIN_SCOPE = "logs:admin";
/** Hash a token the way the store does. */
export declare function hashToken(token: string): string;
/**
 * Generate a cryptographically random token.
 *
 * The prefix makes a token recognizable in a transcript, and the entropy
 * (32 bytes) makes a guess impossible.
 */
export declare function generateCredentialToken(): string;
/** Generate the stable id of a credential. */
export declare function generateCredentialId(): string;
/** The options of an issued credential. */
export interface IssueCredentialOptions {
    /** The tenant the credential belongs to. */
    tenantId: string;
    /** The scopes of the credential. */
    scopes: string[];
    /** The machine the credential is bound to. */
    installationId?: string | null;
    /** Human readable label. */
    label?: string;
    /** The moment the credential stops working. */
    expiresAt?: string | null;
    /** The limits of a read credential. */
    filters?: CredentialFilters | null;
}
/**
 * An issued credential.
 *
 * The `token` is the plaintext. It exists exactly here and exactly once:
 * the store keeps the hash.
 */
export interface IssuedCredential {
    credential: Omit<LogCredential, "tokenHash">;
    token: string;
}
export declare class LogCredentialStore {
    private readonly credentials;
    private readonly shared;
    private readonly path;
    private readonly now;
    private constructor();
    /**
     * Load the store from the credential file and the shared token.
     *
     * A malformed credential file is ignored (and reported through
     * `loadErrors`), never fatal: the endpoint then fails closed.
     */
    static load(options?: LogCredentialStoreOptions): LogCredentialStore;
    /** True when at least one usable credential exists. */
    get configured(): boolean;
    /** The credentials without their token hashes. */
    list(): Omit<LogCredential, "tokenHash">[];
    /**
     * Authenticate a presented token.
     *
     * Returns null when the token is missing, unknown, revoked or expired.
     */
    authenticate(token: string | undefined): AuthenticatedCredential | null;
    /**
     * Issue a credential.
     *
     * The plaintext of the token is returned here and nowhere else: the
     * file keeps the hash only.
     */
    issue(options: IssueCredentialOptions): IssuedCredential;
    /**
     * Revoke a credential.
     *
     * Returns false when the credential does not exist. A revoked
     * credential stops authenticating, and the other credentials of the
     * tenant are untouched.
     */
    revoke(id: string): boolean;
    /**
     * Rotate a credential.
     *
     * The new token keeps the tenant, the scopes, the binding and the
     * filters of the old one and invalidates it. The other credentials of
     * the tenant keep working.
     */
    rotate(id: string): IssuedCredential | null;
    /** True when the credential is past its expiry. */
    private expired;
    /**
     * Write the credential file.
     *
     * The write is atomic (a temporary file and a rename) and the mode of
     * the file is 600: the file holds the hashes of the tokens, and it
     * belongs to the key directory.
     *
     * A store without a path (an in-memory store of a test) keeps its
     * credentials in memory only.
     */
    private persist;
}
/**
 * Extract the bearer token from an Authorization header.
 */
export declare function readBearerToken(header: string | undefined): string | undefined;
//# sourceMappingURL=credentials.d.ts.map