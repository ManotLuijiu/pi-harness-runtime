/**
 * The disk status of the workspace.
 *
 * The sampler owns the lifecycle of the measurement: the first sample, the
 * refresh at most once a minute, the deduplication of the reads, the guard
 * that keeps one filesystem read outstanding at a time and the disposal of
 * the timer at reload and at shutdown.
 *
 * The sampler is observational. It reads the statistics of one filesystem
 * and nothing else: it never deletes a file, never stops a service, never
 * blocks a tool and never asks a judge.
 */

import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
	DEFAULT_DISK_THRESHOLDS,
	measureDiskUsage,
	resolveDiskThresholds,
	unavailableDiskSnapshot,
	withDiskLevel,
} from "../packages/contracts/dist/workspace-disk.js";
import type {
	DiskSnapshot,
	DiskThresholdSetting,
	DiskThresholds,
} from "../packages/contracts/dist/workspace-disk.js";

/**
 * The interval of the refresh.
 *
 * A minute is short enough to notice a filling disk and long enough to
 * leave the filesystem alone.
 */
export const DISK_REFRESH_INTERVAL_MS = 60_000;

/**
 * How long a last known value may be shown after a failed refresh.
 *
 * A value that is older than this limit is not shown at all: an old
 * healthy value must never be read as the current state.
 */
export const DISK_STALE_LIMIT_MS = 5 * 60_000;

/**
 * The reader of the configured thresholds.
 */
export type DiskThresholdReader = () => Promise<{
	thresholds: DiskThresholds;
	problems: string[];
}>;

/**
 * The measurement of the disk.
 */
export type DiskMeasurement = (workspacePath: string) => Promise<DiskSnapshot>;

/**
 * The options of the sampler.
 */
export interface WorkspaceDiskSamplerOptions {
	/** The measurement. The default reads the statistics of the runtime. */
	measure?: DiskMeasurement;
	/** The reader of the thresholds. The default reads the settings of Pi. */
	readThresholds?: DiskThresholdReader;
	/** The clock. The default is the wall clock. */
	now?: () => number;
	/** The interval of the refresh. The default is a minute. */
	refreshIntervalMs?: number;
	/** The call that receives every new snapshot. */
	onUpdate?: (snapshot: DiskSnapshot | null) => void;
}

/**
 * The cached status of the disk of the workspace.
 */
export class WorkspaceDiskSampler {
	private readonly measure: DiskMeasurement;
	private readonly readThresholds: DiskThresholdReader;
	private readonly now: () => number;
	private readonly refreshIntervalMs: number;
	private readonly onUpdate: ((snapshot: DiskSnapshot | null) => void) | undefined;

	private workspace: string | null = null;
	private generation = 0;
	private snapshot: DiskSnapshot | null = null;
	private thresholds: DiskThresholds = DEFAULT_DISK_THRESHOLDS;
	private problems: string[] = [];
	private lastSampleAt = 0;
	private inFlight: {
		workspace: string;
		generation: number;
		promise: Promise<void>;
	} | null = null;
	private pending: {
		workspace: string;
		generation: number;
		force: boolean;
		waiters: Array<() => void>;
	} | null = null;
	private timer: ReturnType<typeof setTimeout> | null = null;
	private disposed = false;

	constructor(options: WorkspaceDiskSamplerOptions = {}) {
		this.measure = options.measure ?? ((path: string) => measureDiskUsage(path));
		this.readThresholds =
			options.readThresholds ??
			(async () => {
				const resolved = await readDiskThresholdSettings();
				return { thresholds: resolved.thresholds, problems: resolved.problems };
			});
		this.now = options.now ?? Date.now;
		this.refreshIntervalMs = options.refreshIntervalMs ?? DISK_REFRESH_INTERVAL_MS;
		this.onUpdate = options.onUpdate;
	}

	/**
	 * The snapshot that the row renders.
	 *
	 * The value is null until the first measurement finishes, and it never
	 * blocks the paint of the row.
	 */
	get current(): DiskSnapshot | null {
		return this.snapshot;
	}

	/**
	 * The thresholds that are in force.
	 */
	getThresholds(): DiskThresholds {
		return this.thresholds;
	}

