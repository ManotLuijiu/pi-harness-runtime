#!/usr/bin/env bun
/**
 * The routing of the browser work.
 *
 * The script prints one JSON object with the route of the interactive browser
 * work: Playwright, the authorized local Shoulder session, or none. It only
 * reads: it never starts a share, never opens a tab and never changes a
 * page.
 *
 *   bun harness/browser/route.ts
 *   bun harness/browser/route.ts --session my-session
 *   bun harness/browser/route.ts --failure "browserType.launch: Executable doesn't exist"
 *   bun harness/browser/route.ts --failure-file /tmp/playwright-failure.txt
 *
 * The failure that the agent observed is an input of the route. The browser
 * of Playwright can be on the machine and still not start, and only the
 * agent knows that it did not start: the route asks the classifier, and the
 * work leaves Playwright only when the failure names the browser itself.
 */

import { stderr, stdout } from "node:process";
import { pathToFileURL } from "node:url";
import { mayUseShoulder } from "./authorization.ts";
import { decideBrowserRoute, malformedOption, observedFailure, sessionOf } from "./fallback.ts";
import { readFailure } from "./failure.ts";
import { probePlaywright } from "./playwright.ts";
import { probeShoulder } from "./shoulder.ts";

async function main(): Promise<void> {
	const argv = process.argv.slice(2);
	// An option that carries no value is a mistake of the caller, not an
	// omission. The route refuses it before it asks Playwright anything
	// and before it looks for a share: a route that read a broken option
	// as an absent one would answer with a decision about something the
	// caller never asked.
	const malformed = malformedOption(argv);
	if (malformed) {
		stderr.write(
			`${JSON.stringify({ error: `the option ${malformed} has no value, so the route cannot read its input.` }, null, 2)}\n`,
		);
		process.exitCode = 2;
		return;
	}
	const session = sessionOf(argv);
	const input = readFailure(observedFailure(argv));
	if (!input.ok) {
		// The input of the route is broken, so the route answers with the
		// error of the input and with a code that is not the code of a
		// decision. It never claims that the work stays on Playwright
		// because of a finding that it never read.
		stderr.write(`${JSON.stringify({ error: input.reason }, null, 2)}\n`);
		process.exitCode = 2;
		return;
	}
	const failure = input.failure;
	// The state of Playwright is asked for only when no failure was
	// observed: a failure decides the route by itself, and the command
	// answers even when the workspace cannot load Playwright.
	const playwright = failure ? null : probePlaywright();
	// The Shoulder session is only looked for when Playwright cannot do the
	// work: a share is never opened for a browser that works. A failure that
	// the agent observed can be the reason that Playwright cannot do the
	// work, even when the executable of the browser is on the machine.
	const unusable = mayUseShoulder({ failure, playwright });
	const shoulder = unusable
		? await probeShoulder({ session })
		: { available: false, reason: "Playwright is available, so no share is needed." };
	const decision = decideBrowserRoute({ playwright, shoulder, failure });
	stdout.write(`${JSON.stringify(decision, null, 2)}\n`);
}

// The script only runs when it is the entry of the process. A file that is
// imported does no work and asks for nothing.
const entry = process.argv[1];
if (entry && pathToFileURL(entry).href === import.meta.url) {
	void main();
}
