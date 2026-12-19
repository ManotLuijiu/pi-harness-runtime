/**
 * The routing of interactive browser work.
 *
 * Playwright is the default for every browser task. Shoulder is an opt-in
 * fallback for interactive browser work: it is used only when Playwright is
 * unavailable and an authorized local Shoulder session is ready. A failure of
 * Playwright that is not an availability failure (an application failure, an
 * assertion, a selector) stays a Playwright finding and never falls back.
 *
 * The decision is a pure function so that the routing can be proved without a
 * browser, without a share and without a network.
 */

/** The way the browser work is done. */
export type BrowserRoute = "playwright" | "shoulder" | "none";

export interface PlaywrightAvailability {
	/** Whether Playwright can be used for interactive browser work. */
	available: boolean;
	/** One short line that says why, when it cannot. */
	reason?: string;
}

export interface ShoulderSession {
	/** The transport of the share: a Unix socket or the loopback. */
	transport: "unix" | "localhost";
	/** The access of the agent over the share. */
	access: "read-only" | "read-write";
	/** How many tabs the session shares, when it says so. */
	tabs?: number;
	/** The name of the session, when it has one. */
	name?: string;
}

export interface ShoulderAvailability {
	available: boolean;
	reason?: string;
	/** The session that is ready. It is absent when nothing is ready. */
	session?: ShoulderSession;
}

export interface BrowserRouteDecision {
	route: BrowserRoute;
	/** One line that says why this route was chosen. */
	reason: string;
	/** The short actionable message, when there is no route at all. */
	message?: string;
	/** The session of the fallback, when the route is the fallback. */
	session?: ShoulderSession;
}

/**
 * The failure that the agent observed while it worked with Playwright.
 *
 * The agent is the one that sees the failure, so the agent is the one that
 * hands it over. The route reads it and asks the classifier whether the
 * browser itself is at fault: only then may the work leave Playwright.
 */
export interface ObservedFailure {
	/** The kind of the failure, when the agent knows it. */
	kind?: string;
	/** The message of the failure, as the agent saw it. */
	message?: string;
	/** The path of a file that holds the message of the failure. */
	file?: string;
}

/**
 * Reads the failure that the agent observed out of the arguments.
 *
 * The failure is given either as the value of `--failure` or as the path of
 * a file in `--failure-file`. The file is the safe way: the message of a
 * failure holds quotes and newlines, and a shell mangles both.
 */
export function observedFailure(argv: string[]): ObservedFailure | undefined {
	const fileIndex = argv.indexOf("--failure-file");
	if (fileIndex >= 0) {
		const path = argv[fileIndex + 1];
		if (path && !path.startsWith("--")) return { file: path };
	}
	const index = argv.indexOf("--failure");
	if (index < 0) return undefined;
	const value = argv[index + 1];
	if (!value) return undefined;
	return { message: value };
}

/**
 * The short actionable message of a workspace without a browser route.
 *
 * The message names the way out and the boundary: the operator starts the
 * share, the agent never starts one.
 */
export function browserUnavailableMessage(input: {
	playwright?: PlaywrightAvailability | null;
	shoulder: ShoulderAvailability;
}): string {
	const playwright = input.playwright?.reason ?? "Playwright is unavailable.";
	const shoulder = input.shoulder.reason ?? "No authorized local Shoulder session is ready.";
	return [
		`${playwright} ${shoulder}`,
		"Ask the operator to start a share: `shoulder browser -standalone` opens a Chrome of its own with one tab, `shoulder browser` shares the tab in use, and `shoulder share` prints the line for the agent.",
		"Never start a share, share every tab, expose the session on the network or install anything on your own.",
	].join(" ");
}

/**
 * The session that the fallback is allowed to use.
 *
 * A session is eligible when the operator shared it read-only and when it
 * has a name: every request of the harness names the session it asks, and
 * a share with write access is never opened by the harness.
 */
