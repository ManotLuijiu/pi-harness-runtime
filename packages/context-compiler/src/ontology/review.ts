/**
 * Ontology Pilot - Blinded Review
 *
 * The automatic score is a proxy. The verdict of the pilot rests on a review
 * that judges every claim of every answer against the passage that the answer
 * cited, without knowing which arm produced the answer.
 *
 * The review has three steps:
 *
 * 1. the packet is built from the score artifact: the groups of the answers
 *    are shuffled with a fixed seed and the arm of every group is written to
 *    a separate key file, so the reviewer never sees it,
 * 2. a reviewer judges every claim of every answer of every group and writes
 *    the judgments to a file,
 * 3. the judgments are unblinded with the key, and the review computes the
 *    number of correctly cited answers of each arm and its own verdict.
 *
 * The pilot adopts only when the automatic score and the review agree.
 */

import type { CorpusQuestion } from "./corpus.js";
import { artifactFingerprint, type ScoreArtifact } from "./report.js";

/** The claim of a question, as the reviewer sees it. */
export interface ReviewClaim {
	id: string;
	keywords: string[];
	sources: string[];
}

/** One answer of a group, with the passages it cited. */
export interface ReviewAnswer {
	/** The answer of the model. */
	answer: string;
	/** The passages the answer cited. */
	citations: {
		id: string;
		source?: string;
		startLine?: number;
		endLine?: number;
		excerpt?: string;
	}[];
}

/** One group of the packet: the answers of one question. */
export interface ReviewGroup {
	/** The id of the group. */
	id: string;
	/** The id of the question. */
	questionId: string;
	/** The kind of the question. */
	type: string;
	/** The question. */
	prompt: string;
	/** The claims the question has to be answered with. */
	claims: ReviewClaim[];
	/** The answers of the group, one per repetition. */
	answers: ReviewAnswer[];
}

/** The packet that the reviewer reads. */
export interface ReviewPacket {
	/** The seed that shuffled the groups. */
	seed: string;
	/** The identity of the packet: it names this exact packet, so that the
	 * judgments of one shuffle cannot be applied to another one. */
	id: string;
	/** The groups, in the order the reviewer reads them. */
	groups: ReviewGroup[];
}

/** The key that maps every group to its arm. */
export interface ReviewKey {
	seed: string;
	/** The arm of every group. */
	arms: Record<string, "raw" | "facts">;
	/** How many answers every group has, so that a short set of judgments
	 * cannot lower the bar of the review. */
	repetitions?: Record<string, number>;
	/** The fingerprint of the answers of every group, so that a key of
	 * another run cannot judge the wrong answers. */
	fingerprints?: Record<string, string>;
	/** The origin of every group, for the trace of the review. */
	origins?: Record<string, string>;
	/** The ids of the claims of every group, so that a judgment can be
	 * checked against the question it judges. */
	claims?: Record<string, string[]>;
	/** The fingerprint of the answers of the artifact, so that a key of
	 * another run cannot judge the wrong answers. */
	fingerprint?: string;
	/** The identity of the packet the key belongs to. */
	packetId?: string;
}

/** The judgment file of the reviewer. */
export interface ReviewJudgmentFile {
	/** The identity of the packet the judgments belong to. */
	packetId: string;
	/** The judgments of the reviewer. */
	judgments: ReviewJudgment[];
}

/** The judgment of one answer of the review. */
export interface ReviewJudgment {
	/** The id of the group. */
	groupId: string;
	/** The index of the answer in the group. */
	index: number;
	/** For every claim of the question: does a cited passage carry it? */
	claims: Record<string, "supported" | "unsupported" | "absent">;
	/** The material claims of the answer that no cited passage carries. */
	extraClaims: string[];
	/** The answer names a concrete answer to an unanswerable question. */
	falseAnswer?: boolean;
	/** A note of the reviewer. */
	note?: string;
}

/** The result of the review of one arm. */
export interface ReviewArmResult {
	/** The questions whose majority of the answers carries every claim. */
	correctlyCited: number;
	/** The material claims that no cited passage carried. */
	extraClaims: number;
	/** The answers that name a concrete answer to an unanswerable question. */
	falseAnswers: number;
}

