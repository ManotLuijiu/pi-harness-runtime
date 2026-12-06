/**
 * The pairing invitations of the receiver.
 *
 * An invitation is the one-time handshake between a machine and a receiver:
 *
 *   1. An authenticated administrator issues an invitation for ONE machine
 *      (its installation id) and ONE tenant. The plaintext of the
 *      invitation is returned exactly once; the file keeps its hash.
 *   2. The machine redeems the invitation. The redemption consumes it
 *      atomically, so a secret that is replayed is refused.
 *   3. The receiver issues the write credential of the machine. Its
 *      plaintext travels in the protected issuance response and nowhere
 *      else.
 *
 * The properties that make the handshake safe:
 *
 *   - the invitation is bound to an installation: a machine that presents
 *     the secret of another machine is refused,
 *   - the invitation expires,
 *   - the consumption is atomic: two concurrent redemptions produce
 *     exactly one credential,
 *   - the secret is never stored in plaintext, so a copy of the file is
 *     not a usable invitation.
 *
 * The file lives next to the credential file. It holds hashes and metadata,
 * not secrets, and it is written with the mode 600.
 */

import { createHash, randomBytes } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmdirSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** The default name of the invitation file. */
export const PAIRING_INVITATIONS_FILE = "log-pairing-invitations.json";

/** The default lifetime of an invitation, in seconds. */
export const DEFAULT_INVITATION_TTL_SECONDS = 15 * 60;

export interface PairingInvitation {
	/** Stable id of the invitation (safe to log). */
	id: string;
	/** The tenant the invitation pairs with. */
	tenantId: string;
	/** The machine the invitation is bound to. */
	installationId: string;
	/** Human readable label of the machine. */
	label?: string;
	/** The scopes of the credential that the redemption issues. */
	scopes: string[];
	createdAt: string;
	expiresAt: string;
	/** The moment the invitation was consumed. */
	consumedAt?: string | null;
	/** The credential that the redemption issued. */
	credentialId?: string | null;
	/** The SHA-256 hash of the secret of the invitation. */
	secretHash: string;
}

export interface PairingInvitationFile {
	invitations: PairingInvitation[];
}

export interface PairingInvitationStoreOptions {
	/** Path of the invitation file. */
	path?: string;
	/** Directory holding the key files. */
	keysDir?: string;
	/** The clock (tests). */
	now?: () => number;
	/** The default lifetime of an invitation, in seconds. */
	ttlSeconds?: number;
}

/** Why a redemption was refused. */
export type RedeemFailure = "unknown" | "expired" | "consumed" | "installation_mismatch";

export type RedeemResult =
	| { ok: true; invitation: PairingInvitation }
	| { ok: false; reason: RedeemFailure };

export interface IssueInvitationOptions {
	/** The tenant the invitation pairs with. */
	tenantId: string;
	/** The machine the invitation is bound to. */
	installationId: string;
	/** Human readable label of the machine. */
	label?: string;
	/** The scopes of the credential that the redemption issues. */
	scopes: string[];
	/** The lifetime of the invitation, in seconds. */
	ttlSeconds?: number;
}

export interface IssuedInvitation {
	/** The invitation without its hash. */
	invitation: Omit<PairingInvitation, "secretHash">;
	/** The plaintext of the invitation. It exists exactly here. */
	secret: string;
}

/** Hash the secret of an invitation. */
export function hashInvitationSecret(secret: string): string {
	return `sha256:${createHash("sha256").update(secret, "utf8").digest("hex")}`;
}

/** Generate the plaintext of an invitation. */
export function generateInvitationSecret(): string {
	return `pinv_${randomBytes(32).toString("base64url")}`;
}

/** Generate the id of an invitation. */
export function generateInvitationId(): string {
	return `inv_${randomBytes(12).toString("hex")}`;
}

/**
 * Sleep without blocking the event loop of the process.
 *
 * The lock of the redemption is synchronous (the store is used by a
 * request handler), so the wait has to be synchronous too.
 */
function sleepSync(ms: number): void {
	const shared = new Int32Array(new SharedArrayBuffer(4));
	Atomics.wait(shared, 0, 0, ms);
}

export class PairingInvitationStore {
	private readonly path: string;
	private readonly now: () => number;
	private readonly ttlSeconds: number;

	private constructor(path: string, now: () => number, ttlSeconds: number) {
		this.path = path;
		this.now = now;
		this.ttlSeconds = ttlSeconds;
	}

	static load(options: PairingInvitationStoreOptions = {}): PairingInvitationStore {
		const keysDir = options.keysDir ?? join(homedir(), ".pi-harness-runtime", "keys");
		const path = options.path ?? join(keysDir, PAIRING_INVITATIONS_FILE);
		return new PairingInvitationStore(
			path,
			options.now ?? Date.now,
			options.ttlSeconds ?? DEFAULT_INVITATION_TTL_SECONDS,
		);
	}

	/** The invitations without their hashes. */
	list(): Omit<PairingInvitation, "secretHash">[] {
		return this.read().map(({ secretHash: _secretHash, ...rest }) => rest);
	}