function eligibleSession(
	session: ShoulderSession | undefined,
): ShoulderSession | undefined {
	if (!session) return undefined;
	if (session.access !== "read-only") return undefined;
	if (typeof session.name !== "string" || session.name.trim().length === 0) {
		return undefined;
	}
	return session;
}

/**
 * The route of the browser work.
 *
 * Playwright wins whenever it is available, even when a Shoulder session is
 * ready: the fallback is opt-in and never changes a working setup.
 *
 * A failure that the agent observed is an input of the route. A failure
 * that names the browser - the browser is missing, or it cannot start -
 * means that Playwright cannot do the work, even when the executable of the
 * browser is on the machine: the browser is there and it does not start.
 * A failure that is a finding about the application keeps the work on
 * Playwright, and the fallback is never opened for it.
 */
export function decideBrowserRoute(input: {
	playwright?: PlaywrightAvailability | null;
	shoulder: ShoulderAvailability;
	failure?: PlaywrightFailure;
}): BrowserRouteDecision {
	const failure = input.failure;
	// The fallback is only allowed to a session that the operator shared
	// read-only and that has a name: a share without a name cannot be
	// named in a request, and a share with write access is a share the
	// harness never opens. The probe refuses such a session and the
	// decision refuses it again: the route is a pure function and it must
	// not depend on the probe alone.
	const session = eligibleSession(input.shoulder.session);
	if (failure) {
		if (classifyPlaywrightFailure(failure) === "finding") {
			return {
				route: "playwright",
				reason:
					"the failure of Playwright is a finding about the application, so the work stays on Playwright.",
			};
		}
		// The browser itself is not usable. The executable of Playwright on
		// the machine does not change that: the browser is there and it does
		// not start.
		const reason = playwrightFailureReason(failure);
		if (input.shoulder.available && session) {
			return {
				route: "shoulder",
				reason: `${reason} An authorized local Shoulder session is ready.`,
				session,
			};
		}
		return {
			route: "none",
			reason,
			message: browserUnavailableMessage({
				playwright: { available: false, reason },
				shoulder: input.shoulder,
			}),
		};
	}
	if (input.playwright?.available) {
		return {
			route: "playwright",
			reason:
				input.playwright.reason ??
				"Playwright is available and stays the default for browser work.",
		};
	}
	if (input.shoulder.available && session) {
		return {
			route: "shoulder",
			reason:
				input.shoulder.reason ??
				"Playwright is unavailable and an authorized local Shoulder session is ready.",
			session,
		};
	}
	return {
		route: "none",
		reason: input.playwright?.reason ?? input.shoulder.reason ?? "No browser route is available.",
		message: browserUnavailableMessage(input),
	};
}

/**
 * The reason of a route, when the route follows a failure of Playwright.
 *
 * The reason names the failure, so that the reader of the route knows why
 * the work left Playwright.
 */
export function playwrightFailureReason(failure: PlaywrightFailure): string {
	// The reason is read by an operator and by an agent, so it is a short
	// summary of the class of the failure. The diagnostic itself stays
	// with the caller that observed it: a launch log of many lines is
	// not an operator-facing message, and the route repeats its reason
	// in the message of its answer.
	const kind = failure.kind?.trim().toLowerCase();
	if (kind && kindNamesTheBrowser(kind) && AVAILABILITY_KINDS.has(kind)) {
		return `Playwright cannot do the work: ${kind}.`;
	}
	if (classifyPlaywrightFailure(failure) === "availability") {
		return "Playwright cannot do the work: the browser of Playwright is missing or cannot start.";
	}
	return "Playwright cannot do the work: the failure is about the application.";
}

/**
 * The option that the caller supplied without a usable value.
 *
 * An option that carries no value is a mistake of the caller, and a
 * mistake is not the same as an omission: an omitted option means the
 * caller wants nothing, a broken option means the caller wants something
 * that the harness cannot read. The scripts refuse the broken option
 * before they ask Playwright anything and before a share is opened.
 */
