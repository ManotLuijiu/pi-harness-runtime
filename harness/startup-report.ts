/**
 * The startup messages that report a missing credential.
 *
 * The messages are built by pure functions so that the rules can be tested
 * without starting the whole extension:
 *
 * - a missing credential must carry at least one `echo` command,
 * - the Jev line must keep its fix commands - `HarnessStartupStatus.update`
 *   replaces a message BY LABEL, so a later message with the same label
 *   would silently drop them,
 * - LINE must not be reported as configured when the audit could not run.
 */

import type {
	ExposedKeyDirectory,
	ExposedKeyFile,
	KeyFileAuditResult,
} from "./key-file-audit.ts";

export type StartupStatus = "wait" | "ok" | "info" | "warn" | "err";

export interface StartupReport {
	/** The label of the startup line ("Jev", "Relay", "LINE"). */
	label: string;
	/** The text of the line. */
	text: string;
	/** The status marker of the line. */
	status: StartupStatus;
	/** The fix instructions below the line. */
	details: string[];
}

/**
 * A one-line, length-limited version of an error message.
 *
 * The startup summary renders one line per service - a raw error message can
 * contain newlines (which break the tree) and can be very long (which buries
 * the instruction). A client error can also carry the relay url, and the url
 * can carry the auth token - a credential is never printed into the summary.
 */
