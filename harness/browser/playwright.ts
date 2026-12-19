/**
 * The availability of Playwright.
 *
 * The fallback only opens when Playwright is not usable at all, so the check
 * asks a narrow question: can Playwright start a browser here? The check
 * never runs a test and never starts a browser, so it cannot turn a
 * failure of the application into an availability failure.
 *
 * The presence of the CLI is not the answer: the CLI of Playwright is
 * installed with the package, while its browser is installed separately and
 * is often missing. The package itself says where its browser is, and the
 * file at that path is the fact that decides.
 */

import { existsSync, statSync } from "node:fs";
import { delimiter, join } from "node:path";
import { createRequire } from "node:module";
import type { PlaywrightAvailability } from "./fallback.ts";

/**
 * The names of the commands of Playwright.
 *
 * The command of `playwright-core` is named `playwright-core`, so a
 * workspace that only has the core still has a command of Playwright.
 */
const PLAYWRIGHT_COMMANDS = ["playwright", "playwright-core"] as const;

/**
 * The candidate of the CLI of Playwright, when it can be run.
 *
 * A path that exists is not a command: a directory and a file without the
 * permission to run are not the CLI of Playwright, and a command that
 * cannot be run cannot start a browser.
 */
function runnableCommand(candidate: string): boolean {
	try {
		const stats = statSync(candidate);
		if (!stats.isFile()) return false;
		// The permission of the run is the permission of somebody. The
		// owner, the group and the others each have their own bit.
		return (stats.mode & 0o111) !== 0;
	} catch {
		return false;
	}
}

/**
 * The Playwright binary of the workspace, when there is one.
 *
 * The binary on the PATH comes first. The local binary of the workspace is
 * the second answer, because a workspace that depends on Playwright usually
 * has it in node_modules/.bin without it on the PATH of the agent.
 */
export function playwrightBinary(
	cwd: string,
	env: NodeJS.ProcessEnv = process.env,
): string | null {
	const search = env.PATH ?? "";
	for (const directory of search.split(delimiter)) {
		if (!directory) continue;
		for (const name of PLAYWRIGHT_COMMANDS) {
			const candidate = join(directory, name);
			if (runnableCommand(candidate)) return candidate;
		}
	}
	for (const name of PLAYWRIGHT_COMMANDS) {
		const local = join(cwd, "node_modules", ".bin", name);
		if (runnableCommand(local)) return local;
	}
	return null;
}

/**
 * Where the browser of Playwright is, when the package can be asked.
 *
 * The package is resolved from the workspace, because that is where the
 * work happens. A workspace that does not have Playwright at all answers
 * with nothing, and the caller says so.
 */
export type PlaywrightPackage =
	| { status: "missing" }
	| { status: "loaded"; package: { chromium?: { executablePath?: () => string } } }
	| { status: "broken"; reason: string };

/**
 * The package of Playwright of the workspace.
 *
 * The resolution of the package and the loading of it are two different
 * facts, and the harness needs to tell them apart.
 *
 * A package that cannot be resolved is missing: the workspace does not
 * have Playwright. A package that throws while it is loaded is broken:
 * it is installed, but it cannot be asked for anything. A broken package
 * is not a proof that the browser is missing - the install may be broken
 * while the browser is there - so the caller keeps Playwright as the
 * default of the work instead of sending the work to the fallback.
 */
export function loadPlaywrightPackage(cwd: string): PlaywrightPackage {
	let require: ReturnType<typeof createRequire>;
	try {
		require = createRequire(join(cwd, "package.json"));
	} catch {
		// The workspace has no package of its own: there is nothing to ask.
		return { status: "missing" };
	}
	// The full package comes first: a workspace that has it has the whole
	// of Playwright. The core is the second answer, because a workspace
	// that drives Playwright through the core alone has no other package.
	const full = loadPackage(require, "playwright", () => require("playwright"));
	if (full.status !== "missing") return full;
	return loadPackage(require, "playwright-core", () => require("playwright-core"));
}

/**
 * One package of Playwright, resolved and loaded apart.
 *
 * The resolution says whether the package is installed, and the loading
 * says whether it can be asked for anything. A package that is installed
 * and throws while it is loaded is broken, and that is not a proof that
 * the browser is missing.
 */
function loadPackage(
	require: ReturnType<typeof createRequire>,
	name: string,
	load: () => unknown,
): PlaywrightPackage {
	try {
		require.resolve(name);
	} catch (reason) {
		if (!isMissingModule(reason)) {
			// The package is there, but the resolver cannot read the
			// workspace. That is not a proof that the browser is missing
			// either.
			return {
				status: "broken",
				reason: `the package ${name} of Playwright could not be resolved: ${messageOf(reason)}`,
			};
		}
		// The workspace does not have this package of Playwright.
		return { status: "missing" };
	}
	try {
		return {
			status: "loaded",
			package: load() as { chromium?: { executablePath?: () => string } },
		};
	} catch (reason) {
		return {
			status: "broken",
			reason: `the package ${name} of Playwright is installed but could not be loaded: ${messageOf(reason)}`,
		};
	}
}