export function malformedOption(argv: string[]): string | undefined {
	for (const flag of ["--session", "--failure", "--failure-file"]) {
		const index = argv.indexOf(flag);
		if (index < 0) continue;
		const value = argv[index + 1];
		if (value === undefined || value.length === 0) return flag;
		// The message of a failure is free text, so it may start with a
		// dash. The name of a session and the path of a file may not.
		if (flag !== "--failure" && value.startsWith("--")) return flag;
	}
	return undefined;
}

/**
 * The name of the session, when the caller names one.
 *
 * The session of the route and the session of the request have to be the
 * same, so the name is parsed in one place and both scripts use it.
 */
export function sessionOf(argv: string[]): string | undefined {
	const index = argv.indexOf("--session");
	if (index < 0) return undefined;
	const value = argv[index + 1];
	return value && !value.startsWith("--") ? value : undefined;
}

/**
 * The arguments of a script, without the flag of the session and its value.
 */
export function withoutSession(argv: string[]): string[] {
	const index = argv.indexOf("--session");
	if (index < 0) return argv.filter((argument) => !argument.startsWith("--session="));
	return argv.filter((argument, position) => {
		if (position === index || position === index + 1) return false;
		return !argument.startsWith("--session=");
	});
}

/** What a failure of Playwright means for the routing. */
export type PlaywrightFailureKind = "availability" | "finding";

export interface PlaywrightFailure {
	/** The kind of the failure, when the caller names one. */
	kind?: string;
	/** The message of the failure. */
	message?: string;
}

/**
 * The kinds that name an availability failure.
 *
 * The list is explicit: a kind is accepted only when it says that the
 * browser or Playwright itself is not usable. A kind that merely mentions
 * Playwright - `playwright-assertion`, `playwright-timeout` - names a
 * failure of the work, not of the browser, and it stays a finding.
 *
 * The generic kinds are not in the list. A kind of `availability` names
 * nothing that could be told apart from a failure of the application, so
 * it is not enough on its own: the diagnostic of the message decides.
 */
const AVAILABILITY_KINDS = new Set([
	"browser-missing",
	"browser-unavailable",
	"browser-not-installed",
	"playwright-missing",
	"playwright-unavailable",
	"playwright-not-installed",
]);

/**
 * Whether a kind names the browser or Playwright itself.
 *
 * A kind that names one of them is taken at its word: the caller that
 * named it knows what it saw. A kind that names neither - `availability`,
 * `unavailable`, `missing` - says nothing that could not be a failure of
 * the application, so it is not enough on its own.
 */
function kindNamesTheBrowser(kind: string): boolean {
	return /browser|playwright/.test(kind);
}

/**
 * The kinds that name nothing, and are therefore ambiguous.
 *
 * A kind of this list says that something failed without saying what, so
 * the diagnostic of the message decides. Every other kind is taken at its
 * word: a caller that names an assertion has seen an assertion, and the
 * text of the message does not turn it into a failure of the browser.
 */
const AMBIGUOUS_KINDS = new Set([
	"availability",
	"unavailable",
	"missing",
	"error",
	"failure",
	"unknown",
	"timeout",
]);

/**
 * A signature of a message that means the browser of Playwright is missing.
 *
 * Every signature has two parts, and both of them have to be there.
 *
 * The prefix is the part that has to stand at the front of the first line
 * of the message. Playwright writes the operation that failed at the front
 * of its own errors - `browserType.launch: Executable doesn't exist at
 * ...` - and the loader of Node writes the module it cannot find at the
 * front of its error. A prefix that stands somewhere in the line is not a
 * prefix: an assertion of the application can quote the whole diagnostic
 * of Playwright inside its own output, and that quote stands in the
 * middle of the line.
 *
 * The fragment is the part that names the failure itself. Without it the
 * prefix would say only that Playwright was busy: a page that the
 * application closed and a selector that matched nothing are both failures
 * of a launch operation, and neither of them is a failure of the browser.
 *
 * The prefix of a loader error carries the name of the package, so the
 * name is bounded on both sides: `playwright` and `playwright-core` are
 * the modules of Playwright, and `playwright-extra` is another package.
 */
