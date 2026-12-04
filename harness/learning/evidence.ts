/**
 * The evidence adapter of the reviewed learning workflow.
 *
 * The adapter reads the sanitized events of the session diagnostics and
 * turns the chains of a session into candidates of the journal. It is
 * the boundary between "what happened" and "what might be reusable",
 * and it keeps three rules of the plan:
 *
 *   1. Only the authorized, sanitized events are read. The adapter
 *      never opens a transcript, and the facts it carries are the
 *      structured ones of the contract.
 *   2. An incomplete chain is an unknown, not a success. A candidate
 *      without a verified outcome is marked incomplete, and the
 *      synthesis refuses it.
 *   3. The portable text of a candidate holds no narration. The
 *      evidence of a candidate is a set of opaque references, so a
 *      private issue name, a host address or an incident story never
 *      becomes part of a skill.
 */

import { createHash } from "node:crypto";
import type {
	SessionDiagnosticEvent,
	SessionDiagnosticFields,
} from "../../packages/logging/dist/index.js";
import type { LearningCandidate, LearningClass } from "./types.ts";

/** The options of the adapter. */
export interface EvidenceOptions {
	/** How many candidates one run may produce, at most. */
	maxCandidates?: number;
}

/** The default bound of the candidates of one run. */
const DEFAULT_MAX_CANDIDATES = 50;

/** The bound of the summary of a candidate, in characters. */
const MAX_SUMMARY = 240;

/**
 * The fingerprint of an observation.
 *
 * The fingerprint is the normalized shape of the observation, so the
 * same failure of the same kind is one candidate and not many.
 */
export function learningFingerprint(
	kind: LearningClass,
	subject: string,
): string {
	const canonical = `${kind}:${normalizeSubject(subject)}`;
	return createHash("sha256").update(canonical, "utf8").digest("hex").slice(
		0,
		32,
	);
}

/**
 * The identity of an observation.
 *
 * The structured facts are compared exactly, because two different policy
 * rules are two different observations. Only the free text of the
 * decision is normalized, so the same failure in two sessions stays one
 * candidate and a changed count is not a new candidate.
 */
export function candidateFingerprint(
	kind: LearningClass,
	fields: SessionDiagnosticFields,
): string {
	const policy =
		typeof fields.policyRule === "string" ? fields.policyRule.trim() : "";
	const decision =
		typeof fields.decisionSummary === "string" ? fields.decisionSummary : "";
	const canonical = [
		kind,
		policy.toLowerCase(),
		normalizeSubject(decision),
	].join("|");
	return createHash("sha256").update(canonical, "utf8").digest("hex").slice(
		0,
		32,
	);
}

/**
 * The normalized shape of a subject.
 *
 * The normalization removes what changes between two runs of the same
 * workflow: the case, the punctuation, the numbers and the spaces.
 */
export function normalizeSubject(subject: string): string {
	return subject
		.toLowerCase()
		.replace(/[0-9]+/g, "#")
		.replace(/[^a-z#]+/g, " ")
		.trim()
		.split(/\s+/)
		.filter((word) => word.length > 1 || word === "#")
		.join(" ");
}

/**
 * The candidates of a set of events.
 *
 * The events are grouped by their request, because a chain is the
 * story of one request: a decision, and then what the host did with it.
 */
export function candidatesFromEvents(
	events: SessionDiagnosticEvent[],
	options: EvidenceOptions = {},
): LearningCandidate[] {
	const limit = options.maxCandidates ?? DEFAULT_MAX_CANDIDATES;
	const candidates: LearningCandidate[] = [];
	for (const chain of chainsOf(events)) {
		const candidate = candidateOf(chain);
		if (!candidate) continue;
		candidates.push(candidate);
		if (candidates.length >= limit) break;
	}
	return candidates;
}

/** One chain of events: the story of one request. */
interface Chain {
	sessionId: string;
	requestId: string;
	events: SessionDiagnosticEvent[];
}

/** The chains of the events, one per request. */
function chainsOf(events: SessionDiagnosticEvent[]): Chain[] {
	const byRequest = new Map<string, Chain>();
	for (const event of events) {
		if (!event.requestId) continue;
		const key = `${event.sessionId}:${event.requestId}`;
		const chain = byRequest.get(key);
		if (chain) chain.events.push(event);
		else {
			byRequest.set(key, {
				sessionId: event.sessionId,
				requestId: event.requestId,
				events: [event],
			});
		}
	}
	return [...byRequest.values()];
}

/** The candidate of one chain, when the chain holds one. */
function candidateOf(chain: Chain): LearningCandidate | undefined {
	const evaluation = lastOf(chain.events, "session.diagnostics.evaluation.result");
	const application = lastOf(
		chain.events,
		"session.diagnostics.dispatch.sent",
		"session.diagnostics.dispatch.failed",
		"session.diagnostics.work.settled",
	);
	if (!evaluation) return undefined;
	const fields = evaluation.fields ?? {};
	const outcome = fields.outcome ?? "unknown";
	const applicationOutcome = application?.fields?.applicationOutcome;
	const blocked = Boolean(application?.fields?.blocker);
	const kind = classify(outcome, applicationOutcome, blocked);
	if (!kind) return undefined;
	const summary = summaryOf(fields, kind);
	const evidence = evidenceOf(chain.events);
	const complete = Boolean(evaluation && application);
	return {
		candidateId: candidateFingerprint(kind, fields),
		kind,
		summary,
		evidence,
		sessionId: chain.sessionId,
		requestId: chain.requestId,
		observedAt: evaluation.ts,
		completeness: complete ? "complete" : "incomplete",
	};
}

/** The kind of a chain, when the chain holds something to learn. */
function classify(
	outcome: string,
	applicationOutcome: string | undefined,
	blocked: boolean,
): LearningClass | undefined {
	if (applicationOutcome === "failed" || blocked) return "runtime-bug";
	if (outcome === "approve") return "lesson";
	if (outcome === "caution") return "skill";
	return undefined;
}

/**
 * The summary of a candidate.
 *
 * The summary is built from the structured facts of the contract. It is
 * bounded, because it may become the title of a draft, and the draft
 * validation checks it again before it is written.
 */
function summaryOf(
	fields: SessionDiagnosticFields,
	kind: LearningClass,
): string {
	const parts: string[] = [kind];
	const policy = fields.policyRule;
	if (typeof policy === "string" && policy) parts.push(policy);
	const reason = fields.reason;
	if (typeof reason === "string" && reason) parts.push(reason);
	const decision = fields.decisionSummary;
	if (typeof decision === "string" && decision) parts.push(decision);
	return parts.join(": ").slice(0, MAX_SUMMARY);
}

/**
 * The evidence of a candidate.
 *
 * The evidence is a set of opaque references: the ids of the events
 * and the ids of the session and the request. A reader with the
 * archive can reconstruct the chain; a skill that travels carries no
 * narration of the incident.
 */
function evidenceOf(events: SessionDiagnosticEvent[]): string[] {
	const references: string[] = [];
	for (const event of events) {
		references.push(event.eventId);
	}
	return references.slice(0, 32);
}

/** The last event of the chain with one of the names. */
function lastOf(
	events: SessionDiagnosticEvent[],
	...names: string[]
): SessionDiagnosticEvent | undefined {
	let found: SessionDiagnosticEvent | undefined;
	for (const event of events) {
		if (names.includes(event.event)) found = event;
	}
	return found;
}
