#!/usr/bin/env node
/**
 * Register the bundled Codex MCP bridge automatically.
 *
 * The script adds the bridge that ships with this package to the Codex MCP
 * configuration of the current OS account. The manual command
 * `harness-codex setup` and this script share one registration path, so an
 * entry written by one is recognised by the other.
 *
 * The script never fails its caller: every error is caught, the exit code is
 * 0, and the outcome is one of the stable values:
 *
 *   setup-complete    the entry was added by this run
 *   already-present   the entry exists and points at the bundled bridge
 *   skipped-opt-out   the user opted out of the automatic setup
 *   skipped-no-codex  the Codex CLI was not found on PATH
 *   conflict          an entry with that name exists and is not ours
 *   failed            the registration could not be confirmed
 *   locked            another attempt for this Codex config home is running
 *
 * The output is quiet: nothing is printed when nothing changed, and exactly
 * one line is printed when the entry was really added. The raw output of the
 * Codex CLI and the raw Codex configuration never reach the output or the
 * diagnostics.
 *
 * The opt-out has two forms. The environment variable
 * `PI_HARNESS_CODEX_AUTOSETUP=0` skips the run. A durable opt-out lives in
 * the state of the user under `~/.pi-harness-runtime/`: when the bundled
 * entry was there and is gone later, the user removed it, and the script
 * does not add it again. The durable state is bound to the effective Codex
 * config home (`CODEX_HOME` or `~/.codex`), so two config homes never share
 * it.
 *
 * When the entry is ours, the script also keeps the rule for reviews in
 * `AGENTS.md` of the config home (see `codex-review-rule.js`). The outcome of
 * the registration does not depend on it: the rule has a result of its own,
 * and one line is printed when the rule was written.
 *
 * The attempts for one config home are serialized with a lock that is
 * created atomically. The configuration is read again under the lock before
 * anything is written, and an interrupted attempt leaves a stale lock that
 * the next attempt takes over.
 */

import { randomBytes, createHash } from "node:crypto";
import {
	appendFileSync,
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const OUTCOMES = {
	setupComplete: "setup-complete",
	alreadyPresent: "already-present",
	skippedOptOut: "skipped-opt-out",
	skippedNoCodex: "skipped-no-codex",
	conflict: "conflict",
	failed: "failed",
	locked: "locked",
};

/** The line that is printed when the entry was really added. */
export const ADDED_MESSAGE =
	"Registered the Pi bridge in Codex. A new Codex session will load it.";

/** The environment variable that skips the automatic setup. */
export const OPT_OUT_VARIABLE = "PI_HARNESS_CODEX_AUTOSETUP";

/** A lock older than this is the residue of an interrupted attempt. */
const LOCK_STALE_MS = 120_000;

const ownPath = fileURLToPath(import.meta.url);

/**
 * The shared registration logic of `scripts/codex.js`.
 *
 * The module is loaded with a guarded import, so a broken installation of
 * the shared logic never keeps the automatic setup from loading: the
 * failure becomes the outcome `failed`. The import is dynamic on purpose:
 * a static import would make a broken shared installation keep the whole
 * module from loading.
 */
let shared = null;
let reviewRule = null;
try {
	shared = await import("./codex.js");
	reviewRule = await import("./codex-review-rule.js");
} catch {
	shared = null;
}

/**
 * The shared logic of the registration.
 *
 * The accessor fails when the shared logic could not be loaded, so the
 * caller never works with a half-known configuration.
 */
function sharedLogic() {
	if (!shared) {
		throw new Error("the shared Codex logic is not available");
	}
	return shared;
}

/**
 * The effective Codex config home of an environment.
 *
 * The rule lives in the shared module, so this export delegates to it
 * instead of repeating it. The accessor is synchronous because the shared
 * module is loaded when this module loads.
 */
export function effectiveConfigHome(env = process.env, home = homedir()) {
	return sharedLogic().effectiveConfigHome(env, home);
}

/**
 * The state directory of the user.
 *
 * The state lives under the home of the user and never inside a repository:
 * the durable opt-out belongs to the machine, not to a checkout.
 */
export function stateDirectory(home = homedir()) {
	return join(home, ".pi-harness-runtime", "codex-autosetup");
}

/** The log directory of the harness, next to the other local logs. */
export function logDirectory(home = homedir()) {
	return join(home, ".pi-harness-runtime", "logs");
}

/** The key that binds the durable state to one config home. */
export function configHomeKey(configHome) {
	return createHash("sha256").update(configHome).digest("hex").slice(0, 16);
}

function readJson(path) {
	try {
		return JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return undefined;
	}
}

function writeJsonAtomic(path, value) {
	mkdirSync(dirname(path), { recursive: true });
	const temporary = `${path}.${process.pid}.${randomBytes(4).toString("hex")}`;
	writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
	renameSync(temporary, path);
}

/**
 * The durable state of one config home.
 *
 * The state records that an entry was seen in this config home. When the
 * entry is gone later, the user removed it, and the state becomes the
 * durable opt-out: a later automatic run does not add the entry again.
 */
export function readState(configHome, home = homedir()) {
	const state = readJson(join(stateDirectory(home), `${configHomeKey(configHome)}.json`));
	if (!state || typeof state !== "object") return { registered: false, optedOut: false };
	return {
		registered: typeof state.registeredAt === "string",
		optedOut: state.optedOut === true,
		registeredAt: typeof state.registeredAt === "string" ? state.registeredAt : undefined,
		optedOutAt: typeof state.optedOutAt === "string" ? state.optedOutAt : undefined,
	};
}

/**
 * Write the durable state of one config home.
 *
 * The state holds the identity of the config home, so a state file never
 * belongs to another config home by accident.
 */
export function writeState(configHome, state, home = homedir()) {
	writeJsonAtomic(join(stateDirectory(home), `${configHomeKey(configHome)}.json`), {
		configHomeKey: configHomeKey(configHome),
		registeredAt: state.registeredAt ?? new Date().toISOString(),
		optedOut: state.optedOut === true,
		optedOutAt: state.optedOutAt,
	});
}

function pidAlive(pid) {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return error?.code === "EPERM";
	}
}