interface AvailabilitySignature {
	/** The pattern that the front of the message has to match. */
	readonly prefix: RegExp;
	/**
	 * The text that names the failure of the browser.
	 *
	 * It is optional: the prefix of a loader error already names the
	 * module that is missing, and it carries nothing else. The prefix of
	 * an operation names only that Playwright was busy, so it needs the
	 * fragment: a page that the application closed and a selector that
	 * matched nothing are both failures of a launch operation, and
	 * neither of them is a failure of the browser.
	 */
	readonly fragment?: string;
}

/**
 * The name of the wrapper that a stack of Node puts in front of a message.
 *
 * The stack of an error of Node begins with `Error: ` and the message
 * behind it. The name of the wrapper is a part of the message of Node and
 * not a part of the diagnostic of Playwright, so it may stand in front of
 * the prefix.
 *
 * The client of Playwright prints its timeout with the name of its own
 * class, so a timeout of the launch reaches the classifier as
 * `TimeoutError: browserType.launch: Timeout 30000ms exceeded.` That
 * wrapper names a failure of Playwright itself, so it is stripped as well.
 *
 * The name of another error is not a wrapper of Node and does not stand in
 * front of the prefix: an `AssertionError` of the application that quotes
 * the diagnostic of Playwright is a finding about the application, and the
 * quote never opens the fallback.
 */
const NODE_ERROR_WRAPPER = /^(?:error|timeouterror):\s*/;

/**
 * The launch of the browser, as Node writes it.
 *
 * The client of Playwright writes the operation at the front of the
 * message: `browserType.launch` is the operation that starts the browser,
 * and nothing else.
 */
const NODE_LAUNCH_PREFIX = /^browsertype\.launch[a-z]*\b/;

/**
 * The client of Playwright, as Bun writes it.
 *
 * Bun names the wrapper of the call of the client instead of the
 * operation: `_wrapApiCall: Failed to launch chromium because executable
 * doesn't exist at ...`. The wrapper says that the message comes from the
 * client of Playwright, but it does not say which operation failed, so
 * the same wrapper carries the failure of a page operation as well
 * (`_wrapApiCall: Target page, context or browser has been closed`).
 *
 * A diagnostic that opens the fallback under this prefix therefore has to
 * name the browser and not an operation: a browser that is not there, a
 * channel that the machine does not have, a process that cannot be
 * started, a connection that is refused.
 */
const BUN_CLIENT_SOURCE = "^_wrapapicall:";

/**
 * The launch of the browser, as Node and as Bun write it.
 *
 * Under Bun the operation is not named, so the diagnostic of the browser
 * decides: the message has to name the browser itself.
 */
const LAUNCH_PREFIX = new RegExp(`^(?:browsertype\\.launch[a-z]*\\b|${BUN_CLIENT_SOURCE})`);

/**
 * The connection to a browser, as Node and as Bun write it.
 *
 * Node names the operation: `browserType.connect` for the browser that
 * runs already and `browserType.connectOverCDP` for the browser of the
 * DevTools protocol. Bun names the wrapper of the client, and it keeps the
 * name of the static method for the connection of the DevTools protocol:
 * `connectOverCDP: WebSocket error: ECONNREFUSED`.
 */
const CONNECT_PREFIX = new RegExp(
	`^(?:browsertype\\.connect[a-z]*\\b|${BUN_CLIENT_SOURCE}|connectovercdp:)`,
);

/**
 * The messages that mean Playwright is not usable at all.
 *
 * Every signature names the browser or Playwright itself. A message that
 * names something else - the application server that refuses the
 * connection, an import of the application, a page that the application
 * closed - is a finding about the application and never a reason to fall
 * back.
 *
 * A refused connection is deliberately absent: `ECONNREFUSED` is what an
 * application whose server is down answers, and it is not what a missing
 * browser answers.
 *
 * A browser that is gone while the work was running is absent as well: the
 * browser did run, so the failure is about the work and not about the
 * availability of the browser.
 */
