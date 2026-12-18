#!/usr/bin/env bun
/**
 * The request to a live Shoulder session.
 *
 * The script reads one endpoint of the session and prints the answer. The
 * token of the session stays inside the harness: it is never printed, never
 * written to a file and never becomes the argument of a process.
 *
 *   bun harness/browser/shoulder-request.ts state
 *   bun harness/browser/shoulder-request.ts page
 *   bun harness/browser/shoulder-request.ts guide
 *   bun harness/browser/shoulder-request.ts screenshot --out /tmp/shot.png
 *   bun harness/browser/shoulder-request.ts open POST https://example.com
 *   bun harness/browser/shoulder-request.ts --session my-session state
 *   bun harness/browser/shoulder-request.ts --session my-session --failure-file /tmp/playwright-failure.txt state
 *
 * The script only reads and writes through the share of the session, and it
 * never starts a share of its own: the operator starts it.
 *
 * Playwright is the default of the browser work. A request that reads the
 * browser of Shoulder needs the proof that Playwright cannot do the work:
 * the failure that the agent observed, read exactly as the route reads it.
 * Without that proof the request is refused, and the flags of the failure
 * are removed before the endpoint is read.
 */

import { writeFileSync } from "node:fs";
import { stderr, stdout } from "node:process";
import { pathToFileURL } from "node:url";
import { authorizeShoulderRequest } from "./authorization.ts";
import { observedFailure, sessionOf, withoutSession } from "./fallback.ts";
import { readFailure, withoutFailure } from "./failure.ts";
import { probePlaywright } from "./playwright.ts";
import { requestShoulder } from "./shoulder.ts";

/** The endpoint that the guide of the session is served at. */
const GUIDE_ENDPOINT = "guide";

/**
 * The path of the file that a binary answer is written to.
 *
 * The answer of a screenshot is an image, and an image is not a text: it
 * is written to a file, and the file is named in the output.
 */
function outputPath(argv: string[]): string | undefined {
	const index = argv.indexOf("--out");
	if (index < 0) return undefined;
	const value = argv[index + 1];
	return value && !value.startsWith("--") ? value : undefined;
}

/** The arguments of the script, without the flag of the output. */
function withoutOutput(argv: string[]): string[] {
	const index = argv.indexOf("--out");
	if (index < 0) return argv;
	return argv.filter((_argument, position) => position !== index && position !== index + 1);
}

async function main(): Promise<void> {
	const argv = process.argv.slice(2);
	const session = sessionOf(argv);
	const out = outputPath(argv);
	const [rawEndpoint, method, body] = withoutOutput(withoutSession(withoutFailure(argv)));
	// The guide of the session is served at the base of the share. The
	// endpoint of the guide is named, so that the agent does not have to
	// pass an empty argument that the shell would swallow.
	const endpoint = rawEndpoint === GUIDE_ENDPOINT ? "" : rawEndpoint;
	if (!rawEndpoint) {
		stdout.write(
			"usage: bun harness/browser/shoulder-request.ts --session <name> <endpoint> [GET|POST] [body]\n",
		);
		process.exitCode = 2;
		return;
	}
	// A request names the session it answers for. Without a name the
	// request would land on whatever share the CLI answers with, and that
	// share can belong to another session than the one of the decision.
	if (!session) {
		stdout.write(
			"the request names no session, so it cannot be bound to the session of the decision. Pass --session <name>.\n",
		);
		process.exitCode = 2;
		return;
	}
	// The failure of Playwright is read exactly as the route reads it: a
	// file that cannot be read is an error of the input, not a finding.
	const input = readFailure(observedFailure(argv));
	if (!input.ok) {
		stderr.write(`${JSON.stringify({ error: input.reason }, null, 2)}\n`);
		process.exitCode = 2;
		return;
	}
	// Playwright is the default, and the work leaves it only when it cannot
	// stay: an observed failure that the classifier calls an availability
	// failure, or a Playwright that is not there at all. The capability is
	// bound to the session of the request, so it cannot open the share of
	// another session. The state of Playwright is asked for only when no
	// failure was observed: a failure decides by itself, and the request
	// answers even when the workspace cannot load Playwright.
	const authorization = authorizeShoulderRequest({
		session,
		failure: input.failure,
		playwright: input.failure ? null : probePlaywright(),
	});
	if (!authorization) {
		stdout.write(
			"the request is refused: the work can stay on Playwright. Pass --failure or --failure-file with the failure of Playwright when the browser cannot start.\n",
		);
		process.exitCode = 1;
		return;
	}
	const answer = await requestShoulder(endpoint, {
		session,
		authorization,
		method: method === "POST" ? "POST" : "GET",
		body: body ?? undefined,
	});
	if (!answer.ok) {
		stdout.write(`${answer.reason}\n`);
		process.exitCode = 1;
		return;
	}
	if (answer.kind === "binary") {
		if (!out) {
			stdout.write(
				`the answer of the session is a binary one (${answer.contentType || "unknown type"}). Name a file for it with --out <path>.\n`,
			);
			process.exitCode = 2;
			return;
		}
		// An answer that was cut off is not the answer. A file that holds
		// the first part of a screenshot is a picture of nothing, and a
		// file that is reported as saved is a file that somebody trusts.
		// The answer is refused before the file is written.
		if (answer.truncated) {
			stdout.write(
				"the answer of the session was cut off, so it is not written. Ask for a smaller answer, or write the answer as a text.\n",
			);
			process.exitCode = 1;
			return;
		}
		writeFileSync(out, answer.bytes);
		stdout.write(`${out}\n`);
		return;
	}
	stdout.write(answer.text.endsWith("\n") ? answer.text : `${answer.text}\n`);
	if (answer.truncated) {
		stdout.write("[the answer of the session was cut off]\n");
	}
}

// The script only runs when it is the entry of the process. A file that is
// imported does no work and asks for nothing.
const entry = process.argv[1];
if (entry && pathToFileURL(entry).href === import.meta.url) {
	void main();
}
