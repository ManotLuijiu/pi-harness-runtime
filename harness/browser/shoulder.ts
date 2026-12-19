/**
 * The probe of a Shoulder session.
 *
 * Shoulder shares the browser of a person with an agent over a local
 * transport. The probe answers one question: is an authorized local session
 * ready to be used?
 *
 * The probe is bounded and read-only. It runs `shoulder share`, which prints
 * the line that the upstream hands to an agent, and it reads the guide and
 * the state of the session over the local socket of that share. It never runs
 * `shoulder browser`, because that is what starts sharing a profile, and it
 * never writes the token of the share into a message, a log or an argument
 * of a process.
 *
 * Every wait of the probe is bounded by an absolute deadline. A share that
 * keeps sending bytes never finishes a response, and a wait that only
 * measures the silence of the connection would never end.
 */

import { spawn } from "node:child_process";
import { lookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { homedir } from "node:os";
import { checkAuthorization } from "./authorization.ts";
import type { ShoulderAuthorization } from "./authorization.ts";
import type { ShoulderAvailability, ShoulderSession } from "./fallback.ts";

/** The result of one bounded command. */
export interface CommandResult {
	/** The exit code, or the name of the error when the command never ran. */
	code: string;
	stdout: string;
	stderr: string;
	error?: string;
	/**
	 * Whether the output of the command was cut.
	 *
	 * The runner keeps a bounded amount of output, and it says so when
	 * it cut the rest. A caller that reads a listing cannot trust a
	 * listing that was cut: the last row of it may be incomplete.
	 */
	truncated?: boolean;
}

/** A command that the probe can replace, so that a test never runs a real one. */
export type CommandRunner = (
	file: string,
	args: string[],
	options?: { timeoutMs?: number },
) => Promise<CommandResult>;

/** The biggest text answer the probe reads. */
const MAX_TEXT_BYTES = 64 * 1024;

/** The biggest binary answer the probe reads. */
const MAX_BINARY_BYTES = 8 * 1024 * 1024;

/** The only scheme the probe speaks: the share of the upstream is plain http. */
const SHARE_SCHEME = "http";

/** The hosts of a share that are on the machine itself. */
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "[::1]"]);

/** The host that the share of the upstream uses with the unix transport. */
const UNIX_SHARE_HOST = "shoulder";

/** The default time the probe waits for a command or a response. */
const DEFAULT_TIMEOUT_MS = 5_000;

/**
 * The errors of a connection that never reached a listener.
 *
 * A connection that was refused did not deliver the request: the request
 * was not processed, so it may be tried on another address.
 */
const REFUSED_CODES = new Set([
	"ECONNREFUSED",
	"ENOTFOUND",
	"EHOSTUNREACH",
	"ENETUNREACH",
	"EAI_AGAIN",
]);

/** The biggest output of a command that the probe reads. */
const MAX_COMMAND_BYTES = 256 * 1024;

/**
 * The time the runner waits for the reap of a command that was ended.
 *
 * The signal cannot be ignored, so the reap is a formality. The grace
 * period is a backstop for a group that keeps a pipe of its own open.
 */
const REAP_GRACE_MS = 1_000;

/**
 * Runs one command with an absolute deadline and a bound on its output.
 *
 * The deadline is absolute: a command that ignores the termination signal
 * is ended with a signal that it cannot ignore, and the caller is answered
 * when the deadline is reached, whatever the command does.
 *
 * The cleanup owns the whole process tree. The command leads its own
 * process group, so the group is the group of the pid that the runner
 * created, and the group is ended as a whole: a command that started a
 * child of its own does not leave that child behind. The ownership is
 * checked before every signal, so a group that the runner did not create is
 * never signalled. The child is reaped before the runner answers, so no
 * zombie is left behind either.
 *
 * A command that is not installed answers with the name of the error
 * ("ENOENT"), which is how the probe tells a missing CLI from a failed one.
 */
