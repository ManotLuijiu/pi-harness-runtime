/**
 * The review status of a release candidate.
 *
 * A release of this repository happens in two places: the machine of the
 * owner prepares it, and a runner of GitHub merges it and tags it. The
 * two do not share a state. The approval of a reviewer lives in the
 * blackboard of the project, and a runner cannot read it.
 *
 * The status of the candidate is therefore written where both can see
 * it: a check run of the exact commit of the candidate.
 *
 * Two artifacts are written, and they are not the same thing:
 *
 *   - the approval of the reviewer, which clears a candidate;
 *   - the release by the rule of the owner, which never clears one.
 *
 * The rule of the owner is for `develop` only: `main` belongs to the
 * owner. A candidate that carries the release of the owner waits for the
 * owner, and the status says so.
 *
 * A status that is missing, that has not finished, that failed, that is
 * about another commit or that was not written by this harness refuses
 * the candidate. There is no reading of a status that turns an unknown
 * state into a clearance.
 */

/** The name of the artifact that carries the approval of the reviewer. */
export const REVIEW_STATUS_CHECK = "Release review status";

/**
 * The marker of the runs this harness writes.
 *
 * A run of another name is never the status of this repository, and a
 * run of this name without this marker was not written by this harness.
 */
export const REVIEW_STATUS_EXTERNAL_ID = "pi-harness-runtime/release-review-status";

/** The name of the artifact that carries the release by the rule of the owner. */
export const OWNER_RULE_CHECK = "Release owner rule";

/** The marker of the runs that carry the release by the rule of the owner. */
export const OWNER_RULE_EXTERNAL_ID = "pi-harness-runtime/release-owner-rule";

/** The version of the payload of a status. */
export const REVIEW_STATUS_SCHEMA = 1;

/**
 * The payload of a status, as it is written into the run.
 *
 * The payload names the commit it is about, the code it approves and
 * the reason when it refuses. A payload without a commit approves
 * nothing.
 *
 * @param {Record<string, any>} payload
 * @returns {string}
 */
export function encodeReviewStatus(payload) {
	return JSON.stringify({
		schema: REVIEW_STATUS_SCHEMA,
		sha: String(payload.sha ?? ""),
		digest: payload.digest ?? null,
		verdict: String(payload.verdict ?? "unknown"),
		source: String(payload.source ?? "unknown"),
		jobId: payload.jobId ?? null,
		taskId: payload.taskId ?? null,
		scope: payload.scope ?? null,
		files: Array.isArray(payload.files) ? payload.files.map(String) : [],
		at: String(payload.at ?? ""),
		reason: payload.reason ?? null,
		waitingUnreviewed: Number(payload.waitingUnreviewed ?? 0),
		waitingOwnerReleases: Number(payload.waitingOwnerReleases ?? 0),
	});
}

/**
 * The payload of a status, as it is read from the run.
 *
 * A text that is not a payload of this schema is not a payload: the
 * reader refuses the candidate instead of guessing.
 *
 * @param {unknown} text
 * @returns {Record<string, any> | null}
 */
export function decodeReviewStatus(text) {
	if (typeof text !== "string" || text.trim() === "") return null;
	let value;
	try {
		value = JSON.parse(text);
	} catch {
		return null;
	}
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	if (value.schema !== REVIEW_STATUS_SCHEMA) return null;
	if (typeof value.sha !== "string" || value.sha === "") return null;
	return value;
}

/**
 * The run of this harness that carries a status.
 *
 * @param {unknown} checkRuns
 * @param {string} name
 * @param {string} externalId
 * @returns {{run: Record<string, any> | null, foreign: boolean}}
 */
function ownRun(checkRuns, name, externalId) {
	const runs = (Array.isArray(checkRuns) ? checkRuns : []).filter(
		(run) => run && typeof run === "object" && run.name === name,
	);
	const mine = runs.filter((run) => run.external_id === externalId);
	if (mine.length === 0) {
		return { run: null, foreign: runs.length > 0 };
	}
	// The newest run of this harness is the status: an earlier run of
	// the same commit was replaced by it.
	let newest = mine[0];
	for (const run of mine.slice(1)) {
		const older = typeof newest.id === "number" ? newest.id : 0;
		const newer = typeof run.id === "number" ? run.id : 0;
		if (newer >= older) newest = run;
	}
	return { run: newest, foreign: false };
}

/**
 * Read one artifact of a candidate.
 *
 * The reading fails closed: every state that is not a finished status
 * of this harness about this commit refuses the candidate.
 *
 * @param {{checkRuns: unknown, sha: string, name: string, externalId: string,
 *   verdict: string, source: string, label: string}} options
 * @returns {{approved: boolean, reason: string, payload: Record<string, any> | null}}
 */