/** The verdict of the review. */
export interface ReviewResult {
	raw: ReviewArmResult;
	facts: ReviewArmResult;
	/** How many more questions the arm with the facts answered correctly. */
	gain: number;
	/** The gain the plan asks for. */
	requiredGain: number;
	/** The unsupported claims of the arm with the facts did not rise. */
	unsupportedOk: boolean;
	/** The false answers of the arm with the facts did not rise. */
	falseAnswersOk: boolean;
	/** The review met the threshold of the plan. */
	passed: boolean;
	/** The recommendation of the review. */
	recommendation: "adopt" | "keep_experimental" | "inconclusive";
	/** The groups that were judged. */
	judged: number;
	/** The groups without a judgment. */
	missing: string[];
	/** The groups whose judgments do not cover every answer of the group. */
	incomplete: string[];
	/** The groups whose judgments carry claim ids that do not match the
	 * question of the group. */
	invalid: string[];
	/** The fingerprint of the answers of the artifact the review judged. */
	fingerprint: string;
	/** The identity of the packet the review judged. */
	packetId: string;
}

/**
 * A number that depends on the seed and the id.
 *
 * The order of the groups has to be the same in every run, and it must not
 * reveal the arm.
 */
function hash(seed: string, id: string): number {
	let value = 0x811c9dc5;
	const text = `${seed}:${id}`;
	for (let index = 0; index < text.length; index += 1) {
		value ^= text.charCodeAt(index);
		value = Math.imul(value, 0x01000193) >>> 0;
	}
	return value >>> 0;
}

/**
 * Build the packet of the review from the score artifact.
 *
 * The groups of the two arms are mixed and shuffled with the seed, and the
 * arm of every group is written to the key, never to the packet.
 */
export function buildPacket(artifact: ScoreArtifact, seed: string): {
	packet: ReviewPacket;
	key: ReviewKey;
} {
	// The groups are built with their origin, so that the arm can be written
	// to the key. The packet itself only knows the neutral ids.
	const built: { origin: string; group: ReviewGroup }[] = [];
	for (const arm of [artifact.raw, artifact.facts]) {
		for (const outcome of arm.outcomes) {
			built.push({
				origin: `${arm.arm}-${outcome.id}`,
				group: {
					id: "",
					questionId: outcome.id,
					type: outcome.type,
					prompt: outcome.prompt,
					claims: claimsOf(artifact.questions ?? [], outcome.id),
					answers: outcome.repetitions.map((repetition) => ({
						answer: repetition.answer,
						citations: repetition.citations,
					})),
				},
			});
		}
	}
	built.sort(
		(left, right) => hash(seed, left.origin) - hash(seed, right.origin),
	);
	const groups: ReviewGroup[] = [];
	const arms: Record<string, "raw" | "facts"> = {};
	const origins: Record<string, string> = {};
	const repetitions: Record<string, number> = {};
	const fingerprints: Record<string, string> = {};
	const claims: Record<string, string[]> = {};
	built.forEach((entry, index) => {
		const id = `g${String(index + 1).padStart(2, "0")}`;
		groups.push({ ...entry.group, id });
		arms[id] = entry.origin.startsWith("facts-") ? "facts" : "raw";
		origins[id] = entry.origin;
		repetitions[id] = entry.group.answers.length;
		fingerprints[id] = fingerprintOf(entry.group);
		claims[id] = entry.group.claims.map((claim) => claim.id);
	});
	return {
		packet: { seed, groups, id: packetIdentity(groups) },
		key: {
			seed,
			arms,
			origins,
			repetitions,
			fingerprints,
			claims,
			fingerprint: artifactFingerprint(artifact),
			packetId: packetIdentity(groups),
		},
	};
}

/**
 * The identity of a packet.
 *
 * The groups of a packet carry the neutral ids of their shuffle, so the
 * identity changes with the seed: the judgments of one packet cannot be
 * applied to another packet, even when both hold the same answers.
 */
export function packetIdentity(groups: ReviewGroup[]): string {
	const parts = groups.map((group) =>
		[
			group.id,
			group.questionId,
			group.type,
			group.prompt,
			group.claims
				.map(
					(claim) =>
						`${claim.id}[${claim.keywords.join(",")}|${claim.sources.join(",")}]`,
				)
				.join(";"),
			group.answers
				.map(
					(answer) =>
						`${answer.answer}{${answer.citations
							.map(
								(citation) =>
									`${citation.id}@${citation.source ?? ""}:${citation.startLine ?? ""}-${citation.endLine ?? ""}:${citation.excerpt ?? ""}`,
							)
							.join(",")}}`,
				)
				.join("\n"),
		].join(":"),
	);
	return hashText(parts.join("|"));
}

/**
 * A number that depends on the text.
 *
 * The identity of a packet has to be stable over the runs of the same
 * packet, so the hash of the text is enough.
 */
function hashText(text: string): string {
	let value = 0x811c9dc5;
	for (let index = 0; index < text.length; index += 1) {
		value ^= text.charCodeAt(index);
		value = Math.imul(value, 0x01000193) >>> 0;
	}
	return (value >>> 0).toString(16);
}