export const runCommand: CommandRunner = (file, args, options) =>
	new Promise((resolve) => {
		const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
		let settled = false;
		let timedOut = false;
		let child: ReturnType<typeof spawn> | null = null;
		let graceTimer: ReturnType<typeof setTimeout> | null = null;
		const finish = (result: CommandResult): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (graceTimer) clearTimeout(graceTimer);
			resolve(result);
		};
		/**
		 * Ends the whole process group of the child and reaps it.
		 *
		 * The group is ended first, so the children of the command die
		 * with it. The child is then waited for, so the process of the
		 * agent does not keep a zombie.
		 */
		const cleanup = (): void => {
			const pid = child?.pid;
			if (pid && pid > 1) {
				try {
					process.kill(-pid, "SIGKILL");
				} catch {
					// The group is gone already, or the child never had
					// one. The child itself is the fallback.
					try {
						child?.kill("SIGKILL");
					} catch {
						// The child is gone.
					}
				}
			}
		};
		const timer = setTimeout(() => {
			// The command did not end in time. It is ended with a signal
			// that it cannot ignore, and the probe answers with a timeout.
			//
			// The answer waits for the reap of the child: the runner
			// resolves when the process group is gone, so no zombie is
			// left behind. A group that does not answer in the grace
			// period is abandoned, because the process of the agent must
			// not wait for a command that ignores the signal.
			timedOut = true;
			cleanup();
			graceTimer = setTimeout(() => {
				// The pipes of the child are closed, so a descendant that
				// holds one of them open cannot keep the process of the
				// agent alive past the deadline of the probe.
				try {
					child?.stdout?.destroy();
				} catch {
					// The pipe is gone already.
				}
				try {
					child?.stderr?.destroy();
				} catch {
					// The pipe is gone already.
				}
				finish({
					code: "TIMEOUT",
					stdout: "",
					stderr: "",
					error: `the command did not answer within ${timeoutMs}ms`,
				});
			}, REAP_GRACE_MS);
			graceTimer.unref?.();
		}, timeoutMs);
		// The timer must not hold the process of the agent open.
		timer.unref?.();
		try {
			child = spawn(file, args, {
				// The child leads its own process group, so the cleanup
				// can end the child and everything it started, and
				// nothing else.
				detached: true,
				stdio: ["ignore", "pipe", "pipe"],
			});
		} catch (error) {
			finish({
				code: "ENOENT",
				stdout: "",
				stderr: "",
				error: error instanceof Error ? error.message : String(error),
			});
			return;
		}
		const stdout: Buffer[] = [];
		const stderr: Buffer[] = [];
		let stdoutBytes = 0;
		let stderrBytes = 0;
		/**
		 * Whether the output of the command was cut.
		 *
		 * The runner keeps a bounded amount of output. A caller that
		 * reads a listing cannot trust a listing that was cut, so the
		 * runner says so.
		 */
		const wasCut = (): boolean =>
			stdoutBytes > MAX_COMMAND_BYTES || stderrBytes > MAX_COMMAND_BYTES;
		child.stdout?.on("data", (chunk: Buffer) => {
			stdoutBytes += chunk.length;
			if (stdoutBytes <= MAX_COMMAND_BYTES) stdout.push(chunk);
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			stderrBytes += chunk.length;
			if (stderrBytes <= MAX_COMMAND_BYTES) stderr.push(chunk);
		});
		// The exit of the child is observed without blocking, and the
		// child is reaped when it is over.
		child.on("error", (error: NodeJS.ErrnoException) => {
			finish({
				code: error.code ?? "1",
				stdout: Buffer.concat(stdout).toString("utf8"),
				stderr: Buffer.concat(stderr).toString("utf8"),
				error: error.message,
				truncated: wasCut(),
			});
		});
		child.on("close", (code, signal) => {
			if (timedOut) {
				// The child is reaped: the group is gone and the process
				// of the agent waits for nothing.
				finish({
					code: "TIMEOUT",
					stdout: "",
					stderr: "",
					error: `the command did not answer within ${timeoutMs}ms`,
				});
				return;
			}
			finish({
				code: code === null ? (signal ?? "1") : String(code),
				stdout: Buffer.concat(stdout).toString("utf8"),
				stderr: Buffer.concat(stderr).toString("utf8"),
				truncated: wasCut(),
			});
		});
	});

/** A share of a Shoulder session, with the transport it was opened on. */
export interface ShoulderShare {
	transport: "unix" | "localhost";
	/** The socket of the session, for the Unix transport. */
	socketPath?: string;
	host?: string;
	/**
	 * Every address of the loopback that was verified for the share.
	 *
	 * The name of the host of a share resolves to more than one address
	 * now and then, and the session listens on one of them. Every
	 * verified address is tried in turn, so the share is not lost
	 * because the first address of the name was the wrong one.
	 */
	hosts?: string[];
	port?: number;
	/** The path of the share, the token of the session included. */
	path: string;
}

/** The state that a Shoulder session answers with. */
export interface ShoulderState {
	name?: string;
	browser?: string;
	read_only?: boolean;
	shared_tabs?: number;
	/**
	 * Whether the browser of the session is shared.
	 *
	 * The upstream keeps this flag false until the person has picked a
	 * tab, so a session without it is a session that waits for the
	 * operator.
	 */
	shared?: boolean;
}

/**
 * The transports of a session that the upstream knows.
 *
 * The upstream names them in the listing of the sessions and in the
 * command of the share: the socket of the machine, the loopback, the LAN,
 * Tailscale and tailcat.
 */
const KNOWN_TRANSPORTS = new Set(["unix", "localhost", "lan", "tailscale", "tailcat"]);

/**
 * The transports that the harness accepts.
 *
 * The share of the harness is used over the socket of the machine or over
 * the loopback. A session that the operator also opened on the LAN or on a
 * tailnet carries a credential that works there as well, so such a
 * session is not used at all.
 */
const LOCAL_TRANSPORTS = new Set(["unix", "localhost"]);

/**
 * The name of a session in a line of the listing.
 *
 * The upstream pads the name to a fixed width, so the name field ends at
 * the first run of two or more spaces. A name of the upstream is two
 * random words, so it may hold a space itself.
 */
function nameFieldOf(line: string): string {
	const match = /^(.*?)(?:\s{2,}|$)/.exec(line);
	return (match?.[1] ?? line).trim();
}

/**
 * The transports of a session, from the listing of the sessions.
 *
 * The upstream writes the state of a session and the transports that the
 * session is open on, separated by a middle dot: `running · unix,lan`. A
 * session that the listing does not name, or a line whose transports are
 * not the ones of the upstream, has transports that are unknown, and that
 * is answered with nothing.
 */
