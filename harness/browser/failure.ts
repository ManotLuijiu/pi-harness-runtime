/**
 * The failure of Playwright, as the harness reads it.
 *
 * The route and the request read the failure of Playwright the same way, so
 * the reading lives here and both use it. A second, weaker reading in the
 * request would let a request act on a failure that the route never
 * accepted, and the two would answer differently about the same evidence.
 */

import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import type { ObservedFailure, PlaywrightFailure } from "./fallback.ts";

/**
 * The largest failure file that the harness reads.
 *
 * The harness reads a file that the agent wrote, so the size of the answer
 * is bounded: a file that is larger is not a failure of Playwright but a
 * file that the harness refuses.
 */
export const MAX_FAILURE_BYTES = 64 * 1024;

/**
 * The failure that the agent observed, as the harness reads it.
 *
 * A file is read here, so that a message with quotes and newlines survives
 * the shell. A file that cannot be read is a failure of the harness itself:
 * the harness says so instead of guessing that Playwright is fine.
 *
 * The file is read through one descriptor. The name is resolved once, and
 * the descriptor is the only thing that is read, so the file that is
 * checked is the file that is read: a name that points at another file
 * between the check and the read cannot change what the harness believes.
 *
 * The open does not block, so a named pipe without a writer opens at once
 * and is refused below instead of waiting for a writer that never comes.
 * The descriptor has to be an ordinary file for the same reason.
 *
 * The bound is on the bytes that are read and not on the size that the
 * filesystem reports. A file that grows while it is read is refused as
 * well, because the harness reads at most the bound and one byte more.
 */
export function readFailure(
	observed: ObservedFailure | undefined,
): { ok: true; failure?: PlaywrightFailure } | { ok: false; reason: string } {
	if (!observed) return { ok: true };
	if (observed.message !== undefined) return { ok: true, failure: { message: observed.message } };
	if (!observed.file) return { ok: true };
	let handle: number | null = null;
	try {
		handle = openSync(observed.file, constants.O_RDONLY | constants.O_NONBLOCK);
		const stats = fstatSync(handle);
		if (!stats.isFile()) {
			return {
				ok: false,
				reason: `the failure file ${observed.file} is not an ordinary file and cannot be read without blocking`,
			};
		}
		if (stats.size > MAX_FAILURE_BYTES) {
			return {
				ok: false,
				reason: `the failure file ${observed.file} is larger than ${MAX_FAILURE_BYTES} bytes and cannot be the failure of Playwright`,
			};
		}
		// The read stops at the bound, so a file that grew after the check
		// is refused instead of read without an end.
		const chunks: Buffer[] = [];
		const buffer = Buffer.alloc(MAX_FAILURE_BYTES);
		let total = 0;
		for (;;) {
			const read = readSync(handle, buffer, 0, buffer.length, null);
			if (read <= 0) break;
			total += read;
			if (total > MAX_FAILURE_BYTES) {
				return {
					ok: false,
					reason: `the failure file ${observed.file} is larger than ${MAX_FAILURE_BYTES} bytes and cannot be the failure of Playwright`,
				};
			}
			chunks.push(Buffer.from(buffer.subarray(0, read)));
		}
		return { ok: true, failure: { message: Buffer.concat(chunks).toString("utf8").trim() } };
	} catch (error) {
		// The harness never read the failure, so it never saw a finding and
		// it never saw an availability failure. It says so instead of
		// reporting a decision it cannot justify.
		return {
			ok: false,
			reason: `the failure file ${observed.file} could not be read: ${
				error instanceof Error ? error.message : String(error)
			}`,
		};
	} finally {
		if (handle !== null) {
			try {
				closeSync(handle);
			} catch {
				// The descriptor is closed by the operating system when the
				// process ends. A close that fails changes nothing about
				// what the harness read.
			}
		}
	}
}

/**
 * The arguments of a script, without the flags of the failure.
 *
 * The flags of the failure are an input of the routing, not of the request:
 * the endpoint of the request is the first argument that is left, so the
 * flags have to go before the endpoint is read.
 *
 * The value of a flag belongs to the flag. A flag without a value takes the
 * argument that follows it, so the two are removed together and the endpoint
 * is never read out of the evidence of the failure.
 */
export function withoutFailure(argv: string[]): string[] {
	const drop = new Set<number>();
	for (const flag of ["--failure-file", "--failure"]) {
		const index = argv.indexOf(flag);
		if (index < 0) continue;
		drop.add(index);
		const value = argv[index + 1];
		if (value !== undefined) drop.add(index + 1);
	}
	return argv.filter((_argument, position) => !drop.has(position));
}
