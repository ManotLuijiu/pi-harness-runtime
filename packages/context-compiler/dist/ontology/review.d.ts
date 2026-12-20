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
import { type ScoreArtifact } from "./report.js";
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
 * Build the packet of the review from the score artifact.
 *
 * The groups of the two arms are mixed and shuffled with the seed, and the
 * arm of every group is written to the key, never to the packet.
 */
export declare function buildPacket(artifact: ScoreArtifact, seed: string): {
    packet: ReviewPacket;
    key: ReviewKey;
};
/**
 * The identity of a packet.
 *
 * The groups of a packet carry the neutral ids of their shuffle, so the
 * identity changes with the seed: the judgments of one packet cannot be
 * applied to another packet, even when both hold the same answers.
 */
export declare function packetIdentity(groups: ReviewGroup[]): string;
/**
 * Refuse a judgment file that does not belong to the packet.
 *
 * The groups of a packet are addressed with the positional ids of its
 * shuffle, so the judgments have to name the packet they belong to.
 */
export declare function assertJudgmentsMatchPacket(packetId: string, file: ReviewJudgmentFile): void;
/**
 * Refuse a key that does not belong to the artifact.
 *
 * A key of another run with the same seed would judge the wrong answers,
 * so the key is compared with the packet that the artifact produces.
 */
export declare function assertKeyMatchesArtifact(key: ReviewKey, artifact: ScoreArtifact): void;
/**
 * Apply the judgments of the review and compute its verdict.
 *
 * A question counts when the majority of its answers carries every claim and
 * names no material claim without a source.
 */
export declare function applyJudgments(key: ReviewKey, judgments: ReviewJudgment[], requiredGain?: number): ReviewResult;
//# sourceMappingURL=review.d.ts.map