export function parseSessionTransports(listing: string, session: string): string[] | null {
	for (const line of listing.split("\n")) {
		if (line.trim().length === 0) continue;
		if (nameFieldOf(line) !== session) continue;
		const separator = line.indexOf("·");
		if (separator < 0) return null;
		const rest = line.slice(separator + 1).trim();
		// The upstream always has the unix share of a live session, so an
		// empty field is not a session without transports: it is a row
		// that this parse does not understand, and the transports of the
		// session are unknown.
		if (rest.length === 0) return null;
		const token = rest.split(/\s+/)[0] ?? "";
		const transports = token
			.split(",")
			.map((part) => part.trim())
			.filter((part) => part.length > 0);
		if (transports.length === 0) return null;
		// A transport that the upstream does not name is a column of the
		// listing that this parse does not know, so the transports of the
		// session are unknown.
		if (!transports.every((transport) => KNOWN_TRANSPORTS.has(transport))) return null;
		// The transports of the upstream are the first token of the field,
		// joined with commas. A known transport that stands later in the
		// row means that the row has another format than the one of the
		// upstream, and the transports of the session are unknown. A
		// session that is exposed on the network is never used, so the
		// check fails closed.
		const tail = rest.slice(token.length);
		const words = tail.split(/[^A-Za-z0-9_-]+/).filter((word) => word.length > 0);
		if (words.some((word) => KNOWN_TRANSPORTS.has(word))) return null;
		return transports;
	}
	return null;
}

/**
 * The shape of the answer of a session, before it is decoded.
 *
 * The upstream answers with two shapes. The state of a browser session
 * names the session in `session`, says in `shared` whether the person
 * has picked a tab, and lists the tabs in `tabs`. The status of a
 * terminal session names the session in `name` and counts the tabs in
 * `shared_tabs`. Both are decoded into the same facts.
 */
export interface RawShoulderState {
	name?: string;
	session?: string;
	browser?: string;
	read_only?: boolean;
	shared_tabs?: number;
	shared?: boolean;
	tabs?: unknown;
}

/**
 * Splits a command line into its arguments.
 *
 * The share line of the upstream is a shell command, so a path with a space
 * in it is quoted. The token of the share is never part of the output of
 * this function.
 */
function tokenize(line: string): string[] {
	const tokens: string[] = [];
	let current = "";
	let quote: string | null = null;
	let started = false;
	for (const character of line) {
		if (quote) {
			if (character === quote) {
				quote = null;
				continue;
			}
			current += character;
			continue;
		}
		if (character === '"' || character === "'") {
			quote = character;
			started = true;
			continue;
		}
		if (/\s/.test(character)) {
			if (started || current) {
				tokens.push(current);
				current = "";
				started = false;
			}
			continue;
		}
		current += character;
		started = true;
	}
	if (started || current) tokens.push(current);
	return tokens;
}

/**
 * Reads the share line that `shoulder share` prints.
 *
 * The line of the unix transport is
 * `curl -s --unix-socket <socket> http://shoulder/<token>/` and the line of
 * the loopback transport is `curl -s http://127.0.0.1:<port>/<token>/`.
 *
 * The line is read as one line: the transport and the URL belong together,
 * so a line that names a socket and a URL of the network is not a share.
 * Only the plain http of the upstream is accepted, because that is the only
 * scheme the probe speaks.
 */
/**
 * Expands a path that the upstream printed with a `~/` prefix.
 *
 * The upstream prints the path of the socket with the prefix when the rest
 * of the path needs no quoting, and the path of the socket of a default
 * session is under the home directory of the user. The prefix is expanded
 * here, without a shell and without a child process.
 */
function expandHome(path: string): string {
	if (path !== "~" && !path.startsWith("~/")) return path;
	const home = homedir();
	if (!home) return path;
	return path === "~" ? home : `${home}${path.slice(1)}`;
}

export function parseShareLine(line: string): ShoulderShare | null {
	const tokens = tokenize(line.trim());
	const urlIndex = tokens.findIndex((token) => token.startsWith(`${SHARE_SCHEME}://`));
	if (urlIndex < 0) return null;
	let url: URL;
	try {
		url = new URL(tokens[urlIndex]);
	} catch {
		return null;
	}
	if (url.protocol !== `${SHARE_SCHEME}:`) return null;
	const path = url.pathname.endsWith("/") ? url.pathname : `${url.pathname}/`;
	const socketIndex = tokens.indexOf("--unix-socket");
	if (socketIndex >= 0) {
		const socketPath = tokens[socketIndex + 1];
		// The socket belongs to the URL of the same line. A share of the
		// network that carries a socket flag is not a local share.
		if (!socketPath || socketPath.startsWith(`${SHARE_SCHEME}://`)) return null;
		if (url.hostname !== UNIX_SHARE_HOST) return null;
		// The upstream prints the path of the socket with a `~/` prefix
		// when the rest of the path needs no quoting, and the socket of a
		// default session lives under the cache directory of the user. The
		// HTTP client reads a relative path against the working directory,
		// so the prefix is expanded against the home directory of the user
		// here, without a shell.
		const expanded = expandHome(socketPath);
		// The socket of a share is a path on the machine. A path that is
		// not absolute after the expansion names nothing that the client
		// could reach, so the line is not a share.
		if (!expanded.startsWith("/")) return null;
		return { transport: "unix", socketPath: expanded, path };
	}
	if (url.hostname === UNIX_SHARE_HOST) return null;
	// The share has to be local: the loopback is the only host that the
	// probe accepts, so a share that was opened on the network is refused.
	if (!LOOPBACK_HOSTS.has(url.hostname) && url.hostname !== "localhost") return null;
	// The port of a share is the port the upstream opened it on. Without a
	// port the line does not say where the share is.
	if (!url.port) return null;
	const port = Number(url.port);
	if (!Number.isFinite(port) || port <= 0 || port > 65535) return null;
	return { transport: "localhost", host: url.hostname, port, path };
}