/**
 * Take the lock of one config home.
 *
 * The lock is created exclusively, so only one attempt holds it. A lock that
 * belongs to an attempt that no longer runs is stale, and the next attempt
 * takes it over instead of waiting forever.
 */
export function acquireLock(configHome, home = homedir()) {
	const lockPath = join(stateDirectory(home), `${configHomeKey(configHome)}.lock`);
	const payload = JSON.stringify({
		pid: process.pid,
		at: Date.now(),
		token: randomBytes(8).toString("hex"),
	});
	mkdirSync(dirname(lockPath), { recursive: true });

	const create = () => {
		const handle = openSync(lockPath, "wx", 0o600);
		try {
			writeFileSync(handle, payload);
		} finally {
			closeSync(handle);
		}
	};

	try {
		create();
		return { acquired: true, lockPath, token: JSON.parse(payload).token };
	} catch (error) {
		if (error?.code !== "EEXIST") throw error;
	}

	const observed = readJson(lockPath);
	const stale =
		!observed ||
		typeof observed.at !== "number" ||
		Date.now() - observed.at > LOCK_STALE_MS ||
		!pidAlive(observed.pid);
	if (stale) {
		try {
			rmSync(lockPath, { force: true });
		} catch {
			// The lock is gone already: another attempt took it over.
		}
		try {
			create();
			return { acquired: true, lockPath, token: JSON.parse(payload).token };
		} catch (error) {
			if (error?.code !== "EEXIST") throw error;
		}
	}
	return { acquired: false, lockPath };
}

/** Release the lock, but only the lock that this attempt took. */
export function releaseLock(lock) {
	if (!lock?.acquired) return;
	const observed = readJson(lock.lockPath);
	if (observed && observed.token !== lock.token) return;
	try {
		rmSync(lock.lockPath, { force: true });
	} catch {
		// The lock is gone already.
	}
}

/** Append one record to the local log. */
function appendLog(record, home) {
	try {
		mkdirSync(logDirectory(home), { recursive: true });
		appendFileSync(join(logDirectory(home), "codex-autosetup.jsonl"), `${JSON.stringify(record)}\n`);
	} catch {
		// A log that cannot be written never changes the outcome.
	}
}

/**
 * The outcome of a run, without anything that the Codex CLI printed.
 *
 * The diagnostics carry the outcome and a stable reason. They never carry
 * the raw output of the CLI and never carry the Codex configuration.
 */