/**
 * Refuse a judgment file that does not belong to the packet.
 *
 * The groups of a packet are addressed with the positional ids of its
 * shuffle, so the judgments have to name the packet they belong to.
 */
export function assertJudgmentsMatchPacket(
	packetId: string,
	file: ReviewJudgmentFile,
): void {
	if (typeof file.packetId !== "string" || file.packetId.length === 0) {
		throw new Error(
			"the judgment file names no packet: write the identity of the packet into it",
		);
	}
	if (file.packetId !== packetId) {
		throw new Error(
			"the judgments belong to another packet: rebuild them from the packet of this run",
		);
	}
}

/**
 * The fingerprint of the answers of a group.
 *
 * The fingerprint changes with the answers, so a key of another run of the
 * same questions cannot judge the wrong answers.
 */
function fingerprintOf(group: ReviewGroup): string {
	const text = group.answers
		.map(
			(answer) =>
				`${answer.answer}|${answer.citations
					.map((citation) => `${citation.id}:${citation.source ?? ""}`)
					.join(",")}`,
		)
		.join("§");
	return hash("answers", text).toString(16);
}

/**
 * The claims of a question.
 *
 * The artifact holds the questions with their claims, so the packet needs
 * nothing but the artifact.
 */
function claimsOf(
	questions: CorpusQuestion[],
	questionId: string,
): ReviewClaim[] {
	const question = questions.find((entry) => entry.id === questionId);
	if (question === undefined) return [];
	return question.claims.map((claim) => ({
		id: claim.id,
		keywords: claim.keywords,
		sources: claim.sources,
	}));
}

/**
 * Refuse a key that does not belong to the artifact.
 *
 * A key of another run with the same seed would judge the wrong answers,
 * so the key is compared with the packet that the artifact produces.
 */
export function assertKeyMatchesArtifact(
	key: ReviewKey,
	artifact: ScoreArtifact,
): void {
	const rebuilt = buildPacket(artifact, key.seed ?? "pilot").key;
	const sameArms =
		Object.keys(rebuilt.arms).length === Object.keys(key.arms).length &&
		Object.entries(key.arms).every(
			([groupId, arm]) => rebuilt.arms[groupId] === arm,
		);
	const fingerprints = key.fingerprints ?? {};
	const sameAnswers = Object.entries(fingerprints).every(
		([groupId, fingerprint]) => rebuilt.fingerprints?.[groupId] === fingerprint,
	);
	// The number of answers every group has to judge and the ids of the
	// claims of every group belong to the artifact as well. A key that does
	// not name them would let a short set of judgments, or a judgment with
	// no claim, count as a complete review.
	const sameRepetitions = sameRecord(
		key.repetitions,
		rebuilt.repetitions,
	);
	const sameClaims = sameRecord(key.claims, rebuilt.claims);
	const sameRun = key.fingerprint === rebuilt.fingerprint;
	const samePacket = key.packetId === rebuilt.packetId;
	if (
		!sameArms ||
		!sameAnswers ||
		!sameRepetitions ||
		!sameClaims ||
		!sameRun ||
		!samePacket
	) {
		throw new Error(
			"the key of the arms does not belong to the artifact: rebuild it with build",
		);
	}
}

/**
 * Whether two records of a group agree.
 *
 * Both records must name the same groups and the same values, so a key
 * that leaves a group out, or that lowers the count of a group, is
 * refused.
 */
function sameRecord<T>(
	left: Record<string, T> | undefined,
	right: Record<string, T> | undefined,
): boolean {
	if (left === undefined || right === undefined) return false;
	const leftKeys = Object.keys(left).sort((a, b) => a.localeCompare(b));
	const rightKeys = Object.keys(right).sort((a, b) => a.localeCompare(b));
	if (leftKeys.length !== rightKeys.length) return false;
	return leftKeys.every(
		(key, index) =>
			key === rightKeys[index] &&
			JSON.stringify(left[key]) === JSON.stringify(right[key]),
	);
}

/**
 * Apply the judgments of the review and compute its verdict.
 *
 * A question counts when the majority of its answers carries every claim and
 * names no material claim without a source.
 */