/**
 * Whether an address is on the machine itself.
 */
function isLoopbackAddress(address: string): boolean {
	if (address === "::1" || address === "[::1]") return true;
	return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(address);
}

/**
 * The address of a local host, when the host is the loopback.
 *
 * The name `localhost` is resolved by the machine, and the machine may
 * answer with an address that is not the loopback. The share is only local
 * when every address of the name is the loopback.
 *
 * The wait of the resolver is bounded by an absolute deadline: a resolver
 * that never answers must not hold the probe beyond its own timeout.
 */
export async function resolveLocalHost(
	host: string,
	options: { timeoutMs?: number; lookup?: typeof lookup } = {},
): Promise<string | null> {
	const addresses = await resolveLocalHosts(host, options);
	return addresses && addresses.length > 0 ? addresses[0] : null;
}

/**
 * Every address of the loopback that the name of a host resolves to.
 *
 * The answer holds all of the addresses that were verified, because the
 * session may listen on any of them: the first address of the name is
 * not always the one that answers.
 */
export async function resolveLocalHosts(
	host: string,
	options: { timeoutMs?: number; lookup?: typeof lookup } = {},
): Promise<string[] | null> {
	if (LOOPBACK_HOSTS.has(host)) {
		return [host === "[::1]" ? "::1" : host];
	}
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const resolve = options.lookup ?? lookup;
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const addresses = await Promise.race([
			resolve(host, { all: true }),
			new Promise<never>((_resolve, reject) => {
				timer = setTimeout(
					() => reject(new Error("the resolver did not answer in time")),
					timeoutMs,
				);
				timer.unref?.();
			}),
		]);
		if (addresses.length === 0) return null;
		if (!addresses.every((entry) => isLoopbackAddress(entry.address))) return null;
		return addresses.map((entry) => entry.address);
	} catch {
		return null;
	} finally {
		if (timer) clearTimeout(timer);
	}
}

/**
 * The share of a live session, with the session it belongs to.
 */
export interface ResolvedShare {
	share: ShoulderShare;
	/** The name of the session, when the session has one. */
	name?: string;
}

/**
 * Opens the share of a live session.
 *
 * The CLI is asked for the line of the share, the line is parsed as one
 * line, and the host of a share of the loopback is resolved and refused
 * when it is not the loopback of the machine.
 *
 * The token of the share never leaves this function: the caller receives
 * the share, and the token is in the path of it.
 */
export async function openShare(
	options: {
		run?: CommandRunner;
		session?: string;
		timeoutMs?: number;
		/**
		 * The resolver of the names, so that the probe can be exercised
		 * with a name that resolves to more than one address.
		 */
		lookup?: typeof lookup;
	} = {},
): Promise<{ ok: true; share: ResolvedShare } | { ok: false; reason: string }> {
	const run = options.run ?? runCommand;
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const wanted = options.session?.trim() ?? "";
	if (wanted.length === 0) {
		return {
			ok: false,
			reason:
				"the share names no session, so it cannot be bound to the session of the decision.",
		};
	}
	// The transports of the session are read before the share is opened.
	// The share line carries the transport that is asked for and not the
	// transports of the session, so a session that the operator also
	// opened on the LAN answers with a local line that hides it. The
	// listing of the sessions names the transports of every session, and
	// it is read from the local socket of the session, so it is trusted
	// local metadata.
	const listing = await run("shoulder", ["ls"], { timeoutMs });
	if (listing.code === "ENOENT") {
		return { ok: false, reason: "the Shoulder CLI is not installed." };
	}
	if (listing.code === "TIMEOUT") {
		return { ok: false, reason: "the Shoulder CLI did not answer in time." };
	}
	if (listing.code !== "0") {
		return {
			ok: false,
			reason: "the sessions of Shoulder could not be listed, so the transports of the session are unknown.",
		};
	}
	if (listing.truncated) {
		return {
			ok: false,
			reason:
				"the listing of the sessions was cut, so the transports of the session are unknown.",
		};
	}
	const transports = parseSessionTransports(listing.stdout, wanted);
	if (transports === null) {
		return {
			ok: false,
			reason: `the listing of the sessions does not name the session ${wanted} with its transports, so the transports of that session are unknown.`,
		};
	}
	const network = transports.filter((transport) => !LOCAL_TRANSPORTS.has(transport));
	if (network.length > 0) {
		return {
			ok: false,
			reason: `the session ${wanted} is also open on the network (${network.join(", ")}), so the credential of the share would work there as well. Ask the operator for a session that stays on the machine.`,
		};
	}
	// The credential of the share is read-only. The upstream gives every
	// session two credentials and picks the one that is asked for, so a
	// share without the flag is a share that may type into the browser
	// of the operator. The harness only reads, and a write needs the
	// approval of the operator.
	//
	// The flags end before the name of the session. The upstream reads
	// the arguments with a flag parser and takes the session from the
	// first argument that is left, so a name that begins with a dash
	// would be read as a flag: the name `-read-only` would leave the
	// session empty and the CLI would open the share of its default
	// session, and the name `-t=lan` would open the share on the network.
	// The upstream ends its flags at a lone `--`, so the name stays a
	// positional argument.
	const args = ["share", "-read-only", "--", wanted];
	const line = await run("shoulder", args, { timeoutMs });
	if (line.code === "ENOENT") {
		return { ok: false, reason: "the Shoulder CLI is not installed." };
	}
	if (line.code === "TIMEOUT") {
		return { ok: false, reason: "the Shoulder CLI did not answer in time." };
	}
	if (line.code !== "0") {
		return { ok: false, reason: "there is no live Shoulder session to share." };
	}
	const parsed = parseShareLine(line.stdout);
	if (!parsed) {
		return {
			ok: false,
			reason: "the line that Shoulder printed is not a usable share line.",
		};
	}
	if (parsed.transport === "localhost") {
		const addresses = await resolveLocalHosts(parsed.host ?? "", {
			timeoutMs,
			lookup: options.lookup,
		});
		if (!addresses || addresses.length === 0) {
			return {
				ok: false,
				reason:
					"the host of the share does not resolve to the loopback of the machine.",
			};
		}
		parsed.host = addresses[0];
		parsed.hosts = addresses;
	}
	return { ok: true, share: { share: parsed } };
}

