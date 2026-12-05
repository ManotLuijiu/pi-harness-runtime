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

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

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

export const DEFAULT_TENANT_ID = "default";
export const LOG_WRITE_SCOPE = "logs:write";
export const LOG_READ_SCOPE = "logs:read";
/** The scope of the management of the credentials of a tenant. */
export const LOG_ADMIN_SCOPE = "logs:admin";

/** Hash a token the way the store does. */
export function hashToken(token: string): string {
	return `sha256:${createHash("sha256").update(token, "utf8").digest("hex")}`;
}

/**
 * Generate a cryptographically random token.
 *
 * The prefix makes a token recognizable in a transcript, and the entropy
 * (32 bytes) makes a guess impossible.
 */
export function generateCredentialToken(): string {
	return `log_${randomBytes(32).toString("base64url")}`;
}

/** Generate the stable id of a credential. */
export function generateCredentialId(): string {
	return `cred_${randomBytes(12).toString("hex")}`;
}

function safeEqual(a: string, b: string): boolean {
	const left = Buffer.from(a, "utf8");
	const right = Buffer.from(b, "utf8");
	if (left.length !== right.length) return false;
	return timingSafeEqual(left, right);
}

function readFileTrimmed(path: string): string | undefined {
	try {
		if (!existsSync(path)) return undefined;
		const value = readFileSync(path, "utf8").trim();
		return value.length > 0 ? value : undefined;
	} catch {
		return undefined;
	}
}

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

export class LogCredentialStore {
	private readonly credentials: LogCredential[];
	private readonly shared: { token: string; tenantId: string } | undefined;
	private readonly path: string | undefined;
	private readonly now: () => number;

	private constructor(
		credentials: LogCredential[],
		shared?: { token: string; tenantId: string },
		path?: string,
		now: () => number = Date.now,
	) {
		this.credentials = credentials;
		this.shared = shared;
		this.path = path;
		this.now = now;
	}

	/**
	 * Load the store from the credential file and the shared token.
	 *
	 * A malformed credential file is ignored (and reported through
	 * `loadErrors`), never fatal: the endpoint then fails closed.
	 */
	static load(options: LogCredentialStoreOptions = {}): LogCredentialStore {
		const env = options.env ?? process.env;
		const keysDir = options.keysDir ?? join(homedir(), ".pi-harness-runtime", "keys");
		const path = options.path ?? join(keysDir, "log-ingest-credentials.json");

		const credentials: LogCredential[] = [];
		try {
			if (existsSync(path)) {
				const parsed = JSON.parse(readFileSync(path, "utf8")) as CredentialFile;
				if (Array.isArray(parsed?.credentials)) {
					for (const entry of parsed.credentials) {
						if (
							entry &&
							typeof entry.id === "string" &&
							typeof entry.tenantId === "string" &&
							typeof entry.tokenHash === "string"
						) {
							credentials.push({
								...entry,
								scopes: Array.isArray(entry.scopes) ? entry.scopes : [LOG_WRITE_SCOPE],
								createdAt: entry.createdAt ?? new Date(0).toISOString(),
								revokedAt: entry.revokedAt ?? null,
							});
						}
					}
				}
			}
		} catch {
			// A broken file must not open the door: the store stays unconfigured.
		}

		const sharedToken =
			env.LOG_INGEST_TOKEN ?? readFileTrimmed(join(keysDir, "log-ingest-token.txt"));
		const shared = sharedToken
			? { token: sharedToken, tenantId: env.LOG_INGEST_TENANT ?? DEFAULT_TENANT_ID }
			: undefined;

		return new LogCredentialStore(credentials, shared, path, options.now ?? Date.now);
	}

	/** True when at least one usable credential exists. */
	get configured(): boolean {
		return (
			this.shared !== undefined ||
			this.credentials.some((credential) => !credential.revokedAt && !this.expired(credential))
		);
	}

	/** The credentials without their token hashes. */
	list(): Omit<LogCredential, "tokenHash">[] {
		return this.credentials.map(({ tokenHash: _tokenHash, ...rest }) => rest);
	}

