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

import {
	existsSync,
	mkdirSync,
	readdirSync,
	rmSync,
	statSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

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
export function defaultSessionArchiveDir(): string {
	return join(homedir(), ".pi-harness-runtime", "logs", "sessions");
}

function readNumber(
	env: Record<string, string | undefined>,
	key: string,
	fallback: number,
): number {
	const raw = env[key];
	if (!raw) return fallback;
	const parsed = Number(raw);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * Read the storage mode from the environment.
 *
 * An unknown value is NOT guessed: it falls back to the safe default and
 * the note says so, because a typo in the configuration must not silently
 * turn a remote trace off or on.
 */
function readStorage(
	env: Record<string, string | undefined>,
): { storage: SessionDiagnosticsStorage; unknownValue?: string } {
	const raw = env.PI_SESSION_DIAGNOSTICS?.trim().toLowerCase();
	if (!raw) return { storage: "local" };
	if (raw === "off" || raw === "local" || raw === "server" || raw === "both") {
		return { storage: raw };
	}
	return { storage: "local", unknownValue: raw };
}

/**
 * Build the configuration of the session diagnostics.
 *
 * The default is `local`: a trace of the session on the machine of the
 * user, readable without any server. Nothing leaves the machine unless
 * the user asks for it explicitly.
 */
export function resolveSessionDiagnosticsConfig(
	options: ResolveSessionDiagnosticsOptions = {},
): SessionDiagnosticsConfig {
	const env = options.env ?? process.env;
	const notes: string[] = [];
	const { storage, unknownValue } = readStorage(env);

	if (unknownValue) {
		notes.push(
			`PI_SESSION_DIAGNOSTICS="${unknownValue}" is not a known storage mode - local recording is used`,
		);
	}

	const maxFileBytes = readNumber(env, "PI_SESSION_DIAGNOSTICS_MAX_FILE_BYTES", 5 * 1024 * 1024);
	const maxFiles = readNumber(env, "PI_SESSION_DIAGNOSTICS_MAX_FILES", 20);
	const retentionDays = readNumber(env, "PI_SESSION_DIAGNOSTICS_RETENTION_DAYS", 14);

	const keepsArchive = storage === "local" || storage === "both";
	const archiveDir = keepsArchive
		? (env.PI_SESSION_DIAGNOSTICS_DIR ?? defaultSessionArchiveDir())
		: undefined;

	// The server mode keeps no archive, so the events that the server has
	// not acknowledged need a temporary home. The spool is bounded and it
	// is disclosed: it is not an archive and it does not survive a long
	// outage.
	// Every mode that delivers to the server keeps the durable queue of
	// the events that the server has not acknowledged. The `both` mode
	// had no queue at all, so an outage left the events in the archive
	// and never in the own-server copy: an archive is not a queue.
	const spoolDir =
		storage === "server" || storage === "both"
			? (env.PI_SESSION_DIAGNOSTICS_SPOOL_DIR ??
				join(homedir(), ".pi-harness-runtime", "logs", "sessions-spool"))
			: undefined;
	const maxSpoolEvents = readNumber(
		env,
		"PI_SESSION_DIAGNOSTICS_MAX_SPOOL_EVENTS",
		2000,
	);

	if (storage === "off") {
		notes.push("session diagnostics are disabled");
	} else if (storage === "local") {
		notes.push("session diagnostics are recorded locally; nothing leaves the machine");
	} else if (storage === "server") {
		notes.push(
			"session diagnostics are delivered to the configured server; a bounded retry spool is kept locally while the server is unreachable",
		);
	} else {
		notes.push(
			"session diagnostics are recorded locally and delivered to the configured server; a bounded retry queue keeps the events that the server has not acknowledged",
		);
	}

	return {
		storage,
		archiveDir,
		spoolDir,
		maxSpoolEvents,
		maxFileBytes,
		maxFiles,
		retentionDays,
		remoteEnabled: storage === "server" || storage === "both",
		notes,
	};
}

/**
 * Whether the directory of the archive can be written.
 *
 * The check is a real write: a directory that exists but cannot be
 * written is not a writable archive, and the status must say so.
 */
export function archiveIsWritable(dir: string | undefined): boolean {
	if (!dir) return false;
	const probe = join(dir, `.probe-${process.pid}`);
	try {
		if (!existsSync(dir)) {
			mkdirSync(dir, { recursive: true });
		}
		mkdirSync(probe);
		return true;
	} catch {
		return false;
	} finally {
		try {
			rmSync(probe, { recursive: true, force: true });
		} catch {
			// The probe stays behind: it is a directory, not a secret.
		}
	}
}

/** The size in bytes of the archive directory, 0 when it does not exist. */
export function archiveSizeBytes(dir: string | undefined): number {
	if (!dir || !existsSync(dir)) return 0;
	try {
		return statSync(dir).isDirectory() ? directorySize(dir) : 0;
	} catch {
		return 0;
	}
}

function directorySize(dir: string): number {
	let total = 0;
	for (const entry of readdirSync(dir)) {
		const path = join(dir, entry);
		try {
			const stats = statSync(path);
			total += stats.isDirectory() ? directorySize(path) : stats.size;
		} catch {
			// A file that vanished while it was measured does not count.
		}
	}
	return total;
}