/**
 * The answer of a session.
 *
 * A text answer is a text; a binary answer - a screenshot of a tab - keeps
 * its bytes, so that the image is not decoded into a text and ruined.
 */
export type ShoulderAnswer =
	| { ok: true; kind: "text"; text: string; truncated: boolean }
	| { ok: true; kind: "binary"; bytes: Buffer; contentType: string; truncated: boolean }
	| { ok: false; reason: string };

/**
 * Whether the answer of a session is text.
 *
 * The type of the answer decides: a session that answers with an image
 * answers with bytes, and those bytes are not a text.
 */
export function isTextAnswer(contentType: string): boolean {
	const type = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
	if (!type) return true;
	return (
		type.startsWith("text/") ||
		type === "application/json" ||
		type === "application/xml" ||
		type === "application/javascript"
	);
}

/**
 * The media types that a session serves as a binary answer.
 *
 * A session serves the picture of a tab and a document. Only these media
 * types are written to a file: an unknown media type can be anything, and
 * a body that carries the credential of the share would put the credential
 * into the file.
 */
const BINARY_MEDIA_TYPES = new Set([
	"image/png",
	"image/jpeg",
	"image/webp",
	"image/gif",
	"application/pdf",
]);

/**
 * The answer of a session that is not a text.
 *
 * A binary answer is only written when its media type is one that a
 * session serves and when its body does not hold the token of the share.
 * An unknown media type can be anything, and a body that carries the
 * credential would put the credential into the file that is written.
 */
function binaryAnswer(
	answer: { bytes: Buffer; contentType: string; truncated: boolean },
	share: ShoulderShare,
): ShoulderAnswer {
	const type = answer.contentType.split(";")[0]?.trim().toLowerCase() ?? "";
	if (!BINARY_MEDIA_TYPES.has(type)) {
		return {
			ok: false,
			reason:
				"the answer of the session is a binary one of a media type that is not known, so it is not written.",
		};
	}
	const token = tokenOf(share);
	if (token && answer.bytes.includes(token)) {
		return {
			ok: false,
			reason: "the answer of the session holds the token of the share, so it is not written.",
		};
	}
	return {
		ok: true,
		kind: "binary",
		bytes: answer.bytes,
		contentType: type,
		truncated: answer.truncated,
	};
}

/**
 * The token of a share.
 *
 * The token is the last segment of the path of the share. It is the
 * credential of the person who shares the browser, so it never leaves the
 * process that read it.
 */
export function tokenOf(share: ShoulderShare): string {
	const segments = share.path.split("/").filter(Boolean);
	return segments[segments.length - 1] ?? "";
}

/**
 * Removes the token of a share from a text.
 *
 * A session can answer with a text that holds its own credential - a guide
 * with a link into the share, for instance. The token of the share is
 * removed from every text that leaves the harness.
 */
export function redactToken(text: string, share: ShoulderShare): string {
	const token = tokenOf(share);
	if (!token) return text;
	return text.split(token).join("[redacted]");
}

/**
 * Reads one endpoint of the share over its local transport.
 *
 * The request never carries the token in the arguments of a process, and
 * the reason of a failure never carries the token either.
 *
 * The wait is bounded by an absolute deadline: a share that keeps sending
 * bytes would otherwise hold the probe forever, because the silence of the
 * connection never comes.
 */