function evaluateArtifact({ checkRuns, sha, name, externalId, verdict, source, label }) {
	const { run, foreign } = ownRun(checkRuns, name, externalId);
	if (!run) {
		return {
			approved: false,
			reason: foreign
				? `the status "${name}" was not written by this harness`
				: `the status "${name}" of the candidate is missing`,
			payload: null,
		};
	}
	if (run.head_sha && run.head_sha !== sha) {
		return {
			approved: false,
			reason: `the status "${name}" belongs to another commit`,
			payload: null,
		};
	}
	if (run.status !== "completed") {
		return {
			approved: false,
			reason: `the status "${name}" has not finished`,
			payload: null,
		};
	}
	const payload = decodeReviewStatus(run.output && run.output.text);
	if (!payload) {
		return {
			approved: false,
			reason: `the status "${name}" cannot be read`,
			payload: null,
		};
	}
	if (payload.sha !== sha) {
		return {
			approved: false,
			reason: `the status "${name}" is about another version of the candidate`,
			payload: null,
		};
	}
	if (run.conclusion !== "success") {
		return {
			approved: false,
			reason:
				payload.reason ??
				`the status "${name}" concluded ${run.conclusion ?? "nothing"}`,
			payload,
		};
	}
	if (payload.verdict !== verdict || payload.source !== source) {
		return {
			approved: false,
			reason:
				payload.reason ?? `the status "${name}" does not carry ${label}`,
			payload,
		};
	}
	if (typeof payload.digest !== "string" || payload.digest === "") {
		return {
			approved: false,
			reason: `the status "${name}" names no code`,
			payload,
		};
	}
	// A status that was written while work without a review was waiting
	// clears nothing. The publisher refuses to write such a status, and
	// a status that carries the counts anyway does not clear a
	// candidate.
	const waitingUnreviewed = Number(payload.waitingUnreviewed ?? 0);
	const waitingOwnerReleases = Number(payload.waitingOwnerReleases ?? 0);
	if (waitingUnreviewed > 0 || waitingOwnerReleases > 0) {
		return {
			approved: false,
			reason: `the status "${name}" was written while ${waitingUnreviewed} unreviewed push(es) and ${waitingOwnerReleases} release(s) of the owner were waiting`,
			payload,
		};
	}
	return {
		approved: true,
		reason: `the status "${name}" carries ${label}`,
		payload,
	};
}

/**
 * The approval of the reviewer of a candidate.
 *
 * @param {{checkRuns: unknown, sha: string}} options
 * @returns {{approved: boolean, reason: string, payload: Record<string, any> | null}}
 */
export function evaluateReviewStatus({ checkRuns, sha }) {
	return evaluateArtifact({
		checkRuns,
		sha,
		name: REVIEW_STATUS_CHECK,
		externalId: REVIEW_STATUS_EXTERNAL_ID,
		verdict: "approved",
		source: "reviewer",
		label: "the approval of the reviewer",
	});
}

/**
 * The release by the rule of the owner of a candidate.
 *
 * The release never clears a candidate. It is read so that a reader
 * knows that the candidate waits for the owner.
 *
 * @param {{checkRuns: unknown, sha: string}} options
 * @returns {{approved: boolean, reason: string, payload: Record<string, any> | null}}
 */
export function evaluateOwnerRuleStatus({ checkRuns, sha }) {
	return evaluateArtifact({
		checkRuns,
		sha,
		name: OWNER_RULE_CHECK,
		externalId: OWNER_RULE_EXTERNAL_ID,
		verdict: "released-by-owner-rule",
		source: "owner-rule",
		label: "the release by the rule of the owner",
	});
}

/**
 * Whether a candidate may be released.
 *
 * Only the approval of the reviewer clears a candidate. The rule of the
 * owner is for `develop` only, and a candidate that carries it waits
 * for the owner.
 *
 * @param {{checkRuns: unknown, sha: string}} options
 * @returns {{cleared: boolean, source: string | null, reasons: string[],
 *   payload: Record<string, any> | null}}
 */
export function evaluateReleaseClearance({ checkRuns, sha }) {
	const reviewer = evaluateReviewStatus({ checkRuns, sha });
	const owner = evaluateOwnerRuleStatus({ checkRuns, sha });
	const reasons = [reviewer.reason];
	if (owner.approved) {
		reasons.push(
			"the rule of the owner released this candidate; main belongs to the owner",
		);
	}
	return {
		cleared: reviewer.approved,
		source: reviewer.approved ? "reviewer" : null,
		reasons,
		payload: reviewer.payload,
	};
}