	/**
	 * The problems of the configured thresholds.
	 */
	getProblems(): string[] {
		return [...this.problems];
	}

	/**
	 * The workspace that is measured.
	 */
	getWorkspace(): string | null {
		return this.workspace;
	}

	/**
	 * Start the sampling of a workspace.
	 *
	 * The first sample starts at once. The refresh is armed by the
	 * measurement itself, so the next refresh is due one interval after
	 * the last measurement finished.
	 */
	start(workspacePath: string): void {
		this.setWorkspace(workspacePath);
	}

	/**
	 * Arm the next refresh.
	 *
	 * The refresh is due one interval after the last measurement
	 * finished, so the value of the row is never older than the interval
	 * and the filesystem is never read twice inside one interval.
	 *
	 * The timer is the pacer of the refresh: its tick measures even when
	 * the rate limit of sample() would skip it, because the due time was
	 * computed from the last measurement and not from the moment the
	 * timer was armed.
	 */
	private scheduleRefresh(): void {
		if (this.disposed) return;
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = null;
		}
		const target = this.workspace;
		if (!target) return;
		const due = this.lastSampleAt + this.refreshIntervalMs;
		// The delay is never negative, and it is rounded up so the tick
		// cannot arrive before the value is due.
		const delay = Math.max(1, due - this.now() + 1);
		this.timer = setTimeout(() => {
			this.timer = null;
			if (this.disposed) return;
			void this.sample(target, { force: true }).then(() =>
				this.scheduleRefresh(),
			);
		}, delay);
		// The timer must not keep the process of Pi alive on its own.
		this.timer.unref?.();
	}

	/**
	 * Point the sampler at a workspace.
	 *
	 * A switch of the workspace invalidates the cache and starts a new
	 * measurement. The result of a measurement that belongs to the previous
	 * workspace is dropped when it arrives.
	 */
	setWorkspace(workspacePath: string): void {
		if (this.disposed) return;
		if (workspacePath === this.workspace) return;
		this.workspace = workspacePath;
		this.generation += 1;
		this.snapshot = null;
		this.lastSampleAt = 0;
		void this.sample(workspacePath, { force: true });
	}

	/**
	 * Measure the disk of a workspace.
	 *
	 * A measurement that is not older than the refresh interval is skipped,
	 * and a measurement of the same workspace that is still running is
	 * joined instead of started again.
	 *
	 * Only one filesystem read is outstanding at a time. A measurement that
	 * is asked for while another one runs waits for it: the filesystem is
	 * never read twice at the same time, not even when the workspace
	 * changes while a read is outstanding.
	 */
	async sample(
		workspacePath: string,
		options: { force?: boolean } = {},
	): Promise<void> {
		if (this.disposed) return;
		const now = this.now();
		if (
			!options.force &&
			this.lastSampleAt > 0 &&
			now - this.lastSampleAt < this.refreshIntervalMs
		) {
			return;
		}
		const running = this.inFlight;
		if (running) {
			if (
				running.workspace === workspacePath &&
				running.generation === this.generation
			) {
				return running.promise;
			}
			return this.deferSample(workspacePath, options.force === true);
		}
		return this.startSample(workspacePath, this.generation);
	}

	/**
	 * Wait for the outstanding read and measure afterwards.
	 *
	 * The request is remembered instead of started, so the filesystem is
	 * read once at a time. The newest request wins: a workspace that is
	 * asked for again replaces the older one, because the workspace of the
	 * session is the one that the row shows.
	 */
	private deferSample(workspacePath: string, force: boolean): Promise<void> {
		return new Promise<void>((resolve) => {
			const pending = this.pending;
			if (pending) {
				pending.waiters.push(resolve);
				pending.workspace = workspacePath;
				pending.generation = this.generation;
				pending.force = pending.force || force;
				return;
			}
			this.pending = {
				workspace: workspacePath,
				generation: this.generation,
				force,
				waiters: [resolve],
			};
		});
	}

	/**
	 * Start one measurement and remember it as the outstanding read.
	 */
	private startSample(
		workspacePath: string,
		generation: number,
	): Promise<void> {
		const promise = this.runSample(workspacePath, generation).finally(() => {
			if (this.inFlight?.promise === promise) this.inFlight = null;
			this.startPending();
		});
		this.inFlight = { workspace: workspacePath, generation, promise };
		return promise;
	}

	/**
	 * Measure the workspace that was asked for while a read was outstanding.
	 *
	 * The request runs after the outstanding read has settled, so the
	 * filesystem is read once at a time. A request that is not forced is
	 * skipped when the outstanding read has already refreshed the value.
	 */
	private startPending(): void {
		const pending = this.pending;
		if (!pending) return;
		this.pending = null;
		const waiters = pending.waiters;
		const release = () => {
			for (const waiter of waiters) waiter();
		};
		if (this.disposed) {
			release();
			return;
		}
		if (
			!pending.force &&
			this.lastSampleAt > 0 &&
			this.now() - this.lastSampleAt < this.refreshIntervalMs
		) {
			release();
			return;
		}
		void this.startSample(pending.workspace, pending.generation).finally(
			release,
		);
	}

	/**
	 * Dispose the sampler.
	 *
	 * The timer stops and a measurement that is still running may finish,
	 * but its result is dropped.
	 */
	dispose(): void {
		this.disposed = true;
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = null;
		}
		this.inFlight = null;
		const pending = this.pending;
		this.pending = null;
		if (pending) {
			for (const waiter of pending.waiters) waiter();
		}
	}

	/**
	 * One measurement.
	 *
	 * A measurement that fails is a failed measurement and not a failure of
	 * the session: the row names an unavailable disk and the session goes on.
	 * A threshold that cannot be read leaves the default in force, so a
	 * broken settings file never hides a low disk.
	 */
	private async runSample(
		workspacePath: string,
		generation: number,
	): Promise<void> {
		let resolved: { thresholds: DiskThresholds; problems: string[] };
		try {
			resolved = await this.readThresholds();
		} catch {
			resolved = {
				thresholds: DEFAULT_DISK_THRESHOLDS,
				problems: ["the thresholds of the disk could not be read"],
			};
		}
		let measured: DiskSnapshot;
		try {
			measured = await this.measure(workspacePath);
		} catch {
			measured = unavailableDiskSnapshot(
				workspacePath,
				"unknown",
				this.now(),
			);
		}
		// A result of an earlier workspace or an earlier session is dropped.
		if (this.disposed || generation !== this.generation) return;
		this.thresholds = resolved.thresholds;
		this.problems = resolved.problems;
		this.lastSampleAt = this.now();
		this.snapshot = this.snapshotOf(measured);
		this.onUpdate?.(this.snapshot);
		// The next refresh is due one interval after this measurement.
		this.scheduleRefresh();
	}

	/**
	 * The snapshot that the row shows.
	 *
	 * A failed refresh keeps the last known value, but it is marked as
	 * stale and it is dropped when it is too old.
	 */
	private snapshotOf(measured: DiskSnapshot): DiskSnapshot {
		if (measured.status === "available") {
			return withDiskLevel(measured, this.thresholds);
		}
		const previous = this.snapshot;
		if (
			previous &&
			previous.status === "available" &&
			this.now() - previous.measuredAt <= DISK_STALE_LIMIT_MS
		) {
			return { ...previous, stale: true, error: measured.error };
		}
		return measured;
	}
}