function httpGet(
	share: ShoulderShare,
	endpoint: string,
	timeoutMs: number,
	method: "GET" | "POST" = "GET",
	body?: string,
): Promise<{
	ok: boolean;
	bytes: Buffer;
	contentType: string;
	truncated: boolean;
	reason?: string;
}> {
	return new Promise((resolve) => {
		const path = `${share.path}${endpoint}`;
		const headers = { Host: UNIX_SHARE_HOST };
		// A share of the loopback may be reachable on more than one
		// address: the name of the host resolves to several of them, and
		// the session listens on one. Every verified address is tried in
		// turn, inside the one deadline of the request.
		const addresses = share.hosts?.length
			? share.hosts
			: share.host
				? [share.host]
				: [];
		const targets: {
			socketPath?: string;
			host?: string;
			port?: number;
			path: string;
			method: "GET" | "POST";
			headers: Record<string, string>;
		}[] =
			share.transport === "unix"
				? [{ socketPath: share.socketPath, path, method, headers }]
				: addresses.map((host) => ({ host, port: share.port, path, method, headers }));
		let settled = false;
		let timedOut = false;
		let request: ReturnType<typeof httpRequest> | null = null;
		const finish = (result: {
			ok: boolean;
			bytes: Buffer;
			contentType: string;
			truncated: boolean;
			reason?: string;
		}): void => {
			if (settled) return;
			settled = true;
			clearTimeout(deadline);
			resolve(result);
		};
		const deadline = setTimeout(() => {
			// The deadline is absolute: the answer of a session that never
			// ends is not an answer.
			timedOut = true;
			try {
				request?.destroy();
			} catch {
				// The request is already gone.
			}
			finish({
				ok: false,
				bytes: Buffer.alloc(0),
				contentType: "",
				truncated: false,
				reason: "the Shoulder session did not answer in time.",
			});
		}, timeoutMs);
		deadline.unref?.();
		const attempt = (index: number): void => {
			if (index >= targets.length) {
				finish({
					ok: false,
					bytes: Buffer.alloc(0),
					contentType: "",
					truncated: false,
					reason: "the Shoulder session could not be reached over its local transport.",
				});
				return;
			}
			const current = httpRequest(targets[index], (response) => {
				const contentType = String(response.headers["content-type"] ?? "");
				const text = isTextAnswer(contentType);
				const limit = text ? MAX_TEXT_BYTES : MAX_BINARY_BYTES;
				const chunks: Buffer[] = [];
				let size = 0;
				let truncated = false;
				response.on("data", (chunk: Buffer) => {
					if (size >= limit) {
						truncated = true;
						return;
					}
					const room = limit - size;
					const piece = chunk.length > room ? chunk.subarray(0, room) : chunk;
					chunks.push(piece);
					size += piece.length;
					if (piece.length < chunk.length) truncated = true;
				});
				response.on("end", () => {
					// The answer of a session that was cut off by the deadline is
					// not an answer, even when the runtime reports the end of
					// the response.
					if (timedOut) return;
					const status = response.statusCode ?? 0;
					const bytes = Buffer.concat(chunks);
					if (status < 200 || status >= 300) {
						finish({
							ok: false,
							bytes,
							contentType,
							truncated,
							reason: `the Shoulder session answered with the status ${status}.`,
						});
						return;
					}
					finish({ ok: true, bytes, contentType, truncated });
				});
			});
			request = current;
			current.on("error", (error: NodeJS.ErrnoException) => {
				if (settled || timedOut) return;
				// A request that changes the state of the share is sent to
				// one address only: the listener of the first address may
				// have processed it before its answer was lost, and a
				// second address would receive the request twice. A read
				// may be tried on the next address, and a write only when
				// the connection itself was refused, so the request never
				// reached a listener.
				if (method === "POST" && !REFUSED_CODES.has(error?.code ?? "")) {
					finish({
						ok: false,
						bytes: Buffer.alloc(0),
						contentType: "",
						truncated: false,
						reason:
							"the Shoulder session did not answer the request, so the request is not repeated on another address.",
					});
					return;
				}
				// The address did not answer. The next verified address is
				// tried, inside the same deadline.
				attempt(index + 1);
			});
			if (body !== undefined) current.write(body);
			current.end();
		};
		attempt(0);
	});
}

/**
 * Reads the state of the session: the tabs, the current one and the access.
 */