export function oneLineError(error: unknown, maxLength = 160): string {
	const raw = error instanceof Error ? error.message : String(error);
	const flat = raw.replace(/\s+/g, " ").trim();
	// A credential can travel in many shapes - a url parameter, a url path
	// (the Telegram bot token), a header or a "name: value" pair. Every
	// shape is redacted; an ordinary word like "authorization failed" is not.
	const redacted = flat
		// A url parameter: ?token=... &api_key=...
		.replace(
			/((?:^|[?&;,\s])(?:[a-z0-9_-]*(?:token|auth|key|secret|password|passwd|pwd|jwt|session|sig)[a-z0-9_-]*)=)[^\s&"',;]+/gi,
			"$1<redacted>",
		)
		// A header with an unambiguous credential name - every value is
		// redacted ("token: x", "X-Api-Key: y").
		.replace(
			/(\b(?:x-)?(?:api[-_]?key|access[_-]?token|auth[_-]?token|token|secret|password|passwd|pwd)\b\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s&"',;]+)/gi,
			"$1<redacted>",
		)
		// A header with an ambiguous name - only a value that looks like a
		// credential is redacted ("Authorization: Bearer x").
		.replace(
			/(\b(?:x-)?(?:authorization|auth|key|jwt|session|sig)\b\s*[:=]\s*)("[^"]*"|'[^']*'|Bearer\s+[^\s"',;]+|Basic\s+[^\s"',;]+|[A-Za-z0-9_.\-]{4,})/gi,
			"$1<redacted>",
		)
		// A url path: "/bot123456:ABC-DEF/", "/token/abc12345".
		// The boundary is "not a digit" and not a word boundary, so a
		// token that is glued to a word ("xbot123:ABC-DEF") is redacted
		// as well.
		.replace(/(^|[^0-9])\d{6,}:[A-Za-z0-9_\-]{4,}/g, "$1<redacted>")
		.replace(
			/(\/((?:access_token|api[-_]?key|token|secret)[=/]))[A-Za-z0-9_\-:]{4,}/gi,
			"$1<redacted>",
		)
		// A bare "Bearer x" without a header name.
		.replace(/(\bbearer\b\s+)[^\s"',;]+/gi, "$1<redacted>");
	return redacted.length > maxLength ? `${redacted.slice(0, maxLength - 1)}…` : redacted;
}

/**
 * The Jev line for a missing API key.
 *
 * The fix commands live in this message - nothing may replace it later.
 */
export function jevMissingKeyReport(fixes: string[]): StartupReport {
	return {
		label: "Jev",
		text: "API key missing; question detection active, auto-continue unavailable",
		status: "warn",
		details: [...fixes, "Or set TYPESAFE_API_KEY (or OPENROUTER_API_KEY) in the environment."],
	};
}

/**
 * The Beads line for the issue tracker of the session.
 *
 * The harness keeps its issues with bd (beads): the loop of the session
 * closes an issue with it, and the checklist before a commit asks for the
 * open ones. A user without bd gets a session where a part of the harness
 * is silently missing, so the notice names the dependency and the way to
 * install it.
 *
 * The notice is shown when the tracker is there as well: a dependency the
 * user cannot see is a dependency the user cannot install.
 */
export function beadsReport(options: {
	/** Is bd installed? */
	available: boolean;
	/** The version of bd, when it was read. */
	version?: string | undefined;
}): StartupReport {
	if (options.available) {
		const version = options.version ? ` ${options.version}` : "";
		return {
			label: "Beads",
			text: `bd (beads) is the issue tracker of this session${version}`,
			status: "info",
			details: [
				"The harness keeps its issues with bd: `bd ready` lists the open ones.",
			],
		};
	}
	return {
		label: "Beads",
		text: "bd (beads) not installed; the issue tracker of the session is unavailable",
		status: "warn",
		details: [
			"Install beads: npm install -g @beads/bd",
			"or: brew install beads",
			"or: curl -fsSL https://raw.githubusercontent.com/gastownhall/beads/main/scripts/install.sh | bash",
			"The harness keeps its issues with bd: the loop of the session and the checklist before a commit need it.",
		],
	};
}

/**
 * Should the relay be reported at all?
 *
 * The relay is an optional feature: a user who never set it up must not see
 * a permanent warning with fix commands on every start. The line appears as
 * soon as a relay key file exists or as soon as the Telegram channel works
 * (the relay serves the Telegram callbacks).
 */
export function relayShouldBeReported(options: {
	hasRelayKeyFile: boolean;
	telegramConfigured: boolean;
}): boolean {
	return options.hasRelayKeyFile || options.telegramConfigured;
}

/**
 * The Relay line for an endpoint that is not fully configured.
 *
 * `reasons` names the real cause (e.g. "rejected source: env RELAY_WS_URL
 * (not a ws:// or wss:// URL)") so the user does not create a key file for a
 * problem that lives in the environment. It never contains a secret.
 */
export function relayEndpointReport(options: {
	missingUrl: boolean;
	missingToken: boolean;
	reasons: string[];
	fixes: string[];
}): StartupReport {
	let text = "two-way streaming off; no relay URL configured";
	if (options.missingUrl && options.missingToken) {
		text = "two-way streaming off; no relay endpoint configured";
	} else if (options.missingToken) {
		text = "two-way streaming off; no relay auth token configured";
	}
	// A warning without an instruction is not actionable: when the caller
	// could not produce a fix command, name the files to look at.
	const details = [...options.reasons, ...options.fixes];
	if (details.length === 0) {
		details.push(
			"Check the relay URL and the auth token in ~/.pi-harness-runtime/keys/ (relay-ws-url.txt, relay-auth-token.txt).",
		);
	}
	// Exactly one reload instruction - a fix that already mentions a reload
	// must not be followed by a second one.
	if (!details.some((detail) => /reload/i.test(detail))) {
		details.push("Then reload Pi.");
	}
	return {
		label: "Relay",
		text,
		status: "warn",
		details,
	};
}

/**
 * The line for key files that other users on this machine can read.
 *
 * A key file is a secret, and a secret that the group or the others can
 * read is published to every account on the machine. Nothing else notices:
 * the harness reads the file successfully, so no feature fails and no other
 * line warns. This line is the only place where the fact can surface.
 *
 * The line tells the user what to do. A fact without an action leaves the
 * reader with a warning they cannot act on, so the text carries the command
 * itself: "make it private: chmod 600 <file>". The line names the count, the
 * command and the reason a repair did not happen - and never a value.
 */
export function exposedKeyFilesReport(options: {
	/** The key files that other users can read. */
	exposed: ExposedKeyFile[];
	/** The directories of the key tree that other users can reach. */
	exposedDirectories?: ExposedKeyDirectory[];
	/** The `chmod` command that repairs the whole key tree. */
	fixes: string[];
	/** The `chmod` command that repairs one exposed key file. */
	fileFixes?: string[];
	/** The entries the harness could not repair itself. */
	unrepairable?: {
		/** The path as the user reads it (the home directory as "~"). */
		path: string;
		/** The command that repairs it (with sudo). */
		command: string;
		/** Why the harness could not repair it. */
		reason: string;
	}[];
	/**
	 * The commands that replace a key file of another account with a
	 * private copy of itself.
	 */
	replacements?: {
		/** The path of the file, as the user reads it. */
		path: string;
		/** The command that replaces the file with a private copy. */
		command: string;
	}[];
}): StartupReport | null {
	const directories = options.exposedDirectories ?? [];
	if (options.exposed.length === 0 && directories.length === 0) return null;
	const files = options.exposed.length;
	const dirs = directories.length;
	const fact = exposedPermissionText(files, dirs);
	const details: string[] = [];

	// The entries the harness could not repair: the user has to do it, and
	// the reason decides how.
	details.push(
		...unrepairableDetails(
			options.unrepairable ?? [],
			options.replacements ?? [],
		),
	);


	const fileFixes = options.fileFixes ?? [];
	const oneFile = files === 1 && dirs === 0 && fileFixes.length === 1;
	const oneDirectory = files === 0 && dirs === 1 && options.fixes.length > 0;

	let text: string;
	if (oneFile) {
		text = `${fact} - make it private: ${fileFixes[0]}`;
	} else if (oneDirectory) {
		text = `${fact} - make it private: ${options.fixes[0]}`;
	} else {
		text = `${fact} - make them private with the command below`;
		details.push(...options.fixes);
		if (options.fixes.length === 0) {
			details.push(
				"Make the key directory private: chmod 700 ~/.pi-harness-runtime/keys",
			);
		}
	}

	// Why the warning appears on some machines and not on others.
	details.push(
		"A key file is private with the mode 600. The mode comes from the shell that created the file: the umask 022 gives a new file the mode 644. That is why the warning appears on some machines and not on others.",
	);

	return { label: "Keys", text, status: "warn", details };
}

/**
 * What the user has to do about an entry the harness could not repair.
 *
 * The reason decides the action: another account needs `sudo` or its owner,
 * a read-only file system cannot be changed at all, and a file that is gone
 * needs nothing. The path is a line of its own, so the instruction that
 * follows stays readable on a narrow terminal.
 */
/**
 * The advice for every entry the harness could not repair.
 *
 * The entries are few and each of them carries its own reason, so the
 * advice is built here and the line stays readable.
 */
function unrepairableDetails(
	unrepairable: {
		path: string;
		command: string;
		reason: string;
	}[],
	replacements: { path: string; command: string }[],
): string[] {
	const details: string[] = [];
	for (const failure of unrepairable) {
		const replacement = replacements.find(
			(item) => item.path === failure.path,
		);
		details.push(...unrepairableAdvice(failure, replacement));
	}
	return details;
}

function unrepairableAdvice(
	failure: {
		path: string;
		command: string;
		reason: string;
	},
	replacement?: { path: string; command: string },
): string[] {
	const path = failure.path;
	const command = failure.command;
	switch (failure.reason) {
		case "owned by another account":
			return [
				path,
				"The harness could not change it: the file belongs to another account.",
				...(replacement ? replacementAdvice(replacement) : []),
				sudoAsk(),
				command,
			];
		case "not permitted":
			return [
				path,
				"The harness could not change it: the permissions are not yours to change.",
				sudoAsk(),
				command,
			];
		case "read-only":
			return [
				path,
				"The harness could not change it: the file system is read-only. Run the command where the file can be written.",
			];
		case "gone":
			return [path, "The harness could not change it: the file is gone. Nothing to do."];
		default:
			return [path, "The harness could not change it. Run the command yourself."];
	}
}

/**
 * The offer to run the command with `sudo`.
 *
 * The offer is a question, so the user decides. The command runs with
 * `sudo -n`, so it never waits for a password: a password belongs in the
 * terminal of the user and never in the chat of the agent.
 */
/**
 * The offer to replace a file of another account with a private copy.
 *
 * The offer stands next to the sudo command because it is the cheaper way:
 * the key directory belongs to the user, so the copy needs no root. The
 * harness does not run it - a file of another account may be written by a
 * process of that account, and that is the decision of the user.
 */
function replacementAdvice(replacement: {
	path: string;
	command: string;
}): string[] {
	return [
		"The key directory is yours, so the file can be replaced without root:",
		replacement.command,
		"The replacement keeps the value, sets the mode 600 and renames the copy over the file; the original stays untouched when it fails.",
		"The harness does not do it silently: a file of another account may be written by a process of that account.",
	];
}

function sudoAsk(): string {
	return "May the agent run the command below with sudo for you? It uses `sudo -n`, so it never waits for a password. If your sudo asks for one, run the command in your own terminal. A password never belongs in the chat.";
}

/**
 * The text of the exposure line.
 *
 * It names the count and never a value: the line says that other users on
 * the machine can read the files, it never says what is in them.
 */
function exposedPermissionText(files: number, directories: number): string {
	if (files > 0 && directories > 0) {
		return `${files} key file(s) and ${directories} director(y/ies) of the key tree can be read by other users on this machine`;
	}
	if (files > 0) {
		return files === 1
			? "1 key file can be read by other users on this machine"
			: `${files} key files can be read by other users on this machine`;
	}
	return directories === 1
		? "1 directory of the key tree can be read by other users on this machine"
		: `${directories} directories of the key tree can be read by other users on this machine`;
}

/**
 * The two steps that create a usable LINE channel.
 *
 * They are shown whenever the credentials are missing: a warning that names
 * only the key files leaves the user without a way to get the values.
 */
export const LINE_SETUP_STEPS: readonly string[] = [
	"Create a LINE Messaging API channel in LINE Developers Console.",
	"Issue a Long-term channel access token and get Your user ID from Basic settings.",
];

/**
 * The LINE line.
 *
 * The line is ALWAYS reported: Telegram and LINE are the two notification
 * channels, and a fresh install must show both of them next to each other -
 * a user who has never heard of LINE cannot miss the channel they do not
 * have yet.
 *
 * "Disabled" is never inferred from the absence of key files. Only an
 * explicit opt-out (the user turned the channel off) produces the
 * informational disabled state.
 *
 * The audit is passed in (and not read here) so that the rule "never report
 * LINE as configured when the audit failed" can be tested.
 */
export function lineConfigurationReport(options: {
	/** The audit result, or null when the audit could not run. */
	audit: KeyFileAuditResult | null;
	/**
	 * Did the user explicitly turn the LINE channel off?
	 *
	 * A missing key file is NOT a disabled channel - it is a channel that was
	 * never configured.
	 */
	disabled?: boolean;
	/**
	 * The fix commands for Telegram.
	 *
	 * They are shown when the LINE channel cannot start because Telegram is
	 * not configured - the LINE line must not be the only warning without an
	 * action.
	 */
	telegramFixes?: string[];
	/**
	 * What happened to the LINE channel in this run?
	 *
	 * - "started"     = the channel was really initialized (the runtime
	 *                   reports the green line itself)
	 * - "failed"      = the credentials were there but the channel did not
	 *                   start
	 * - "not-started" = the channel was never started (the LINE channel is
	 *                   started inside initTelegram, which returns early when
	 *                   Telegram itself is not configured)
	 */
	channelState?: "started" | "failed" | "not-started";
	/** Is Telegram configured? The LINE channel starts together with it. */
	telegramConfigured?: boolean;
	/** The fix commands for the missing LINE credentials. */
	fixes: string[];
	/**
	 * The fix commands for the channel access token only.
	 *
	 * The startup check validates the ACCESS TOKEN. The user id is only the
	 * recipient of the messages, so a failed check must not point at
	 * line-user-id.txt.
	 */
	accessTokenFixes?: string[];
	/**
	 * Why the channel did not start (from the adapter).
	 *
	 * It says WHICH problem it is - an invalid or revoked token, a LINE API
	 * failure or a network failure - and it never contains a credential.
	 */
	channelDiagnostic?: string | null;
}): StartupReport | null {
	const channelState = options.channelState ?? "not-started";

	// An explicit opt-out is an information, not a warning: the user asked
	// for it and the channel works as told.
	if (options.disabled) {
		return {
			label: "LINE",
			text: "disabled",
			status: "info",
			details: [
				"The LINE channel is turned off in the notification settings.",
				"Turn it on again with: /notify-settings line on",
			],
		};
	}

	if (!options.audit) {
		// The audit failed: LINE must not be reported as configured.
		const details = options.fixes.length > 0 ? options.fixes : [];
		if (details.length === 0) {
			details.push(
				"Check the LINE credentials in ~/.pi-harness-runtime/keys/ (line-access-token.txt, line-user-id.txt).",
			);
		}
		return {
			label: "LINE",
			text: "could not read the key files",
			status: "warn",
			details,
		};
	}
	const missing = options.audit.byFeature.get("LINE") ?? [];
	if (missing.length > 0) {
		// The credentials are missing (no key file at all, or a file the
		// reader rejects). The warning names the two files AND the two steps
		// that produce their values - otherwise the user is stuck.
		return {
			label: "LINE",
			text: "credentials missing; notifications unavailable",
			status: "warn",
			details: [
				...LINE_SETUP_STEPS,
				...options.fixes,
				"Then reload Pi so the channel is checked again.",
			],
		};
	}
	if (channelState === "started") {
		// The runtime reported the green line itself ("configured and
		// enabled") - a second LINE line would only overwrite it.
		return null;
	}
	if (channelState === "failed") {
		// The credentials are there but the channel did not start - the
		// channel access token is what the startup check validates, so
		// the user id must not be named as the cause.
		const details = [
			...(options.accessTokenFixes && options.accessTokenFixes.length > 0
				? options.accessTokenFixes
				: options.fixes),
		];
		if (options.channelDiagnostic) {
			details.push(options.channelDiagnostic);
		}
		details.push(
			"The startup check validates the channel access token - the user id is only the recipient of the messages.",
		);
		details.push(
			"Fix the file, then reload Pi so the channel is checked again.",
		);
		return {
			label: "LINE",
			text: "configured but the LINE channel did not start",
			status: "warn",
			details,
		};
	}
	// The credentials are there but the channel was never started in this
	// run - say so instead of showing a green line. The cause differs:
	// without Telegram the channel cannot start at all, with Telegram the
	// credentials were simply created after the harness was loaded.
	const cause = options.telegramConfigured
		? "The LINE channel starts together with the Telegram channel - the key files were created after Pi was loaded."
		: "The LINE channel starts together with the Telegram channel - it cannot start before Telegram works.";
	return {
		label: "LINE",
		// The text names the action - a reload only helps when Telegram
		// works; otherwise the user has to configure Telegram first.
		text: options.telegramConfigured
			? "configured; reload Pi to enable the channel"
			: "configured; Telegram must be configured first",
		status: "warn",
		details: [
			cause,
			// Without Telegram the user needs the Telegram commands - the
			// line must not be the only warning without an action.
			...(options.telegramConfigured ? [] : (options.telegramFixes ?? [])),
		],
	};
}
