/**
 * The pairing client of a machine.
 *
 * The client is the half of the handshake that runs on the machine of the
 * owner. It does four things, in this order:
 *
 *   1. It checks the endpoint that the owner selected. A remote endpoint
 *      has to be HTTPS; a loopback endpoint may be plain HTTP, because it
 *      is the receiver of the same machine. A redirect is never followed:
 *      the credential of the redemption must not travel to another origin.
 *   2. It redeems the invitation. The plaintext of the issued credential
 *      travels in this response and nowhere else.
 *   3. It verifies the pairing with the NEW credential: the authenticated
 *      health route and a harmless identified test batch with a durable
 *      acknowledgement. An optional read credential adds the authorized
 *      read-back.
 *   4. It persists the credential, and only then.
 *
 * The order of the last two steps is the rule that protects a working
 * installation: a credential that was not verified never replaces the
 * credential that works. The token of an interrupted pairing is kept in a
 * pending file, so the pairing can be resumed without losing it, and it
 * is promoted to the active file only after the verification.
 *
 * The client never prints a token, a secret or a private address: the
 * report names the state and the reason of a failure.
 */
/** The name of the file that holds the active credential. */
export declare const LOG_INGEST_TOKEN_FILE = "log-ingest-token.txt";
/** The name of the file that holds a credential that is not verified yet. */
export declare const LOG_INGEST_PENDING_TOKEN_FILE = "log-ingest-token.pending.txt";
/** The name of the file that holds the selected endpoint. */
export declare const LOG_INGEST_ENDPOINT_FILE = "log-ingest-endpoint.txt";
/** The name of the file that holds the outcome of the last pairing. */
export declare const LOG_INGEST_PAIRING_STATUS_FILE = "log-ingest-pairing-status.json";
/** The event of the harmless test batch of the verification. */
export declare const PAIRING_PROBE_EVENT = "harness.session-diagnostics.pairing";
export interface PairingClientOptions {
    /** The endpoint of the receiver that the owner selected. */
    endpoint: string;
    /** The secret of the invitation. */
    invitation: string;
    /** The installation id of this machine. */
    installationId: string;
    /** The directory holding the key files. */
    keysDir?: string;
    /** The fetch implementation (tests). */
    fetchImpl?: typeof fetch;
    /** The timeout of one request, in milliseconds. */
    requestTimeoutMs?: number;
    /**
     * A read credential of the owner, for the authorized read-back.
     *
     * It is optional: the machine credential of a paired machine may
     * write and not read, and the report says so instead of pretending
     * that a read-back happened.
     */
    readToken?: string;
    /** The clock (tests). */
    now?: () => number;
}
/** The state of a pairing. */
export type PairingOutcome = "paired" | "verified" | "failed";
export interface PairingReport {
    /** The state of the pairing. */
    outcome: PairingOutcome;
    /** A summary for the owner. It never holds a secret. */
    detail: string;
    /** The endpoint that was verified. */
    endpoint?: string;
    /** The id of the issued credential. */
    credentialId?: string;
    /** The tenant of the issued credential. */
    tenantId?: string;
    /** The code of the failure, when the pairing failed. */
    code?: string;
    /**
     * True when the credential was persisted.
     *
     * A pairing that failed keeps the previous credential untouched, so
     * this is false and the previous credential still works.
     */
    persisted: boolean;
    /** True when the read-back was not possible. */
    readBackSkipped?: boolean;
}
/** The paths of the pairing of a machine. */
export interface PairingPaths {
    keysDir: string;
    tokenPath: string;
    pendingPath: string;
    endpointPath: string;
    statusPath: string;
}
/** The paths of the pairing, derived from the home of the user. */
export declare function pairingPaths(keysDir?: string): PairingPaths;
/**
 * True when the host of an endpoint is the machine itself.
 *
 * A loopback receiver may speak plain HTTP: it never leaves the machine.
 */
export declare function isLoopbackEndpoint(endpoint: string): boolean;
/**
 * Check the endpoint that the owner selected.
 *
 * The rules are strict on purpose: a remote receiver has to be HTTPS, so
 * the credential of the redemption travels in an encrypted channel, and a
 * loopback receiver may be plain HTTP.
 */
export declare function checkPairingEndpoint(endpoint: string): {
    ok: true;
    url: URL;
} | {
    ok: false;
    code: string;
    detail: string;
};
/**
 * The state of the pairing of this machine.
 *
 * It is what the startup row shows: whether a credential is there, which
 * endpoint is selected and whether a credential waits for its verification.
 */
export interface PairingState {
    /** True when a credential is stored. */
    hasToken: boolean;
    /** True when a credential waits for its verification. */
    hasPendingToken: boolean;
    /** The selected endpoint. It is never logged. */
    endpoint?: string;
    /** The mode of the file of the credential. */
    tokenMode?: string;
    /** The outcome of the last pairing attempt, when there was one. */
    lastOutcome?: "paired" | "verified" | "failed";
    /** The code of the last failed pairing. */
    lastCode?: string;
}
/** Read the state of the pairing of this machine. */
export declare function readPairingState(keysDir?: string): PairingState;
/**
 * The endpoint of the receiver, from the durable configuration.
 *
 * The environment of the running process wins, because an explicit
 * setting of the user is the stronger statement. The file is the durable
 * selection of a paired machine: a shell export in another terminal does
 * not configure a running Pi.
 */
export declare function readConfiguredEndpoint(keysDir?: string): string | undefined;
/**
 * Pair this machine with the receiver that the owner selected.
 *
 * The function never throws for an ordinary failure: it returns a report
 * that names the state and the reason.
 */
export declare function pairWithReceiver(options: PairingClientOptions): Promise<PairingReport>;
/**
 * The guidance for the owner: revoke, rotate and unpair.
 *
 * The text never holds a secret, a token or a private address.
 */
export declare function pairingGuidance(): string[];
//# sourceMappingURL=pairing-client.d.ts.map