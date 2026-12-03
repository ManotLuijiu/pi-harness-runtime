/**
 * The storage policy of the session diagnostics.
 *
 * The user chooses where the trace of a session goes. There are four
 * choices and they are not the same thing as the sink of the log pipeline:
 *
 *   off     - nothing is recorded. The default for a user who does not
 *             want a trace of the session.
 *   local   - the trace is written to a durable archive on this machine.
 *             The archive is readable without any tooling and survives a
 *             restart. This is the default: a local trace costs disk and
 *             nothing else.
 *   server  - the trace is delivered to the owner's own server. The
 *             machine keeps a bounded retry spool while the server is
 *             unreachable, and the spool is NOT an archive: it is
 *             temporary storage that the user has to be told about.
 *   both    - the trace is written to the local archive AND delivered to
 *             the server. The archive is kept after a successful delivery.
 *
 * Two rules that the policy must not break:
 *
 *   1. A retry spool is not an archive. Local mode needs its own durable
 *      file, independent of whether an upload succeeds.
 *   2. A configured endpoint is not verified delivery. Only an
 *      authenticated acknowledgement of the server proves it, so the
 *      status reports the two facts apart.
 *
 * The names are the user's, so they are not the names of the environment
 * of the log pipeline: `PI_LOG_SINK` keeps its meaning, and the session
 * diagnostics read their own variable.
 */
/** Where the trace of a session goes. */
export type SessionDiagnosticsStorage = "off" | "local" | "server" | "both";
/**
 * The resolved policy of the session diagnostics.
 */
export interface SessionDiagnosticsConfig {
    /** Where the trace goes. */
    storage: SessionDiagnosticsStorage;
    /**
     * The directory of the local archive.
     *
     * Undefined when the mode keeps no archive (`off` and `server`).
     */
    archiveDir?: string;
    /**
     * The directory of the bounded retry spool.
     *
     * The spool is NOT an archive: it is the durable queue of the events
     * that the server has not acknowledged yet. Every mode that delivers
     * to the server keeps it - `server` and `both` - so that a delivery
     * that fails is not a lost event. The events are written to it BEFORE
     * the delivery, so a process that exits in the middle of a delivery
     * keeps them.
     */
    spoolDir?: string;
    /**
     * The maximum number of events in the retry spool.
     *
     * The spool is bounded: a server that stays unreachable must not fill
     * the disk of the machine.
     */
    maxSpoolEvents: number;
    /** The maximum size of one archive file before it is rotated. */
    maxFileBytes: number;
    /** The maximum number of archive files that are kept. */
    maxFiles: number;
    /** The number of days an archive file is kept. */
    retentionDays: number;
    /**
     * Whether the trace may leave the machine.
     *
     * False for `off` and `local`. The rule is a property of the policy
     * and not of a transport: a mode that keeps the trace local never
     * ships it, whatever the transports of the pipeline are configured
     * with.
     */
    remoteEnabled: boolean;
    /** Human readable notes about what was enabled and why. */
    notes: string[];
}
export interface ResolveSessionDiagnosticsOptions {
    env?: Record<string, string | undefined>;
    /** Directory holding the credential key files. */
    keysDir?: string;
}
/** The default directory of the local archive. */
export declare function defaultSessionArchiveDir(): string;
/**
 * Build the configuration of the session diagnostics.
 *
 * The default is `local`: a trace of the session on the machine of the
 * user, readable without any server. Nothing leaves the machine unless
 * the user asks for it explicitly.
 */
export declare function resolveSessionDiagnosticsConfig(options?: ResolveSessionDiagnosticsOptions): SessionDiagnosticsConfig;
/**
 * Whether the directory of the archive can be written.
 *
 * The check is a real write: a directory that exists but cannot be
 * written is not a writable archive, and the status must say so.
 */
export declare function archiveIsWritable(dir: string | undefined): boolean;
/** The size in bytes of the archive directory, 0 when it does not exist. */
export declare function archiveSizeBytes(dir: string | undefined): number;
//# sourceMappingURL=session-diagnostics-config.d.ts.map