const AVAILABILITY_SIGNATURES: AvailabilitySignature[] = [
	// The Playwright module itself is not installed. The loader of Node
	// names the module at the front of its error. The loader of CommonJS
	// says "module" and the loader of the modules of ESM says "package".
	//
	// The name of the package is the whole name, so the name is bounded by
	// the quote that closes it: `playwright` and `playwright-core` are the
	// modules of Playwright, while `playwright-extra` is another package
	// and `playwright/nonexistent-helper` is a missing subpath of a
	// package that is installed. A missing subpath is a finding about the
	// code of the application, and it never opens the fallback.
	{ prefix: /^cannot find (?:module|package) ['"]playwright(?:-core)?['"]/ },
	// The browser of Playwright is not installed. The client of Playwright
	// names the operation that failed at the front of the message, and Bun
	// names the wrapper of the client instead.
	{ prefix: LAUNCH_PREFIX, fragment: "executable doesn't exist" },
	{ prefix: LAUNCH_PREFIX, fragment: "executable does not exist" },
	// A branded channel of the browser that the machine does not have:
	// `browserType.launch: Chromium distribution 'chrome' is not found at
	// /opt/google/chrome/chrome`. The client of Playwright writes the
	// operation at the front of the message and the diagnostic of the
	// channel behind it, so the diagnostic of the channel stands in that
	// first line. The name of the channel stands between quotes, because
	// the word "distribution" alone is a word of the output of an
	// application as well.
	{ prefix: /^(?:browsertype\.launch[a-z]*\b|_wrapapicall:).*\bdistribution '[^']+' is not (?:found|supported)\b/ },
	// The process of the browser cannot be started. The client of
	// Playwright writes the operation at the front of the message.
	{ prefix: LAUNCH_PREFIX, fragment: "failed to launch" },
	// The browser of Playwright starts but does not become ready in the
	// time that the task allows. The client of Playwright writes the
	// operation at the front of the message, so a timeout of the launch
	// is a failure of the browser, while a timeout of the navigation, of
	// a selector or of an assertion keeps another operation and stays a
	// finding of the application.
	//
	// The fragment is the diagnostic of the timeout itself and not the
	// word alone: the client of Playwright writes `Timeout 30000ms
	// exceeded.`, and an error of the options of the launch (`browserType
	// .launch: timeout: expected number, got string`) is an error of the
	// application and never opens the fallback.
	//
	// The prefix is the one of Node, where the operation is named. Under
	// Bun the operation is lost and the timeout of the launch cannot be
	// told apart from the timeout of a page operation, so a timeout under
	// the wrapper of the client stays a finding and the work stays on
	// Playwright.
	{ prefix: NODE_LAUNCH_PREFIX, fragment: "ms exceeded" },
	// The binary of the browser cannot be spawned. The client of
	// Playwright writes the operation at the front of the message and the
	// loader of Node writes the error of the spawn behind it:
	// `browserType.launch: spawn /path/to/chrome EACCES`. A binary that
	// cannot be spawned cannot do the work of the task.
	{ prefix: LAUNCH_PREFIX, fragment: "spawn " },
	// The server of Playwright writes these errors without an operation, so
	// they stand at the front of the message themselves. The error about a
	// missing executable names the cache of the browsers of Playwright, so
	// the cache is the fragment: an application that has an executable of
	// its own that does not exist is not a browser of Playwright.
	{ prefix: /^executable (?:doesn't|does not) exist\b/, fragment: "ms-playwright" },
	{ prefix: /^failed to launch the browser process\b/, fragment: "failed to launch" },
	{ prefix: /^host system is missing dependencies/, fragment: "missing dependencies" },
	{ prefix: /^missing dependencies to run browsers/, fragment: "missing dependencies" },
	// The machine does not have the libraries that the browser needs. The
	// client of Playwright writes the operation at the front of the
	// message and the diagnostic of the machine behind it, so the
	// diagnostic of the machine stands in that first line. The same
	// diagnostic stands in the box that Playwright draws around it, and
	// that box is read together with the log of the browser.
	{ prefix: LAUNCH_PREFIX, fragment: "host system is missing dependencies" },
	{ prefix: LAUNCH_PREFIX, fragment: "missing dependencies to run browsers" },
	// The browser of Playwright could not be reached. The client of
	// Playwright connects to a browser that is already running with
	// `browserType.connect` and to a browser of the DevTools protocol with
	// `browserType.connectOverCDP`, and it writes the operation at the
	// front of the message: `browserType.connect: WebSocket error: connect
	// ECONNREFUSED 127.0.0.1:1`. A connection that is refused is a
	// browser that is not there, so the work cannot stay on Playwright.
	//
	// The diagnostic of the connection is the fragment, because the word
	// alone is a word of the output of an application as well, and the
	// prefix binds the message to the client of Playwright.
	{ prefix: CONNECT_PREFIX, fragment: "websocket error" },
];

/**
 * The operation of Playwright that launches the browser.
 *
 * The client of Playwright writes the operation at the front of the message
 * of a failure: `browserType.launch` is the operation that starts the
 * browser, and nothing else.
 *
 * The prefix is the one of Node, where the operation is named. Under Bun
 * the wrapper of the client carries the failures of the page operations as
 * well, so the log of the browser is not read under the wrapper: a page
 * that failed would otherwise become a failure of the browser.
 */
const LAUNCH_OPERATION = NODE_LAUNCH_PREFIX;

/**
 * The markers that open the log of the browser inside a message.
 *
 * A launch can fail with a headline that says nothing about the browser -
 * `Target page, context or browser has been closed` - and the real cause
 * stands in the log of the browser that follows. The log has markers of
 * its own: the header that the client of Playwright writes above it, the
 * entries of the process of the browser, the separator of the report of a
 * test run, and the box that Playwright draws around the diagnostics of
 * the machine.
 *
 * The log is the only place where the cause of the browser stands. The
 * text of the application that quotes a diagnostic of Playwright stands
 * somewhere else in the message, and it never opens the fallback.
 */
const BROWSER_LOG_MARKERS: RegExp[] = [
	// The header that the client of Playwright writes above the log.
	/^browser logs:/,
	// The entries of the process of the browser.
	/^<launching>/,
	/^<launched> pid=/,
	/^\[pid=\d+\]\[(?:out|err)\]/,
	// The separator that the report of a test run writes above the log.
	/^=+ logs =+$/,
	// The box that Playwright draws around the diagnostics of the machine.
	/^\u2554/,
];

/**
 * The end of the log of the browser.
 *
 * The client of Playwright appends the log of the call after the log of
 * the browser, and the log of the call holds the text of the application.
 * A diagnostic that stands behind that log belongs to the application.
 */
const CALL_LOG_MARKER = /^call log:/;

/**
 * The diagnostics that say the browser did not start, and that are read
 * only inside the log of the browser.
 *
 * A launch can fail with a headline that says nothing about the browser -
 * `Target page, context or browser has been closed` - and the real cause
 * stands in the log of the browser that follows. These are the diagnostics
 * that say the browser itself did not start.
 */
const BROWSER_LOG_DIAGNOSTICS = [
	"failed to launch the browser process",
	"failed to launch:",
	"executable doesn't exist",
	"executable does not exist",
	// Chromium writes this into the log of the browser when it cannot
	// start with its sandbox. The headline of the error of the client of
	// Playwright says nothing about the browser in that case, so the log
	// of the browser below it is the only place where the cause stands.
	"chromium sandboxing failed!",
	// The browser process exits when the loader of the system cannot find
	// a library that the browser needs. The headline of the error of the
	// client of Playwright says nothing about the browser in that case.
	"error while loading shared libraries",
	// The machine does not have the libraries that the browser needs.
	// Playwright writes this diagnostic in the box that it draws around
	// it, and the box is read together with the log of the browser.
	"host system is missing dependencies",
	"missing dependencies to run browsers",
];

/**
 * The text that stands at the front of the message of a failure.
 *
 * The message of an error of Playwright holds the operation that failed at
 * its front, then the detail of the failure. The first line is the line of
 * the error itself; the lines after it hold the log of the call and the
 * output of the application.
 */
function frontOf(message: string): string {
	const line = message.split("\n", 1)[0] ?? "";
	return line.trim().toLowerCase();
}

/**
 * The part of the message that holds the log of the browser.
 *
 * The region starts at the first marker of the log and ends before the log
 * of the call of the client. An empty region means that the message holds
 * no log of the browser at all, and then it says nothing about the
 * browser.
 */
function browserLogRegion(message: string): string {
	const lines = message.split("\n");
	const start = lines.findIndex(
		(line, index) =>
			index > 0 && BROWSER_LOG_MARKERS.some((marker) => marker.test(line.trim())),
	);
	if (start < 0) {
		return "";
	}
	const rest = lines.slice(start);
	const end = rest.findIndex((line) => CALL_LOG_MARKER.test(line.trim()));
	return (end < 0 ? rest : rest.slice(0, end)).join("\n");
}

/**
 * The kind of a failure of Playwright.
 *
 * Only a failure that says the browser itself is missing becomes an
 * availability failure. Everything else stays a finding.
 *
 * A named kind is taken at its word, because the caller that names a kind
 * knows what it saw - but only when the kind names the browser or
 * Playwright. The kind `missing` is not accepted on its own: it does not
 * say what is missing, and a caller that wants to report a missing
 * browser has to say so. A kind that names nothing is not enough either:
 * the diagnostic of the message decides, so a generic kind never opens
 * the fallback in front of an application error.
 */
export function classifyPlaywrightFailure(failure: PlaywrightFailure): PlaywrightFailureKind {
	const kind = failure.kind?.trim().toLowerCase();
	if (kind && kindNamesTheBrowser(kind)) {
		return AVAILABILITY_KINDS.has(kind) ? "availability" : "finding";
	}
	// A kind that names the application is taken at its word. An
	// assertion that quotes the diagnostic of Playwright is still an
	// assertion of the application, and the fallback never opens in
	// front of it.
	if (kind && !AMBIGUOUS_KINDS.has(kind)) {
		return "finding";
	}
	const message = (failure.message ?? "").toLowerCase();
	// The prefix has to stand at the front of the message: the text that
	// the application quotes inside its own output stands somewhere in the
	// message, and it never opens the fallback.
	const front = frontOf(message).replace(NODE_ERROR_WRAPPER, "");
	if (
		AVAILABILITY_SIGNATURES.some(
			(signature) =>
				signature.prefix.test(front) &&
				(signature.fragment === undefined || front.includes(signature.fragment)),
		)
	) {
		return "availability";
	}
	// The launch of the browser can fail with a headline that says nothing
	// about the browser: the client of Playwright writes `Target page,
	// context or browser has been closed` when the browser died, and the
	// real cause stands in the log of the browser that follows.
	//
	// The headline has to name the launch of Playwright before that log is
	// read. An assertion that quotes a launch failure and a page that the
	// application closed have another headline, so they stay findings.
	//
	// The cause is read inside the log of the browser and nowhere else.
	// The log has markers of its own, so a diagnostic that the application
	// prints next to the headline of the launch never opens the fallback.
	if (LAUNCH_OPERATION.test(front)) {
		const log = browserLogRegion(message);
		if (BROWSER_LOG_DIAGNOSTICS.some((diagnostic) => log.includes(diagnostic))) {
			return "availability";
		}
	}
	return "finding";
}

/**
 * Whether a failure of Playwright may open the fallback.
 *
 * A finding never does: the application is broken, not the browser.
 */
export function mayFallBack(failure: PlaywrightFailure): boolean {
	return classifyPlaywrightFailure(failure) === "availability";
}