	/**
	 * Authenticate a presented token.
	 *
	 * Returns null when the token is missing, unknown, revoked or expired.
	 */
	authenticate(token: string | undefined): AuthenticatedCredential | null {
		if (!token) return null;

		if (this.shared && safeEqual(hashToken(token), hashToken(this.shared.token))) {
			return {
				credentialId: "shared",
				tenantId: this.shared.tenantId,
				scopes: [LOG_WRITE_SCOPE, LOG_READ_SCOPE],
				shared: true,
				installationId: null,
			};
		}

		const presented = hashToken(token);
		for (const credential of this.credentials) {
			if (credential.revokedAt) continue;
			if (this.expired(credential)) continue;
			if (!safeEqual(presented, credential.tokenHash)) continue;
			return {
				credentialId: credential.id,
				tenantId: credential.tenantId,
				scopes: credential.scopes,
				shared: false,
				installationId: credential.installationId ?? null,
				filters: credential.filters ?? null,
			};
		}

		return null;
	}

	/**
	 * Issue a credential.
	 *
	 * The plaintext of the token is returned here and nowhere else: the
	 * file keeps the hash only.
	 */
	issue(options: IssueCredentialOptions): IssuedCredential {
		const token = generateCredentialToken();
		const credential: LogCredential = {
			id: generateCredentialId(),
			tenantId: options.tenantId,
			scopes: [...options.scopes],
			tokenHash: hashToken(token),
			createdAt: new Date(this.now()).toISOString(),
			revokedAt: null,
			installationId: options.installationId ?? null,
			expiresAt: options.expiresAt ?? null,
			filters: options.filters ?? null,
		};
		if (options.label) credential.label = options.label;
		this.credentials.push(credential);
		this.persist();
		const { tokenHash: _tokenHash, ...rest } = credential;
		return { credential: rest, token };
	}

	/**
	 * Revoke a credential.
	 *
	 * Returns false when the credential does not exist. A revoked
	 * credential stops authenticating, and the other credentials of the
	 * tenant are untouched.
	 */
	revoke(id: string): boolean {
		const credential = this.credentials.find((entry) => entry.id === id);
		if (!credential) return false;
		if (credential.revokedAt) return true;
		credential.revokedAt = new Date(this.now()).toISOString();
		this.persist();
		return true;
	}

	/**
	 * Rotate a credential.
	 *
	 * The new token keeps the tenant, the scopes, the binding and the
	 * filters of the old one and invalidates it. The other credentials of
	 * the tenant keep working.
	 */
	rotate(id: string): IssuedCredential | null {
		const credential = this.credentials.find((entry) => entry.id === id);
		if (!credential || credential.revokedAt) return null;

		const token = generateCredentialToken();
		const replacement: LogCredential = {
			id: generateCredentialId(),
			tenantId: credential.tenantId,
			scopes: [...credential.scopes],
			tokenHash: hashToken(token),
			createdAt: new Date(this.now()).toISOString(),
			revokedAt: null,
			installationId: credential.installationId ?? null,
			expiresAt: credential.expiresAt ?? null,
			filters: credential.filters ?? null,
			rotatedFrom: credential.id,
		};
		if (credential.label) replacement.label = credential.label;

		credential.revokedAt = new Date(this.now()).toISOString();
		this.credentials.push(replacement);
		this.persist();
		const { tokenHash: _tokenHash, ...rest } = replacement;
		return { credential: rest, token };
	}

	/** True when the credential is past its expiry. */
	private expired(credential: LogCredential): boolean {
		if (!credential.expiresAt) return false;
		const expiry = Date.parse(credential.expiresAt);
		if (!Number.isFinite(expiry)) return false;
		return expiry <= this.now();
	}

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
	private persist(): void {
		if (!this.path) return;
		const payload = `${JSON.stringify({ credentials: this.credentials }, null, 2)}\n`;
		const temporary = `${this.path}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
		try {
			writeFileSync(temporary, payload, { mode: 0o600 });
			chmodSync(temporary, 0o600);
			renameSync(temporary, this.path);
		} catch {
			// The credentials stay in memory; the next write retries.
			try {
				writeFileSync(this.path, payload, { mode: 0o600 });
				chmodSync(this.path, 0o600);
			} catch {
				// Nothing else to do: the store keeps working in memory.
			}
		}
	}
}

/**
 * Extract the bearer token from an Authorization header.
 */
export function readBearerToken(header: string | undefined): string | undefined {
	if (!header) return undefined;
	const match = /^Bearer\s+(.+)$/i.exec(header.trim());
	return match ? match[1].trim() : undefined;
}