export function applyJudgments(
	key: ReviewKey,
	judgments: ReviewJudgment[],
	requiredGain = 3,
): ReviewResult {
	const raw: ReviewArmResult = {
		correctlyCited: 0,
		extraClaims: 0,
		falseAnswers: 0,
	};
	const facts: ReviewArmResult = {
		correctlyCited: 0,
		extraClaims: 0,
		falseAnswers: 0,
	};
	const missing: string[] = [];
	const incomplete: string[] = [];
	const invalid: string[] = [];
	const byGroup = new Map<string, ReviewJudgment[]>();
	for (const judgment of judgments) {
		const list = byGroup.get(judgment.groupId) ?? [];
		list.push(judgment);
		byGroup.set(judgment.groupId, list);
	}
	// A judgment for a group that the packet does not have cannot be
	// unblinded, so it is invalid.
	for (const groupId of byGroup.keys()) {
		if (key.arms[groupId] === undefined) invalid.push(groupId);
	}

	for (const [groupId, arm] of Object.entries(key.arms)) {
		const group = byGroup.get(groupId) ?? [];
		if (group.length === 0) {
			missing.push(groupId);
			continue;
		}
		// The judgments of a group have to cover every answer of the group,
		// so that a short set of judgments cannot lower the bar of the
		// review: the artifact counts a question when the majority of its
		// repetitions agrees. Every answer needs exactly one judgment, so
		// an index outside the group does not cover an answer of it.
		// The key names how many answers every group has, so that a short
		// set of judgments cannot lower the bar of the review. A key that
		// names no count leaves the group unjudged.
		const expected = key.repetitions?.[groupId];
		if (expected === undefined) {
			invalid.push(groupId);
			continue;
		}
		if (!coversEveryAnswer(group, expected)) {
			incomplete.push(groupId);
			continue;
		}
		// Every judgment has to judge the claims of the question of the
		// group: a judgment with an empty claim map, or with a claim that
		// the question does not have, cannot support the answer. A key that
		// names no claim leaves the group unjudged.
		const expectedClaims = key.claims?.[groupId];
		if (
			expectedClaims === undefined ||
			!group.every((judgment) => sameClaims(judgment.claims, expectedClaims))
		) {
			invalid.push(groupId);
			continue;
		}
		const correct = group.filter((judgment) => isCorrect(judgment)).length;
		const majority = Math.floor(group.length / 2) + 1;
		const target = arm === "facts" ? facts : raw;
		if (correct >= majority) target.correctlyCited += 1;
		target.extraClaims += group.reduce(
			(sum, judgment) => sum + judgment.extraClaims.length,
			0,
		);
		target.falseAnswers += group.filter(
			(judgment) => judgment.falseAnswer === true,
		).length;
	}

	const gain = facts.correctlyCited - raw.correctlyCited;
	const unsupportedOk = facts.extraClaims <= raw.extraClaims;
	const falseAnswersOk = facts.falseAnswers <= raw.falseAnswers;
	// A review that does not cover every answer of every group cannot
	// decide anything: it is inconclusive and never approves the pilot.
	const complete = missing.length === 0 && incomplete.length === 0 && invalid.length === 0;
	const passed = complete && gain >= requiredGain && unsupportedOk && falseAnswersOk;
	return {
		raw,
		facts,
		gain,
		requiredGain,
		unsupportedOk,
		falseAnswersOk,
		passed,
		recommendation: complete ? (passed ? "adopt" : "keep_experimental") : "inconclusive",
		judged: judgments.length,
		missing,
		incomplete,
		invalid,
		fingerprint: key.fingerprint ?? "",
		packetId: key.packetId ?? "",
	};
}

/**
 * Whether the judgments of a group cover every answer of the group.
 *
 * Every answer needs exactly one judgment, so an index outside the group
 * does not cover an answer of it, and a duplicated index leaves an answer
 * unjudged.
 */
function coversEveryAnswer(
	group: ReviewJudgment[],
	expected: number,
): boolean {
	const indexes = group.map((judgment) => judgment.index);
	const distinct = new Set(indexes);
	return (
		indexes.length === expected &&
		distinct.size === expected &&
		[...distinct].every(
			(index) => Number.isInteger(index) && index >= 0 && index < expected,
		)
	);
}

/**
 * Whether the claims of a judgment are the claims of the question.
 *
 * A judgment has to name every claim of the question and no other, so that
 * an empty claim map cannot pass as a judgment of an answerable question.
 */
function sameClaims(
	claims: Record<string, string>,
	expected: string[],
): boolean {
	const ids = Object.keys(claims).sort((left, right) => left.localeCompare(right));
	const wanted = [...expected].sort((left, right) => left.localeCompare(right));
	return (
		ids.length === wanted.length &&
		ids.every((id, index) => id === wanted[index])
	);
}

/**
 * Whether one answer of the review is correct.
 *
 * Every claim of the question has to be carried by a cited passage, the
 * answer must name no material claim without a source, and an answer to an
 * unanswerable question must not name a concrete answer.
 */
function isCorrect(judgment: ReviewJudgment): boolean {
	if (judgment.falseAnswer === true) return false;
	if (judgment.extraClaims.length > 0) return false;
	const values = Object.values(judgment.claims);
	if (values.length === 0) return !judgment.falseAnswer;
	return values.every((value) => value === "supported");
}
