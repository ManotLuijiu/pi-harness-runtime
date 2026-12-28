import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * The room that is left for another attempt after a compaction.
 *
 * A compaction that leaves too little room turns a recovery into a second
 * attempt that cannot fit: the provider answers with an overflow error, the
 * harness compacts again, and the session burns its window on failures.
 * The recovery therefore measures the room before it continues anything.
 *
 * The measurement has three sources, and the report says which one it used:
 *
 * - The input usage that the provider measured for the latest call since the
 *   last compaction. This is the size of the context as it is now, counted
 *   by the provider itself: it already contains the system
 *   instructions, the tool definitions, the skills, the summary and the
 *   retained messages, so nothing is counted twice.
 * - The estimate of the context that pi keeps. It is an estimate, and it is
 *   the only number that exists while no provider call followed the
 *   compaction.
 * - The input usage that the provider measured for the last call of the run.
 *   It describes the context before the compaction, so it is bigger than the
 *   context that is left: it is used as the conservative estimate.
 *
 * A measurement that nobody took is not a measurement. The absence of a
 * number is "unknown", and it never forbids a recovery: only a measurement
 * that says the context has no room does.
 */

/** How the numbers of the headroom were obtained. */
export type HeadroomKind = "measured" | "estimated" | "unknown";

/** The verdict of a measurement of the headroom. */
export type HeadroomVerdict = "enough" | "insufficient" | "unknown";

/**
 * The numbers that the headroom is measured from.
 */
export interface RecoveryHeadroomInput {
	/** The size of the window of the model. */
	contextWindow?: number | null;
	/** The input usage that the provider measured for the latest call since the last compaction. */
	postCompactionInputTokens?: number | null;
	/** The tokens of the context that pi estimates now. */
	estimatedContextTokens?: number | null;
	/** The input usage that the provider measured for the last call of the run. */
	lastInputTokens?: number | null;
	/** The reserve that the output of the next turn needs. */
	reserveTokens?: number | null;
}

/**
 * What the measurement of the headroom says.
 */
export interface RecoveryHeadroomMeasurement {
	/** Whether the numbers are measured or estimated. */
	kind: HeadroomKind;
	/** The size of the window of the model. */
	contextWindow?: number;
	/** The tokens of the context that are in use. */
	usedTokens?: number;
	/** The reserve that the output of the next turn needs. */
	reserveTokens?: number;
	/** The room that is left for the next turn. */
	headroomTokens?: number;
	/** Where the numbers came from. */
	source: string;
}

/**
 * The compaction settings of Pi, as far as the reserve needs them.
 *
 * Pi 1.11 can name a reserve per model beside the ordinary one. An older Pi
 * ignores the overrides, and its settings do not carry them.
 */
export interface CompactionReserveSettings {
	reserveTokens?: unknown;
	modelOverrides?: Record<string, { reserveTokens?: unknown } | undefined>;
}

/** A number of tokens, or nothing when the value is no such number. */
function tokensOf(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0
		? value
		: undefined;
}

/**
 * The reserve of a setting, in the order of Pi: the override of the model,
 * then the ordinary reserve.
 */
function reserveOf(
	settings: CompactionReserveSettings | undefined,
	modelKey: string | undefined,
): number | undefined {
	const override = modelKey
		? tokensOf(settings?.modelOverrides?.[modelKey]?.reserveTokens)
		: undefined;
	return override ?? tokensOf(settings?.reserveTokens);
}

/**
 * The reserve that Pi uses for its own compaction.
 *
 * Pi publishes the settings that the user wrote, without its defaults. A
 * setting that is absent is therefore the default of Pi and not zero.
 */
export function resolveReserveTokens(
	settings: CompactionReserveSettings | undefined,
	modelKey: string | undefined,
	defaultReserve: number,
): number {
	return reserveOf(settings, modelKey) ?? defaultReserve;
}

/**
 * The path of the core of Pi: a leading tilde is the home of the user.
 */
function expandTilde(path: string, home: string): string {
	if (path === "~") return home;
	if (path.startsWith("~/")) return join(home, path.slice(2));
	return path;
}

/**
 * The reserve of Pi, as the session sees it.
 *
 * The api of Pi publishes no settings, so the harness reads the two files
 * that Pi reads: the settings of the agent and the settings of the project,
 * the project overriding the agent. A reserve that the api publishes wins
 * over the files: the api of a later Pi may publish it. A reserve that
 * nobody knows is the default of Pi.
 */
export function resolveCompactionReserveTokens(options: {
	published?: CompactionReserveSettings;
	/** The model that runs, as Pi names it: `provider/id`. */
	modelKey?: string;
	cwd?: string;
	agentDir?: string;
	defaultReserve: number;
	readFile?: (path: string) => string | undefined;
}): number {
	const published = reserveOf(options.published, options.modelKey);
	if (published !== undefined) {
		return published;
	}
	const fromFiles = readPiCompactionReserveTokens({
		cwd: options.cwd,
		modelKey: options.modelKey,
		agentDir: options.agentDir,
		readFile: options.readFile,
	});
	return fromFiles ?? options.defaultReserve;
}

/**
 * The reserve of Pi, read from the settings that Pi itself reads.
 *
 * The extension api of Pi publishes no settings, so the harness reads the
 * two files that Pi reads: the settings of the agent and the settings of
 * the project, the project overriding the agent. A file that is missing,
 * unreadable or broken leaves the reserve unknown, and the unknown reserve
 * is the default of Pi.
 *
 * Pi ignores the settings of the project when the project is not trusted,
 * and the extension api publishes no trust state, so the harness cannot
 * know it and reads the file of the project anyway. The reserve only moves
 * the estimate of the room, and the room is measured again at every
 * boundary.
 */