/**
 * The settings of the thresholds.
 */
export interface DiskThresholdSettingsOptions {
	/** The workspace of the session. The default is the working directory. */
	cwd?: string;
	/** The agent directory of Pi. The default is the one of the runtime. */
	agentDir?: string;
	/** The reader of a file. The default reads the file of the runtime. */
	readFile?: (path: string) => Promise<string | undefined>;
}

/**
 * The resolved thresholds and the problems of the configuration.
 */
export interface DiskThresholdSettings {
	thresholds: DiskThresholds;
	problems: string[];
}

/**
 * Read the thresholds of the levels from the settings of Pi.
 *
 * The settings live in the settings of the agent (`settings.json`) and in
 * the settings of the project (`<cwd>/.pi/settings.json`). The project
 * overrides the agent. A file that is missing or unreadable leaves the
 * default in place: a broken settings file never hides a low disk.
 *
 * The key is `diskStatus` with the unit in the name:
 *
 * ```json
 * { "diskStatus": { "warnFreeGiB": 15, "critFreeGiB": 5 } }
 * ```
 */
export async function readDiskThresholdSettings(
	options: DiskThresholdSettingsOptions = {},
): Promise<DiskThresholdSettings> {
	const read =
		options.readFile ??
		(async (path: string): Promise<string | undefined> => {
			try {
				return await readFile(path, "utf8");
			} catch {
				return undefined;
			}
		});

	const home = process.env.HOME || process.env.USERPROFILE || homedir();
	// The core of Pi reads the agent directory from this variable, so the
	// harness reads the same settings file as the core.
	const agentDir =
		options.agentDir ?? process.env.PI_CODING_AGENT_DIR ?? join(home, ".pi", "agent");
	const cwd = options.cwd ?? process.cwd();

	const agent = readDiskSettingsFile(await read(join(agentDir, "settings.json")));
	const project = readDiskSettingsFile(await read(join(cwd, ".pi", "settings.json")));
	const settings = project ?? agent;
	if (!settings) {
		return { thresholds: DEFAULT_DISK_THRESHOLDS, problems: [] };
	}
	return resolveDiskThresholds({
		warnFreeGib: settings.warnFreeGiB,
		critFreeGib: settings.critFreeGiB,
	});
}

