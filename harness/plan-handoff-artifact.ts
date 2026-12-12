/**
 * The validation of the artifact of a plan.
 *
 * The publication validates the artifact once, and the delivery validates
 * it again. The second check matters because the document may have changed
 * between the two moments: a plan that names a revision of the file must
 * never be handed to a session as the work of that revision when the file
 * carries another one.
 *
 * The checks are:
 *
 * - the workspace of the sender and the workspace of the recipient are the
 *   same canonical worktree,
 * - the reference of the artifact stays inside that worktree: an escape is
 *   refused,
 * - the content of the artifact still hashes to the hash of the message: a
 *   changed revision is refused.
 *
 * A plan that travels with its content in the payload has no file to
 * check: the payload is the artifact, and its hash is checked by the
 * message itself.
 */

import { readFileSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import {
	canonicalizePath,
	hashPlanPayload,
	isInsideWorkspace,
	type PlanHandoffMessage,
} from "../packages/plan-handoff/dist/index.js";

/**
 * Which copy of the plan the delivery uses.
 *
 * The verified copy travels with the message, so a file that was removed
 * after the publication does not cost the work.
 */
export type PlanArtifactSource = "payload" | "reference";

/**
 * Whether the hash of the message is a hash of the content of the artifact.
 *
 * A message that travels with its content hashes the content. A message
 * that names only a path carries the hash of that path, because the
 * publisher had no content to hash: such a hash says nothing about the
 * document, so it cannot refuse a readable file. The behavior of the
 * watcher is kept: the plan names a file that the session opens, and the
 * plan is delivered.
 *
 * A publisher that names a path and gives the hash of the content itself
 * is honoured: the hash is a hash of the content, so a changed file is
 * refused.
 */
function isHashOfTheContent(
	message: PlanHandoffMessage,
	reference: string,
): boolean {
	if (message.plan.payload !== undefined) return true;
	return message.plan.hash !== hashPlanPayload(reference);
}

/**
 * What the validation decided.
 */
export interface PlanArtifactValidation {
	/** True when the artifact may be delivered. */
	ok: boolean;
	/** Why the validation decided that, in words. */
	reason: string;
	/** The path of the artifact that was checked. */
	path?: string;
	/**
	 * Which copy of the plan the delivery uses.
	 *
	 * The copy is the payload when the message carries the verified content
	 * and the artifact cannot be read, and the reference otherwise.
	 */
	source?: PlanArtifactSource;
}

/**
 * The options of the validation.
 */
export interface PlanArtifactValidationOptions {
	/** The message of the handoff. */
	message: PlanHandoffMessage;
	/**
	 * The canonical workspace of the recipient.
	 *
	 * The workspace of the sender is the workspace of the plan: the
	 * recipient that runs in another worktree does not receive it.
	 */
	workspace: string;
	/**
	 * The clock, when the revision of the artifact is a time.
	 */
	now?: () => number;
}

/**
 * Validate the artifact of a plan before it is handed to a session.
 *
 * The validation never throws: a plan that cannot be validated is a plan
 * that is not delivered, and the reason says why.
 */
export function validatePlanArtifact(
	options: PlanArtifactValidationOptions,
): PlanArtifactValidation {
	const { message } = options;
	const root = canonicalizePath(options.workspace);
	const senderWorkspace = canonicalizePath(message.sender.workspace);

	if (senderWorkspace !== root) {
		return {
			ok: false,
			reason: `the plan belongs to the worktree ${senderWorkspace} and not to ${root}`,
		};
	}

	const reference = message.plan.reference;
	if (!reference) {
		// The plan travels with its content: the message checks its own
		// hash, so there is no file to check here.
		return {
			ok: true,
			reason: "the plan travels with its content",
			source: "payload",
		};
	}

	const target = isAbsolute(reference)
		? resolve(reference)
		: resolve(root, reference);
	if (!isInsideWorkspace(target, root)) {
		return {
			ok: false,
			reason: `the artifact ${reference} is outside the worktree ${root}`,
			path: target,
		};
	}
	if (relative(root, target).startsWith("..")) {
		return {
			ok: false,
			reason: `the artifact ${reference} is outside the worktree ${root}`,
			path: target,
		};
	}

	let content: string;
	try {
		content = readFileSync(target, "utf8");
	} catch {
		// The artifact cannot be read.
		//
		// An explicit handoff that carries its content delivers the
		// verified copy: the content is the artifact of that revision, its
		// hash is the hash of the message, and a file that was removed
		// after the publication does not cost the work.
		//
		// A handoff that names only a path keeps the behavior of the
		// watcher: the plan of the watcher may name a file that the session
		// opens later, so the plan is delivered and the session reads it.
		if (message.plan.payload !== undefined) {
			return {
				ok: true,
				reason:
					"the artifact cannot be read, so the verified copy of the plan is delivered",
				path: target,
				source: "payload",
			};
		}
		return {
			ok: true,
			reason: "the artifact cannot be read, so its revision cannot be compared",
			path: target,
			source: "reference",
		};
	}

	const hash = message.plan.hash;
	if (
		hash &&
		isHashOfTheContent(message, reference) &&
		hash !== hashPlanPayload(content)
	) {
		return {
			ok: false,
			reason: `the artifact ${reference} changed since it was published`,
			path: target,
		};
	}

	return {
		ok: true,
		reason: "the artifact is the revision that was published",
		path: target,
		source: "reference",
	};
}