export function readPiCompactionReserveTokens(options?: {
	cwd?: string;
	modelKey?: string;
	agentDir?: string;
	readFile?: (path: string) => string | undefined;
}): number | undefined {
	const read =
		options?.readFile ??
		((path: string): string | undefined => {
			try {
				if (!existsSync(path)) return undefined;
				return readFileSync(path, "utf8");
			} catch {
				return undefined;
			}
		});

	const home = process.env.HOME || process.env.USERPROFILE || homedir();
	// The core of Pi reads the agent directory from this variable and
	// expands a leading tilde, so the harness reads the same settings file
	// as the core.
	const agentDir = expandTilde(
		options?.agentDir ?? process.env.PI_CODING_AGENT_DIR ?? join(home, ".pi", "agent"),
		home,
	);
	const cwd = options?.cwd ?? process.cwd();

	const global = readSettings(read(join(agentDir, "settings.json")));
	const project = readSettings(read(join(cwd, ".pi", "settings.json")));

	// Pi merges the two files key by key and resolves the model afterwards, so
	// an override of the agent wins over the ordinary reserve of the project.
	const key = options?.modelKey;
	const override = key
		? (project?.compaction?.modelOverrides?.[key]?.reserveTokens ??
			global?.compaction?.modelOverrides?.[key]?.reserveTokens)
		: undefined;
	const ordinary =
		project?.compaction?.reserveTokens ?? global?.compaction?.reserveTokens;
	return tokensOf(override) ?? tokensOf(ordinary);
}

/** The compaction part of a settings file. A broken file is no file. */
function readSettings(
	text: string | undefined,
): { compaction?: CompactionReserveSettings } | undefined {
	if (!text) return undefined;
	try {
		const parsed = JSON.parse(text) as {
			compaction?: CompactionReserveSettings;
		};
		return parsed && typeof parsed === "object" ? parsed : undefined;
	} catch {
		return undefined;
	}
}

function finiteNumber(value: number | null | undefined): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0
		? value
		: undefined;
}

/**
 * Measure the room that is left for another attempt.
 *
 * The measurement never invents a number: a missing input stays missing, and
 * the kind of the result says whether the numbers were measured or
 * estimated.
 */
export function measureRecoveryHeadroom(
	input: RecoveryHeadroomInput,
): RecoveryHeadroomMeasurement {
	const contextWindow = finiteNumber(input.contextWindow);
	const reserveTokens = finiteNumber(input.reserveTokens) ?? 0;

	const build = (
		usedTokens: number,
		kind: HeadroomKind,
		source: string,
	): RecoveryHeadroomMeasurement => ({
		kind,
		...(contextWindow !== undefined ? { contextWindow } : {}),
		usedTokens,
		reserveTokens,
		...(contextWindow !== undefined
			? { headroomTokens: contextWindow - usedTokens - reserveTokens }
			: {}),
		source,
	});

	const measured = finiteNumber(input.postCompactionInputTokens);
	if (measured !== undefined) {
		return build(
			measured,
			"measured",
			"the input usage that the provider measured after the compaction",
		);
	}

	const estimated = finiteNumber(input.estimatedContextTokens);
	if (estimated !== undefined) {
		return build(estimated, "estimated", "the estimate of the context");
	}

	const last = finiteNumber(input.lastInputTokens);
	if (last !== undefined) {
		return build(
			last,
			"estimated",
			"the last input usage that the provider measured",
		);
	}

	return {
		kind: "unknown",
		...(contextWindow !== undefined ? { contextWindow } : {}),
		reserveTokens,
		source: "no measurement of the context",
	};
}

/**
 * What the measurement says about another attempt.
 *
 * "enough" and "insufficient" are measurements, and "unknown" is the
 * absence of a measurement. A measurement that says the context has no room
 * stops the recovery; the absence of a measurement does not.
 */
export function headroomVerdict(
	measurement: RecoveryHeadroomMeasurement,
): HeadroomVerdict {
	if (measurement.kind === "unknown") return "unknown";
	if (measurement.headroomTokens === undefined) return "unknown";
	return measurement.headroomTokens > 0 ? "enough" : "insufficient";
}

/**
 * The headroom of the measurement, as the human reads it.
 */
export function formatHeadroom(
	measurement: RecoveryHeadroomMeasurement,
): string {
	if (measurement.kind === "unknown") {
		return "the headroom could not be measured";
	}
	const headroom = measurement.headroomTokens ?? 0;
	const parts = [
		`${headroom} tokens of headroom left`,
		`${measurement.usedTokens ?? 0} used`,
		`${measurement.reserveTokens ?? 0} reserved`,
	];
	if (measurement.contextWindow !== undefined) {
		parts.push(`window ${measurement.contextWindow}`);
	}
	const kind = measurement.kind === "measured" ? "measured" : "estimated";
	return `${parts.join(", ")} (${kind}: ${measurement.source})`;
}

/**
 * The notice of a recovery that waits for room.
 *
 * The notice names the reason, the size of the room and the way out. The
 * work of the request stays open: a recovery that waits is not a failure of
 * the request, and the checkpoint and the open todos stay available.
 */
export function contextWaitNotice(
	measurement: RecoveryHeadroomMeasurement,
	options?: {
		/** What the recovery does now. */
		action?: string;
		/** Pi reported that its own retry of the truncated turn is over. */
		retryExhausted?: boolean;
	},
): string {
	const action =
		options?.action ??
		"the run stops until the context has room; the open todos and the checkpoint stay available";
	const headroom =
		options?.retryExhausted && measurement.kind === "unknown"
			? "pi exhausted its retry and the headroom could not be measured"
			: formatHeadroom(measurement);
	return `[WAIT] Context still too large after compaction | ${headroom} | ${action}`;
}
