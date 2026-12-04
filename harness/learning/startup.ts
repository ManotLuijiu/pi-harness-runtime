/**
 * The startup row of the reviewed learning workflow.
 *
 * The row tells the owner what the workflow of the machine really does
 * right now. The states of the plan are the states of the row:
 *
 *   disabled      - the workflow is turned off,
 *   local drafts  - the drafts are written into the private namespace
 *                   of the machine and nowhere else,
 *   review pending- a draft waits for a named reviewer,
 *   published     - a revision was written and read back,
 *   index pending - the revision is published, but its index entry is
 *                   not confirmed.
 *
 * A configured endpoint is never a learning: the row names the state
 * that was measured, and the row never names a private path.
 */

import { listApproved, listQueue } from "./review.ts";
import { readIndex, readPublications } from "./publication.ts";
import { resolveOmnigraphPermissions } from "../omnigraph/permissions.ts";
import type { HarnessStatus } from "../../harness-startup-status.ts";

/**
 * What the graph of the machine may do.
 *
 * The row distinguishes a read-only graph from a machine that may author a
 * draft and from a machine that may promote a reviewed revision: the
 * abilities are separate credentials of the operator.
 */
export type LearningGraphAvailability =
	| "none"
	| "read-only"
	| "draft-writer"
	| "publisher";

/**
 * Whether the workflow of the machine is turned on.
 *
 * The workflow is off until the owner turns it on, so a machine that did
 * not ask for it never writes a draft and never gets a row about it.
 */
export function learningEnabled(
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	const value = env.PI_LEARNING?.trim().toLowerCase();
	return value === "local" || value === "on" || value === "1";
}

/**
 * The ability of the graph of this machine.
 *
 * The measurement reads the scoped credentials of the operator. It never
 * prints a credential and it never turns one scope into another.
 */
export function graphAvailability(
	env: NodeJS.ProcessEnv = process.env,
): LearningGraphAvailability {
	const permissions = resolveOmnigraphPermissions(env);
	if (permissions.publisher) return "publisher";
	if (permissions.draftWriter) return "draft-writer";
	if (permissions.reader) return "read-only";
	return "none";
}

/** What the workflow of the machine is doing. */
export type LearningReadiness =
	| "disabled"
	| "local-drafts"
	| "review-pending"
	| "published"
	| "index-pending";

/** The measured state of the workflow. */
export interface LearningState {
	/** The state of the workflow. */
	readiness: LearningReadiness;
	/** How many drafts the private namespace holds. */
	drafts?: number;
	/** How many drafts wait for a review. */
	pending?: number;
	/** How many revisions were published. */
	published?: number;
	/** What the graph of the machine may do. */
	graph?: LearningGraphAvailability;
}

/** The row of the workflow. */
export interface LearningRow {
	/** The short text of the row. */
	text: string;
	/** The state of the row. */
	status: HarnessStatus;
	/** The details of the row. */
	details: string[];
}

/**
 * The state of the workflow, measured from the workspace.
 *
 * The workspace is the private namespace of the machine. A workspace
 * that does not exist means that the workflow never ran here.
 */
export function measureLearning(
	workspace: string,
	options: {
		enabled?: boolean;
		graph?: LearningGraphAvailability;
	} = {},
): LearningState {
	if (options.enabled === false) return { readiness: "disabled" };
	const graph = options.graph ?? graphAvailability();
	const publications = readPublications(workspace);
	const published = publications.filter(
		(record) => record.state === "confirmed",
	).length;
	const staged = publications.filter(
		(record) => record.state === "staged",
	).length;
	const pending = listQueue(workspace).length;
	const approved = listApproved(workspace).length;
	const index = readIndex(workspace);
	const indexed = Object.keys(index.skills).length;
	if (published > 0 && indexed < published) {
		return {
			readiness: "index-pending",
			published,
			pending,
			graph,
		};
	}
	if (published > 0) {
		return { readiness: "published", published, pending, graph };
	}
	if (staged > 0 || approved > 0) {
		return {
			readiness: "local-drafts",
			drafts: approved + staged,
			pending,
			graph,
		};
	}
	if (pending > 0) {
		return { readiness: "review-pending", pending, graph };
	}
	return { readiness: "disabled", graph };
}

/**
 * The row of the measured state.
 *
 * The row names the ability of the graph of the machine, because a
 * read-only graph is a different machine than one that may promote a
 * reviewed revision.
 */
export function learningRow(state: LearningState): LearningRow {
	const graph = state.graph ?? "none";
	const graphDetail = graphDetailOf(graph);
	if (state.readiness === "disabled") {
		return {
			text: "off; the reviewed learning workflow does not run here",
			status: "info",
			details: [
				"The session diagnostics keep the evidence of the sessions",
				"The reviewed learning workflow writes no draft on this machine",
				graphDetail,
				"How to turn it on: set PI_LEARNING=local, then reload Pi",
			],
		};
	}
	if (state.readiness === "local-drafts") {
		return {
			text: `on; ${state.drafts ?? 0} draft(s) wait in the private namespace`,
			status: "info",
			details: [
				"The drafts stay on this machine and are never published without a review",
				"A draft needs a named reviewer before it may be published",
				graphDetail,
			],
		};
	}
	if (state.readiness === "review-pending") {
		return {
			text: `on; ${state.pending ?? 0} draft(s) wait for a review`,
			status: "info",
			details: [
				"A draft waits for a named reviewer",
				"A model may rank the drafts but never waives a review",
				graphDetail,
			],
		};
	}
	if (state.readiness === "index-pending") {
		return {
			text: `on; ${state.published ?? 0} revision(s) published, the index is pending`,
			status: "info",
			details: [
				"The revision was written and read back by the server",
				"The derived index is not confirmed yet, so a retrieval may miss it",
				"The lexical and the graph retrieval keep working meanwhile",
				graphDetail,
			],
		};
	}
	return {
		text: `on; ${state.published ?? 0} revision(s) published`,
		status: "ok",
		details: [
			"The published revisions were written with the publisher identity and read back",
			"The reuse of a revision is measured, not assumed",
			graphDetail,
		],
	};
}

/**
 * The detail that names the ability of the graph of the machine.
 *
 * The detail never names a credential and never names a private address.
 */
function graphDetailOf(graph: LearningGraphAvailability): string {
	if (graph === "publisher") {
		return "The graph of this machine may promote a reviewed revision";
	}
	if (graph === "draft-writer") {
		return "The graph of this machine may author a draft in its own namespace";
	}
	if (graph === "read-only") {
		return "The graph of this machine is read-only; no draft may be written";
	}
	return "The graph of this machine has no scoped credential";
}