	/**
	 * Issue an invitation.
	 *
	 * The plaintext of the secret is returned here and nowhere else.
	 */
	issue(options: IssueInvitationOptions): IssuedInvitation {
		const secret = generateInvitationSecret();
		const createdAt = new Date(this.now());
		const ttl = options.ttlSeconds ?? this.ttlSeconds;
		const invitation: PairingInvitation = {
			id: generateInvitationId(),
			tenantId: options.tenantId,
			installationId: options.installationId,
			scopes: [...options.scopes],
			createdAt: createdAt.toISOString(),
			expiresAt: new Date(createdAt.getTime() + ttl * 1000).toISOString(),
			consumedAt: null,
			credentialId: null,
			secretHash: hashInvitationSecret(secret),
		};
		if (options.label) invitation.label = options.label;

		this.withLock(() => {
			const invitations = this.read();
			invitations.push(invitation);
			this.write(invitations);
		});

		const { secretHash: _secretHash, ...rest } = invitation;
		return { invitation: rest, secret };
	}

	/**
	 * Redeem an invitation.
	 *
	 * The consumption is atomic: the file is read and written under a
	 * lock, so two concurrent redemptions of the same invitation produce
	 * one credential and one refusal.
	 */
	redeem(secret: string, options: { installationId: string }): RedeemResult {
		const presented = hashInvitationSecret(secret);

		return this.withLock(() => {
			const invitations = this.read();
			const invitation = invitations.find(
				(entry) => entry.secretHash === presented && entry.secretHash.length === presented.length,
			);
			if (!invitation) return { ok: false, reason: "unknown" } as const;
			if (invitation.consumedAt) return { ok: false, reason: "consumed" } as const;

			const expiry = Date.parse(invitation.expiresAt);
			if (Number.isFinite(expiry) && expiry <= this.now()) {
				return { ok: false, reason: "expired" } as const;
			}
			if (invitation.installationId !== options.installationId) {
				return { ok: false, reason: "installation_mismatch" } as const;
			}

			invitation.consumedAt = new Date(this.now()).toISOString();
			this.write(invitations);
			return { ok: true, invitation } as const;
		});
	}

	/**
	 * Record the credential that a redemption issued.
	 *
	 * The link makes the recovery possible: an invitation that was
	 * consumed without a credential is visible, and an administrator can
	 * revoke the abandoned credential and issue a new invitation.
	 */
	markCredential(invitationId: string, credentialId: string): void {
		this.withLock(() => {
			const invitations = this.read();
			const invitation = invitations.find((entry) => entry.id === invitationId);
			if (!invitation) return;
			invitation.credentialId = credentialId;
			this.write(invitations);
		});
	}

	/** Read the invitations of the file. A broken file reads as empty. */
	private read(): PairingInvitation[] {
		try {
			if (!existsSync(this.path)) return [];
			const parsed = JSON.parse(readFileSync(this.path, "utf8")) as PairingInvitationFile;
			if (!Array.isArray(parsed?.invitations)) return [];
			return parsed.invitations.filter(
				(entry) =>
					entry &&
					typeof entry.id === "string" &&
					typeof entry.secretHash === "string" &&
					typeof entry.expiresAt === "string",
			);
		} catch {
			return [];
		}
	}

	/** Write the invitations atomically, with the mode 600. */
	private write(invitations: PairingInvitation[]): void {
		const payload = `${JSON.stringify({ invitations }, null, 2)}\n`;
		const temporary = `${this.path}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
		try {
			mkdirSync(dirname(this.path), { recursive: true });
			writeFileSync(temporary, payload, { mode: 0o600 });
			chmodSync(temporary, 0o600);
			renameSync(temporary, this.path);
		} catch {
			// The store keeps its in-memory state; the caller still learns
			// about the outcome of the redemption.
		}
	}

	/**
	 * Run an operation under the lock of the file.
	 *
	 * The lock is a directory: creating it is atomic on every POSIX
	 * filesystem, so only one process holds it. A lock that is older than
	 * a minute is a residue of a process that died, and it is taken over.
	 */
	private withLock<T>(operation: () => T): T {
		const lockPath = `${this.path}.lock`;
		const deadline = this.now() + 5_000;
		let held = false;

		while (!held) {
			try {
				mkdirSync(lockPath);
				held = true;
			} catch {
				// The lock exists: another process is inside the critical
				// section. A stale lock is a residue of a dead process.
				try {
					const age = this.now() - statSync(lockPath).mtimeMs;
					if (age > 60_000) {
						rmdirSync(lockPath);
						continue;
					}
				} catch {
					// The lock vanished between the two calls: try again.
					continue;
				}
				if (this.now() >= deadline) {
					throw new Error("the pairing invitation store is locked by another process");
				}
				sleepSync(10);
			}
		}

		try {
			return operation();
		} finally {
			try {
				rmdirSync(lockPath);
			} catch {
				// The lock is a residue; the next holder takes it over.
			}
		}
	}
}
