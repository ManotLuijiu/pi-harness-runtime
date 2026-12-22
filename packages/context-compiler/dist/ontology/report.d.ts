/**
 * Ontology Pilot - Report
 *
 * The summary of the pilot is generated from the score artifact of a run.
 * The document therefore reports the artifact and not a number that was
 * written by hand: the two can never disagree.
 */
import type { ArmResult } from "./evaluate.js";
import type { CorpusQuestion } from "./corpus.js";
/** The marker that opens the result section of the document. */
export declare const RESULT_START = "<!-- ontology-result:start -->";
/** The marker that closes the result section of the document. */
export declare const RESULT_END = "<!-- ontology-result:end -->";
/** The marker that opens the worked example of the document. */
export declare const EXAMPLE_START = "<!-- ontology-example:start -->";
/** The marker that closes the worked example of the document. */
export declare const EXAMPLE_END = "<!-- ontology-example:end -->";
/** The score artifact of a run. */
export interface ScoreArtifact {
    answerer: string;
    threshold: {
        requiredGain: number;
        gain: number;
        unsupportedOk: boolean;
        falseAnswersOk: boolean;
        passed: boolean;
        inconclusive?: string[];
    };
    recommendation: string;
    extraction: {
        status: string;
        reason?: string;
        durationMs: number;
        facts: number;
        diagnostics: number;
    };
    raw: ArmResult;
    facts: ArmResult;
    misses?: Array<{
        id: string;
        prompt: string;
        cause: string;
    }>;
    /** The questions with their labels, so that the artifact can be reviewed. */
    questions?: CorpusQuestion[];
}
/**
 * The result of the blinded review, as the review command writes it.
 *
 * The type lives here and not in the review module, because the review
 * module reads the score artifact of this module.
 */
export interface ReviewSummary {
    /** The recommendation of the pilot after the metric and the review. */
    recommendation: string;
    /** Why the pilot does not adopt. */
    reasons?: string[];
    /** The result of the automatic score. */
    metric?: {
        gain: number;
        passed: boolean;
        unsupportedOk: boolean;
        falseAnswersOk: boolean;
    };
    /** The result of the blinded review. */
    review?: {
        raw: {
            correctlyCited: number;
            extraClaims: number;
            falseAnswers: number;
        };
        facts: {
            correctlyCited: number;
            extraClaims: number;
            falseAnswers: number;
        };
        gain: number;
        requiredGain: number;
        unsupportedOk: boolean;
        falseAnswersOk: boolean;
        passed: boolean;
        recommendation: string;
        judged: number;
        missing?: string[];
        incomplete?: string[];
        /** The groups whose judgments carry claim ids that do not match the
         * question of the group. */
        invalid?: string[];
        /** The fingerprint of the answers of the artifact the review judged,
         * so that a review of another run can be refused. */
        fingerprint?: string;
        /** The identity of the packet the review judged. */
        packetId?: string;
    };
}
/**
 * The numbers of a blinded review, as the verdict is computed from them.
 *
 * The derived numbers of a review (its gain, its booleans and its
 * recommendation) are not part of this shape: the verdict is computed from
 * the counts of the two arms and from the groups that the review did not
 * cover, so that a file whose derived numbers were edited cannot change
 * the verdict of the pilot.
 *
 * The threshold of the artifact decides the verdict, not a number of the
 * review file: `requiredGain` is here the threshold that the review file
 * records, and the caller compares it with the threshold of the artifact.
 * A file that records another threshold is refused, and it never decides
 * the verdict of the pilot.
 */
export interface ReviewVerdict {
    raw: {
        correctlyCited: number;
        extraClaims: number;
        falseAnswers: number;
    };
    facts: {
        correctlyCited: number;
        extraClaims: number;
        falseAnswers: number;
    };
    /** The threshold the review file records. The threshold of the artifact
     * decides the verdict, so this is data the caller compares and not a
     * decision input. */
    requiredGain?: number;
    /** The groups without a judgment. */
    missing?: string[];
    /** The groups whose judgments do not cover every answer of the group. */
    incomplete?: string[];
    /** The groups whose judgments carry claim ids that do not match the
     * question of the group. */
    invalid?: string[];
}
/**
 * The verdict of the pilot, computed from the numbers.
 *
 * The pilot adopts only when the automatic score and the blinded review
 * agree, and every number of the verdict is computed here: the counts of
 * the two arms of the review, the groups that the review did not cover and
 * the threshold of the run. A review file therefore never decides the
 * verdict by its own recommendation; it only supplies the numbers.
 *
 * The threshold of the artifact decides both verdicts: the automatic score
 * and the blinded review are measured against
 * `artifact.threshold.requiredGain`. The threshold that a review file
 * records is data that the caller compares with the threshold of the
 * artifact, it is never a decision input here.
 */
export declare function pilotVerdict(artifact: ScoreArtifact, review: ReviewVerdict): {
    recommendation: string;
    reasons: string[];
    metricVerdict: string;
    reviewVerdict: string;
};
/**
 * The fingerprint of the review packet of an artifact.
 *
 * The fingerprint binds a review to the run that produced it: the question
 * of every group with its claim labels and every answer with the passage it
 * cited are hashed. A change of an excerpt, of a source location or of a
 * claim label changes the fingerprint, so a review of another run, or of a
 * run whose evidence changed, is refused.
 *
 * The order of the groups does not matter here: the groups of the packet
 * are shuffled, and the fingerprint walks the artifact.
 */
export declare function artifactFingerprint(artifact: ScoreArtifact): string;
/**
 * Refuse a review that does not belong to the artifact.
 *
 * A review of another run would judge the wrong answers, so the fingerprint
 * of the answers has to be the one of the artifact that is published.
 */
export declare function assertReviewMatchesArtifact(review: ReviewSummary, artifact: ScoreArtifact): void;
/**
 * Render the result section of the document from a score artifact.
 *
 * Every number of the section comes from the artifact.
 */
export declare function renderResultSection(artifact: ScoreArtifact, review?: ReviewSummary): string;
/**
 * Render the transcript of the evaluation from a score artifact.
 *
 * The transcript of the worked example is generated as well, so that the
 * document cannot show a run that it does not report.
 */
export declare function renderTranscript(artifact: ScoreArtifact): string;
/**
 * The line that names the automatic recommendation of a run.
 *
 * The recommendation of the metric is not the recommendation of the pilot:
 * the pilot adopts only when a blinded review of the same run agrees with
 * it, so the line names the automatic result as provisional.
 */
export declare function automaticRecommendationLine(recommendation: string): string;
/**
 * Replace the result section of a document.
 */
export declare function replaceResultSection(document: string, section: string): string;
/**
 * Replace the worked example of a document.
 */
export declare function replaceExample(document: string, section: string): string;
//# sourceMappingURL=report.d.ts.map