function report(outcome, reason, extra = {}, home = homedir()) {
	// The record names the config home by its key, never by its path: a
	// local log never carries a path of the user.
	const record = { at: new Date().toISOString(), source: "codex-autosetup", outcome, reason, ...extra };
	appendLog(record, home);
	try {
		mkdirSync(stateDirectory(home), { recursive: true });
		writeJsonAtomic(join(stateDirectory(home), "last-outcome.json"), record);
	} catch {
		// A result that cannot be written never changes the outcome.
	}
	return { outcome, reason, ...extra };
}

/**
 * The registration of the entry as the Codex configuration shows it.
 *
 * The three states are: the entry is missing, the entry is ours, or the
 * entry belongs to somebody else and is left alone.
 */
function classify(entry, isInstalledBridge) {
	if (!entry) return "missing";
	if (entry.enabled !== true) return "conflict";
	if (!isInstalledBridge(entry.transport)) return "conflict";
	return "ours";
}

/**
 * The registration of the entry under the lock.
 *
 * The write adds the entry only when it is still absent, so an entry that
 * another change put there is never replaced. The CLI reads the
 * configuration that Codex itself uses, so it decides whether the entry is
 * ours.
 */
function registerUnderLock(codex, env, configHome, key, home) {
	const written = codex.addRegistration(env, home);
	if (!written.added) {
		if (written.reason === codex.WRITE_REASONS.entryPresent) {
			// The entry appeared between the check and the write.
			const current = codex.readRegistration(env);
			const entry = current.status ? undefined : current.entry;
			if (classify(entry, codex.isInstalledBridge) === "ours") {
				return report(OUTCOMES.alreadyPresent, "entry-present", { configHomeKey: key }, home);
			}
			return report(OUTCOMES.conflict, "entry-not-ours", { configHomeKey: key }, home);
		}
		// The configuration changed between the read and the write, or
		// the write failed. Nothing was written over.
		return report(OUTCOMES.failed, written.reason, { configHomeKey: key }, home);
	}
	// The CLI is the authority: the entry has to be visible to Codex.
	const confirmed = codex.readRegistration(env);
	if (confirmed.status || !confirmed.entry || !codex.isInstalledBridge(confirmed.entry.transport)) {
		return report(OUTCOMES.failed, "codex-did-not-confirm", { configHomeKey: key }, home);
	}
	writeState(configHome, {
		registeredAt: new Date().toISOString(),
		optedOut: false,
	}, home);
	return report(OUTCOMES.setupComplete, "entry-registered", { configHomeKey: key }, home);
}

/**
 * Run the automatic setup.
 *
 * The rule needs the tools of the bridge, so it is only written when the
 * entry of the bridge is ours. The function never throws.
 */
export async function autoSetup(options = {}) {
	const env = options.env ?? process.env;
	const home = options.home ?? homedir();
	const result = await registerBridge(env, home);
	if (![OUTCOMES.setupComplete, OUTCOMES.alreadyPresent].includes(result.outcome)) return result;
	return { ...result, reviewRule: writeReviewRule(env, home) };
}

/** Write the rule for reviews under the lock of the config home. */
function writeReviewRule(env, home) {
	let result = { status: "failed" };
	let key;
	try {
		const codex = sharedLogic();
		const configHome = codex.effectiveConfigHome(env, home);
		key = configHomeKey(configHome);
		const lock = acquireLock(configHome, home);
		if (!lock.acquired) {
			result = { status: "locked" };
		} else {
			try {
				result = reviewRule.applyReviewRule({
					configHome,
					home,
					// The entry is read again right before a write: the rule
					// must not name a server that somebody else put there.
					write: (path, expected, next) =>
						reviewRule.replaceRuleFile(path, expected, next, () =>
							classify(codex.readRegistration(env).entry, codex.isInstalledBridge) === "ours"),
				});
			} finally {
				releaseLock(lock);
			}
		}
	} catch {
		// The rule is optional: its failure never changes the outcome.
	}
	if (result.status !== "present") {
		appendLog({
			at: new Date().toISOString(),
			source: "codex-autosetup",
			reviewRule: result.status,
			configHomeKey: key,
		}, home);
	}
	return result;
}