/**
 * The package of Playwright of the workspace, when it can be loaded.
 */
export function playwrightPackage(cwd: string): { chromium?: { executablePath?: () => string } } | null {
	const loaded = loadPlaywrightPackage(cwd);
	return loaded.status === "loaded" ? loaded.package : null;
}

/**
 * Whether an error says that a module is not installed.
 */
function isMissingModule(reason: unknown): boolean {
	const code = (reason as { code?: string } | null)?.code;
	return code === "MODULE_NOT_FOUND" || code === "ERR_MODULE_NOT_FOUND";
}

/**
 * The message of an error.
 */
function messageOf(reason: unknown): string {
	if (reason instanceof Error) return reason.message;
	return String(reason);
}

export function playwrightBrowserPath(cwd: string): string | null {
	const playwright = playwrightPackage(cwd);
	if (!playwright) {
		// The package of Playwright is not resolvable from the workspace:
		// there is nothing to ask.
		return null;
	}
	const chromium = playwright.chromium;
	const executablePath = chromium?.executablePath;
	if (typeof executablePath !== "function") return null;
	try {
		const path = executablePath.call(chromium);
		return typeof path === "string" && path.length > 0 ? path : null;
	} catch {
		// The client of Playwright cannot answer the path of the browser:
		// the browser is not supported on this platform, or the registry
		// does not know it. The path is unknown, so the probe stays
		// inconclusive. A probe that throws leaves the route without a
		// decision, and an agent without a decision has no route.
		return null;
	}
}

/**
 * The path of an executable of the registry of Playwright.
 *
 * The registry of Playwright stores the path of the program of a browser as
 * a method: `executablePath()` is a function that computes the path, and
 * it is called with the browser as its receiver. A registry that stores the
 * path as a plain string is read as it is. Both shapes are accepted, so
 * the check works with the package that is installed and with a package
 * that stores the path directly.
 */
function executablePathOf(browser: unknown): string | null {
	if (!browser || typeof browser !== "object") return null;
	const executablePath = (browser as { executablePath?: unknown }).executablePath;
	if (typeof executablePath === "function") {
		try {
			const path = (executablePath as () => unknown).call(browser);
			return typeof path === "string" && path.length > 0 ? path : null;
		} catch {
			// This browser of the registry cannot answer for itself: its
			// path is unknown, and the other browsers still count.
			return null;
		}
	}
	if (typeof executablePath === "string") {
		return executablePath.length > 0 ? executablePath : null;
	}
	return null;
}

/**
 * The registry of the browsers of Playwright, when the package can be
 * asked.
 *
 * The registry lives in `playwright-core`, and `playwright-core` is not
 * always resolvable from the workspace: a package manager that keeps the
 * dependencies of a package in the directory of that package leaves the
 * core of Playwright beside the package and not beside the workspace. The
 * core is therefore asked through the package of Playwright, which is
 * always resolvable from the workspace, and through the workspace itself
 * as the second answer.
 */
function playwrightRegistry(
	cwd: string,
): { executables?: () => { name: string; browserName?: string }[] } | null {
	const require = createRequire(join(cwd, "package.json"));
	const requires = [require];
	try {
		// The require of the package of Playwright sees the core of
		// Playwright beside it.
		requires.push(createRequire(require.resolve("playwright")));
	} catch {
		// The package of Playwright is not resolvable from the workspace:
		// the workspace itself is the only way to reach the core.
	}
	for (const ask of requires) {
		try {
			const bundle = ask("playwright-core/lib/coreBundle") as {
				registry?: {
					registry?: {
						executables?: () => { name: string; browserName?: string }[];
					};
				};
			};
			const registry = bundle.registry?.registry;
			if (registry?.executables) return registry;
		} catch {
			// This way does not reach the core of Playwright: the next one
			// may.
		}
	}
	return null;
}

/**
 * The browsers of Playwright that are on the machine, with their paths.
 *
 * The registry of the package names every browser it knows with the path
 * of its program, and the package exports the subpath that holds the
 * registry, so the paths are asked and no browser is started.
 *
 * A tool of the package is not a browser: the registry knows the encoder
 * of the videos and the helper of Windows as well, and they have no
 * browser name. They never do the work of a browser, so they are left out.
 *
 * The browser of the task is unknown to the harness, so every browser
 * counts. A machine that has only Firefox can do the work of a Firefox
 * task, and a machine that has only the headless shell can do the work of
 * a Chromium task. A task that needs a browser that is not there fails at
 * the launch, and that failure is the one that opens the fallback.
 */