export async function readShoulderState(
	share: ShoulderShare,
	options: { timeoutMs?: number } = {},
): Promise<{ ok: boolean; state?: ShoulderState; reason?: string }> {
	const body = await httpGet(share, "state", options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
	if (!body.ok) return { ok: false, reason: body.reason };
	try {
		return {
			ok: true,
			state: decodeShoulderState(JSON.parse(body.bytes.toString("utf8")) as RawShoulderState),
		};
	} catch {
		return {
			ok: false,
			reason: "the state of the Shoulder session is not valid JSON.",
		};
	}
}

/**
 * Decodes the state of a session.
 *
 * The decode happens at the boundary of the network, so that the rest of
 * the code branches on the domain values and never on the shape of the
 * answer.
 */
export function decodeShoulderState(value: RawShoulderState): ShoulderState {
	const state: ShoulderState = {};
	// The name of the session comes from `session` in the state of a
	// browser session, and from `name` in the status of a terminal
	// session. The upstream sends one of the two, and the harness asks
	// for the state of a browser session.
	const name = value.session !== undefined ? value.session : value.name;
	if (name !== undefined) state.name = String(name);
	if (value.browser !== undefined) state.browser = String(value.browser);
	if (value.read_only === true) state.read_only = true;
	if (value.read_only === false) state.read_only = false;
	if (value.shared_tabs !== undefined) state.shared_tabs = Number(value.shared_tabs);
	// The tabs of a browser session are a list, and the count of the tabs
	// of a terminal session is a number.
	if (value.tabs !== undefined && Array.isArray(value.tabs)) {
		state.shared_tabs = value.tabs.length;
	}
	if (value.shared === true) state.shared = true;
	if (value.shared === false) state.shared = false;
	return state;
}

/**
 * Reads the guide of the session: what the agent may do with the share.
 */
export async function readShoulderGuide(
	share: ShoulderShare,
	options: { timeoutMs?: number } = {},
): Promise<{ ok: boolean; text?: string; reason?: string }> {
	const body = await httpGet(share, "", options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
	if (!body.ok) return { ok: false, reason: body.reason };
	// A guide that was cut off is not the guide of the session: the
	// prefix of a long guide tells the agent half of the rules and
	// nothing about the rest of them.
	if (body.truncated) {
		return {
			ok: false,
			reason:
				"the guide of the Shoulder session was cut off, so it is not the guide of the session.",
		};
	}
	// The guide is a text. An answer that is not a text is not a guide,
	// and its bytes are never read as one.
	if (!isTextAnswer(body.contentType)) {
		return {
			ok: false,
			reason: `the guide of the Shoulder session is not a text (${body.contentType || "unknown type"}).`,
		};
	}
	const text = redactToken(body.bytes.toString("utf8"), share);
	if (text.trim().length === 0) {
		return { ok: false, reason: "the guide of the Shoulder session is empty." };
	}
	return { ok: true, text };
}

/**
 * The readiness of a Shoulder session.
 *
 * The probe needs four facts: the CLI exists, a live session can be shared,
 * the share answers with a state that names its access, and the guide of the
 * session says something. A share that was opened on the network is not
 * accepted, and a name that does not resolve to the loopback is not
 * accepted either.
 */
export async function probeShoulder(
	options: { run?: CommandRunner; session?: string; timeoutMs?: number } = {},
): Promise<ShoulderAvailability> {
	// The probe names the session of the task, and the share that it opens
	// has to be the share of that session. A probe without a name would
	// open the default share of the CLI, and that share may belong to
	// another session than the one of this task: the work would then run in
	// the browser of somebody else. The probe refuses before it opens a
	// share, so nothing leaves the machine.
	if (!options.session || options.session.trim().length === 0) {
		return {
			available: false,
			reason:
				"the probe names no session, so the share of the CLI would be the default share, which may belong to another task. Pass --session <name>.",
		};
	}
	const wanted = options.session.trim();
	const opened = await openShare(options);
	if (!opened.ok) return { available: false, reason: opened.reason };
	const share = opened.share.share;
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const state = await readShoulderState(share, { timeoutMs });
	if (!state.ok || !state.state) {
		return {
			available: false,
			reason: state.reason ?? "the state of the Shoulder session could not be read.",
		};
	}
	if (state.state.read_only === undefined) {
		return {
			available: false,
			reason:
				"the state of the Shoulder session does not say whether the access is read-only.",
		};
	}
	// The share was opened with the read-only credential, so the state
	// has to say that the access is read-only. A state that says
	// otherwise does not come from the credential that the harness asked
	// for, and the work of the task would run with a credential that the
	// operator never granted.
	if (state.state.read_only !== true) {
		return {
			available: false,
			reason:
				"the share that Shoulder opened has a write access, so the work of the task would act in the browser of the operator without their approval. Ask for a read-only share.",
		};
	}
	// The browser of a session is shared when the person has picked a tab.
	// Until then the session waits for the operator, and the work of the
	// task has to wait with it. The evidence has to be positive as well:
	// the upstream serves the endpoints of the browser only for a browser
	// session, and a browser session holds a tab that the work can read.
	// A state without that evidence is not a browser session, and a
	// session that cannot serve the browser work of the task is not a
	// route.
	const refusal = browserRefusal(state.state);
	if (refusal) {
		return {
			available: false,
			reason: refusal,
		};
	}
	const guide = await readShoulderGuide(share, { timeoutMs });
	if (!guide.ok) {
		return {
			available: false,
			reason: guide.reason ?? "the guide of the Shoulder session could not be read.",
		};
	}
	const session: ShoulderSession = {
		transport: share.transport,
		access: state.state.read_only ? "read-only" : "read-write",
	};
	if (state.state.shared_tabs !== undefined) session.tabs = state.state.shared_tabs;
	// The name of the session is what binds a request to this session. A
	// session that does not name itself cannot be bound, so it is not ready:
	// a request without a name would land on the share that is the default
	// of the CLI, and that share may be another session.
	if (!state.state.name) {
		return {
			available: false,
			reason:
				"the state of the Shoulder session does not name the session, so a request could not be bound to it.",
		};
	}
	// The name comes from the session itself, so it is checked against the
	// credential of the share before it leaves the harness.
	session.name = redactToken(state.state.name, share);
	// The share that Shoulder opened has to be the share of the session
	// that was asked for. A share of another session is a share that
	// somebody else authorized, and the work of this task must not run in
	// it.
	if (session.name !== wanted) {
		return {
			available: false,
			reason: `the share that Shoulder opened belongs to the session ${session.name} and not to the session ${wanted}.`,
		};
	}
	return {
		available: true,
		reason: "an authorized local Shoulder session is ready.",
		session,
	};
}

/**
 * The refusal of a state that cannot serve the browser work of the task.
 *
 * The browser of a session is shared when the person has picked a tab, and
 * until then the session waits for the operator. The evidence has to be
 * positive as well: the upstream serves the endpoints of the browser only
 * for a browser session, and a browser session holds a tab that the work of
 * the task can read. A state without that evidence is not a browser session.
 *
 * The check of the tabs is fail-closed: a session that does not report the
 * tabs it shares is refused as well, because a session that cannot say that
 * it holds a tab cannot prove that it serves the browser work of the task.
 * A count that is not a number is a count that cannot be read, so it is
 * refused like a count that is missing.
 */
function browserRefusal(state: ShoulderState): string | undefined {
	if (state.shared === false) {
		return "the browser of the Shoulder session is not shared yet: the person is still choosing on Shoulder's first screen. Try again shortly.";
	}
	if (state.shared !== true) {
		return "the state of the Shoulder session does not say that a browser is shared, so the session cannot serve the browser work of the task.";
	}
	if (state.shared_tabs === undefined || !Number.isFinite(state.shared_tabs)) {
		return "the state of the Shoulder session does not report the tabs it shares, so the session cannot serve the browser work of the task.";
	}
	if (state.shared_tabs < 1) {
		return "the Shoulder session shares a browser with no tab, so it cannot serve the browser work of the task.";
	}
	return undefined;
}

/**
 * The refusal of a write.
 *
 * The share of a session of Shoulder is read-only. The upstream refuses a
 * write as well, but a refusal of the harness comes before the request:
 * a write is never sent to the share of a person, so it never leaves the
 * machine and the browser of the operator is never acted on.
 *
 * The refusal names the reason and never names the token of the share.
 */
function writeRefusal(method: string | undefined): string | undefined {
	if (method === undefined || method === "GET") return undefined;
	return "the request asks for a write, and the share of the session is read-only, so the harness does not send it.";
}

/**
 * Reads one endpoint of a live session.
 *
 * The agent uses this instead of running the line of the share: the token
 * of the session stays inside the harness, and only the answer of the
 * session is returned.
 *
 * The request is bound to the session that the route chose. The name of the
 * session is a part of the request, and the share that the CLI answers with
 * has to belong to that session: a request that cannot be bound to the
 * session of the decision is refused, because a request that lands on
 * another shared browser acts on the browser of somebody else.
 */
export async function requestShoulder(
	endpoint: string,
	options: {
		run?: CommandRunner;
		session?: string;
		method?: "GET" | "POST";
		body?: string;
		timeoutMs?: number;
		/**
		 * The resolver of the names, so that the request can be exercised
		 * with a name that resolves to more than one address.
		 */
		lookup?: typeof lookup;
		/**
		 * The proof that the work of the request cannot stay on Playwright.
		 *
		 * The capability is not optional: a request without it is refused
		 * before a share is opened, because the request helper cannot know
		 * on its own that Playwright cannot do the work.
		 */
		authorization: ShoulderAuthorization;
	},
): Promise<ShoulderAnswer> {
	// A request has to name its session. Without a name the request lands
	// on whatever share the CLI answers with, and that share can belong to
	// another session than the one the route chose. The request is refused
	// before it opens a share, so nothing leaves the machine.
	if (!options.session || options.session.trim().length === 0) {
		return {
			ok: false,
			reason:
				"the request names no session, so it cannot be bound to the session of the decision.",
		};
	}
	// The share of a session is read-only, and the harness does not send a
	// write to it. The refusal happens here, before the share is opened
	// and before a transport is resolved, so nothing leaves the machine:
	// the upstream would refuse a write as well, but a refusal of the
	// harness comes before the request and not after it.
	const refusal = writeRefusal(options.method);
	if (refusal) return { ok: false, reason: refusal };
	// The request reads the browser of a person, so it needs the proof that
	// the work left Playwright. The proof is checked before the share is
	// opened: a request without it never runs the CLI of Shoulder and never
	// resolves a transport.
	// The name of the session is read once and trimmed once: the
	// capability, the share and the state of the share have to be bound
	// to the same name.
	const wanted = options.session.trim();
	const authorization = checkAuthorization(options.authorization, wanted);
	if (!authorization.ok) return { ok: false, reason: authorization.reason };
	const opened = await openShare({ ...options, session: wanted });
	if (!opened.ok) return { ok: false, reason: opened.reason };
	const share = opened.share.share;
	{
		const state = await readShoulderState(share, {
			timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
		});
		if (!state.ok || !state.state?.name) {
			return {
				ok: false,
				reason:
					"the session of the share could not be read, so the request cannot be bound to the session of the decision.",
			};
		}
		if (state.state.name !== wanted) {
			return {
				ok: false,
				reason:
					"the share belongs to another session than the session of the decision.",
			};
		}
		// The credential of the share has to be the read-only one, and
		// the browser has to be shared. The probe of the route checks the
		// same two facts, but the request helper resolves a share of its
		// own and the helper is the code that acts on the browser, so the
		// check belongs here as well.
		if (state.state.read_only !== true) {
			return {
				ok: false,
				reason:
					"the share that the request reached has a write access, so the request would act in the browser of the operator without their approval. Ask for a read-only share.",
			};
		}
		// The browser of the session has to be shared, and it has to hold
		// a tab that the request can read. The probe of the route checks
		// the same facts, and the two paths have to agree about the
		// session they accept.
		const refusal = browserRefusal(state.state);
		if (refusal) {
			return {
				ok: false,
				reason: refusal,
			};
		}
	}
	const answer = await httpGet(
		share,
		endpoint,
		options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
		options.method ?? "GET",
		options.body,
	);
	if (!answer.ok) return { ok: false, reason: answer.reason ?? "the request failed." };
	if (!isTextAnswer(answer.contentType)) {
		return binaryAnswer(answer, share);
	}
	// The token of the share is a credential of the person who shares the
	// browser: a session can answer with a text that holds it, and that
	// text never leaves the harness with the token in it.
	return {
		ok: true,
		kind: "text",
		text: redactToken(answer.bytes.toString("utf8"), share),
		truncated: answer.truncated,
	};
}