/** Register the bridge. Every failure becomes the outcome `failed`. */
async function registerBridge(env, home) {
	try {
		if (String(env[OPT_OUT_VARIABLE] ?? "").trim() === "0") {
			return report(OUTCOMES.skippedOptOut, "environment-opt-out", {}, home);
		}

		const codex = sharedLogic();
		if (!existsSync(codex.bridgePath)) {
			return report(OUTCOMES.failed, "bridge-files-missing", {}, home);
		}

		const configHome = codex.effectiveConfigHome(env, home);
		const key = configHomeKey(configHome);
		const state = readState(configHome, home);

		const inspected = codex.readRegistration(env);
		if (inspected.status === "codex-missing") {
			return report(OUTCOMES.skippedNoCodex, "codex-not-on-path", { configHomeKey: key }, home);
		}
		if (inspected.status) {
			return report(OUTCOMES.failed, "codex-config-unreadable", { configHomeKey: key }, home);
		}

		const first = classify(inspected.entry, codex.isInstalledBridge);
		if (first === "ours") {
			// The entry is there. Its presence is recorded, so a later run
			// that does not find it knows that the user removed it.
			if (!state.registered || state.optedOut) {
				writeState(configHome, {
					registeredAt: state.registeredAt ?? new Date().toISOString(),
					optedOut: false,
				}, home);
			}
			return report(OUTCOMES.alreadyPresent, "entry-present", { configHomeKey: key }, home);
		}
		if (first === "conflict") {
			return report(OUTCOMES.conflict, "entry-not-ours", { configHomeKey: key }, home);
		}

		if (state.optedOut) {
			return report(OUTCOMES.skippedOptOut, "durable-opt-out", { configHomeKey: key }, home);
		}
		if (state.registered) {
			// The entry that was there before is gone: the user removed it.
			// The removal is the durable opt-out.
			writeState(configHome, {
				registeredAt: state.registeredAt ?? new Date().toISOString(),
				optedOut: true,
				optedOutAt: new Date().toISOString(),
			}, home);
			return report(OUTCOMES.skippedOptOut, "entry-removed-by-user", { configHomeKey: key }, home);
		}

		const lock = acquireLock(configHome, home);
		if (!lock.acquired) {
			return report(OUTCOMES.locked, "another-attempt-is-running", { configHomeKey: key }, home);
		}
		try {
			// The configuration is read again under the lock: another attempt
			// may have added the entry in the meantime.
			const current = codex.readRegistration(env);
			if (current.status === "codex-missing") {
				return report(OUTCOMES.skippedNoCodex, "codex-not-on-path", { configHomeKey: key }, home);
			}
			if (current.status) {
				return report(OUTCOMES.failed, "codex-config-unreadable", { configHomeKey: key }, home);
			}
			const second = classify(current.entry, codex.isInstalledBridge);
			if (second === "ours") {
				return report(OUTCOMES.alreadyPresent, "entry-present", { configHomeKey: key }, home);
			}
			if (second === "conflict") {
				return report(OUTCOMES.conflict, "entry-not-ours", { configHomeKey: key }, home);
			}
			return registerUnderLock(codex, env, configHome, key, home);
		} finally {
			releaseLock(lock);
		}
	} catch {
		// The reason is a stable word: the message of the error can carry
		// a path or a detail of the machine, and it never reaches a log.
		return report(OUTCOMES.failed, "unexpected-error", {}, home);
	}
}

/**
 * Run the script from the command line.
 *
 * The exit code is 0 in every case. One line says that a new Codex session
 * will load the bridge, and one line says that the rule for reviews was
 * written. Nothing is printed when nothing changed.
 */
export async function main(argv = []) {
	const json = argv.includes("--json");
	let result;
	try {
		result = await autoSetup();
	} catch {
		result = { outcome: OUTCOMES.failed, reason: "unexpected-error" };
	}
	const ruleMessage = result.reviewRule?.status === "written"
		? reviewRule.ruleWrittenMessage(result.reviewRule.path)
		: undefined;
	if (json) {
		console.log(JSON.stringify({ outcome: result.outcome, reason: result.reason, message: ruleMessage }));
	} else {
		if (result.outcome === OUTCOMES.setupComplete) console.log(ADDED_MESSAGE);
		if (ruleMessage) console.log(ruleMessage);
	}
	return 0;
}

function isEntrypoint() {
	try {
		return realpathSync(process.argv[1]) === realpathSync(ownPath);
	} catch {
		return false;
	}
}

if (isEntrypoint()) {
	// The script never fails its caller: the exit code stays 0 even when
	// the automatic setup could not register the entry.
	main(process.argv.slice(2)).then(
		(code) => {
			process.exitCode = code;
		},
		() => {
			process.exitCode = 0;
		},
	);
}