export function playwrightBrowserPaths(cwd: string): { name: string; path: string }[] {
	try {
		const registry = playwrightRegistry(cwd);
		const executables = registry?.executables?.();
		if (!Array.isArray(executables)) return [];
		const browsers: { name: string; path: string }[] = [];
		for (const entry of executables) {
			if (!entry.browserName) continue;
			const path = executablePathOf(entry);
			if (path) browsers.push({ name: entry.name, path });
		}
		return browsers;
	} catch {
		// The registry of the package cannot be asked: the browsers are
		// unknown.
		return [];
	}
}

/**
 * Where the headless shell of Playwright is, when the package can be asked.
 *
 * The full Chromium is not the only browser that Playwright can start. A
 * newer Playwright installs a headless shell beside it and launches the
 * default headless Chromium with the shell, so a machine that has only the
 * shell can do the work even though the full Chromium is not there.
 */
export function playwrightHeadlessShellPath(cwd: string): string | null {
	const shell = playwrightBrowserPaths(cwd).find(
		(browser) => browser.name === "chromium-headless-shell",
	);
	return shell?.path ?? null;
}

/**
 * Whether Playwright is available for interactive browser work.
 */
export function probePlaywright(
	options: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): PlaywrightAvailability {
	const cwd = options.cwd ?? process.cwd();
	const binary = playwrightBinary(cwd, options.env ?? process.env);
	// The name of a command is not the answer. A workspace that drives
	// Playwright through `playwright-core` has a command of Playwright
	// under that name, and a workspace that uses the library alone has no
	// command at all. The package of the workspace is the proof that
	// Playwright is there.
	const loaded = loadPlaywrightPackage(cwd);
	const installed = loaded.status !== "missing";
	if (!installed && !binary) {
		return {
			available: false,
			reason:
				"Playwright is not installed: the workspace has neither a package of Playwright nor a command of Playwright.",
		};
	}
	if (loaded.status === "broken") {
		// The package of Playwright is installed but cannot be loaded.
		// That is not a proof that the browser is missing - the install
		// may be broken while the browser is there - so the probe is
		// inconclusive, and Playwright stays the default of the work.
		return {
			available: true,
			reason: `${loaded.reason}. The task may bring its own browser, so Playwright stays the default.`,
		};
	}
	const chromium = playwrightBrowserPath(cwd);
	const browsers = playwrightBrowserPaths(cwd);
	if (chromium === null && browsers.length === 0) {
		// The package cannot be asked, so the browser cannot be proved.
		// The command is then the only fact, and the browser is assumed to
		// be there with it. Playwright is the default of the work, so an
		// inconclusive probe never sends the work to the fallback.
		return {
			available: true,
			reason: binary
				? `Playwright is available at ${binary}.`
				: "The package of Playwright is installed, but the browser of it cannot be asked, so the probe is inconclusive and Playwright stays the default of the work.",
		};
	}
	// The path of the Chromium of the public API counts as a browser of
	// Playwright on its own. The registry is private, and a machine whose
	// registry cannot be reached still has its Chromium: without this the
	// probe would report a browser that is there as missing, and the work
	// of a working Playwright would go to the fallback.
	const candidates = browsers.map((browser) => browser.path);
	if (chromium) candidates.push(chromium);
	// The browser of the task is unknown to the harness, so every browser
	// that Playwright knows counts. A machine that has only the headless
	// shell can do the work of a Chromium task, and a machine that has
	// only Firefox can do the work of a Firefox task. A task that needs a
	// browser that is not there fails at the launch, and that failure is
	// the one that opens the fallback.
	const present = candidates.filter((path) => existsSync(path));
	if (present.length === 0) {
		// The browsers that Playwright manages are not on the machine. That
		// is not a proof that Playwright cannot do the work: a task can
		// bring its own browser and name it with the executablePath option
		// of Playwright, and the harness does not know the launch
		// configuration of the task. The managed browsers are missing, so
		// the probe is inconclusive, and Playwright stays the default of
		// the work. The launch of a browser that is not there fails with a
		// failure of Playwright, and that failure is the one that opens
		// the fallback.
		const missing = chromium ?? browsers[0]?.path ?? "the browser of Playwright";
		const where = binary ?? "the package of Playwright";
		return {
			available: true,
			reason: `Playwright is installed at ${where}, but its managed browser is missing at ${missing}. The task may bring its own browser, so Playwright stays the default. Install the browsers of Playwright with \`playwright install\` when the task does not.`,
		};
	}
	const where = binary ?? "the package of Playwright";
	return {
		available: true,
		reason: `Playwright is available at ${where} with its browser at ${present[0]}.`,
	};
}
