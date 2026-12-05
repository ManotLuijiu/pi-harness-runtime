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
/** The default name of the invitation file. */
export declare const PAIRING_INVITATIONS_FILE = "log-pairing-invitations.json";
/** The default lifetime of an invitation, in seconds. */
export declare const DEFAULT_INVITATION_TTL_SECONDS: number;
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
export type RedeemResult = {
    ok: true;
    invitation: PairingInvitation;
} | {
    ok: false;
    reason: RedeemFailure;
};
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
export declare function hashInvitationSecret(secret: string): string;
/** Generate the plaintext of an invitation. */
export declare function generateInvitationSecret(): string;
/** Generate the id of an invitation. */
export declare function generateInvitationId(): string;
export declare class PairingInvitationStore {
    private readonly path;
    private readonly now;
    private readonly ttlSeconds;
    private constructor();
    static load(options?: PairingInvitationStoreOptions): PairingInvitationStore;
    /** The invitations without their hashes. */
    list(): Omit<PairingInvitation, "secretHash">[];
    /**
     * Issue an invitation.
     *
     * The plaintext of the secret is returned here and nowhere else.
     */
    issue(options: IssueInvitationOptions): IssuedInvitation;
    /**
     * Redeem an invitation.
     *
     * The consumption is atomic: the file is read and written under a
     * lock, so two concurrent redemptions of the same invitation produce
     * one credential and one refusal.
     */
    redeem(secret: string, options: {
        installationId: string;
    }): RedeemResult;
    /**
     * Record the credential that a redemption issued.
     *
     * The link makes the recovery possible: an invitation that was
     * consumed without a credential is visible, and an administrator can
     * revoke the abandoned credential and issue a new invitation.
     */
    markCredential(invitationId: string, credentialId: string): void;
    /** Read the invitations of the file. A broken file reads as empty. */
    private read;
    /** Write the invitations atomically, with the mode 600. */
    private write;
    /**
     * Run an operation under the lock of the file.
     *
     * The lock is a directory: creating it is atomic on every POSIX
     * filesystem, so only one process holds it. A lock that is older than
     * a minute is a residue of a process that died, and it is taken over.
     */
    private withLock;
}
//# sourceMappingURL=pairing.d.ts.map