/**
 * The decoded settings of one file.
 *
 * The foreign value of the file is decoded at its boundary, so nothing
 * that comes from the disk is carried around as an untyped value.
 */
interface DiskSettingsFile {
	warnFreeGiB?: DiskThresholdSetting;
	critFreeGiB?: DiskThresholdSetting;
}

/**
 * The shape of a decoded settings file.
 */
interface DecodedSettings {
	diskStatus?: {
		warnFreeGiB?: DiskThresholdSetting;
		critFreeGiB?: DiskThresholdSetting;
	};
}

/**
 * Read the thresholds of a settings file.
 *
 * The file is decoded at its boundary: a broken file is no file, and a
 * value that is not a number is no value.
 */
function readDiskSettingsFile(text: string | undefined): DiskSettingsFile | undefined {
	if (!text) return undefined;
	const parsed = decodeJson(text);
	if (!parsed) return undefined;
	const section = decodeSection(parsed);
	if (!section) return undefined;
	return {
		warnFreeGiB: section.warnFreeGiB,
		critFreeGiB: section.critFreeGiB,
	};
}

/**
 * The value of a JSON document.
 *
 * A document is a map of named values, and every value of the document is
 * one of the shapes that JSON knows. The value of the document is decoded
 * once, at its boundary, so the code above it never handles a value that
 * it cannot name.
 */
type JsonValue =
	| string
	| number
	| boolean
	| null
	| JsonValue[]
	| { [key: string]: JsonValue };

/**
 * Decode a JSON document.
 *
 * A document that cannot be parsed is no document.
 */
function decodeJson(text: string): JsonValue | undefined {
	try {
		return JSON.parse(text) as JsonValue;
	} catch {
		return undefined;
	}
}

/**
 * Whether a decoded value is a map of named values.
 */
function isJsonObject(value: JsonValue): value is { [key: string]: JsonValue } {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Decode the section of the disk out of a decoded settings file.
 */
function decodeSection(parsed: JsonValue): DecodedSettings["diskStatus"] {
	if (!isJsonObject(parsed)) return undefined;
	const section = parsed.diskStatus;
	if (!isJsonObject(section)) return undefined;
	return {
		warnFreeGiB: decodeThreshold(section.warnFreeGiB),
		critFreeGiB: decodeThreshold(section.critFreeGiB),
	};
}

/**
 * Decode one threshold value.
 *
 * A value that is a number, a number written as text, a boolean or nothing
 * is a value that the validator of the thresholds understands. A value that
 * is an object or a list is no value at all.
 */
function decodeThreshold(value: JsonValue): DiskThresholdSetting | undefined {
	// The value is null or undefined here, but the compiler only narrows that
	// in a program with strict null checks, so the two results are named
	// instead of returned through the value.
	if (value === null || value === undefined) return value === null ? null : undefined;
	if (
		typeof value === "number" ||
		typeof value === "string" ||
		typeof value === "boolean"
	) {
		return value;
	}
	return undefined;
}
