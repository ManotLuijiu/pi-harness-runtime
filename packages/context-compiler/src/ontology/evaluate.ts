/**
 * Ontology Pilot - Evaluation
 *
 * The same twenty questions are answered twice: once with the raw documents
 * and once with the raw documents plus the extracted facts. Both arms use
 * the same answer model, the same prompt, the same settings and the same
 * total context budget.
 *
 * The adoption threshold of the plan: at least three more correctly cited
 * answers out of twenty, with no increase in unsupported claims and no
 * increase in false answers to the unanswerable questions.
 */

import { compileContext } from "../compiler.js";
import type { ContextCandidate } from "../types.js";

import {
	ANSWER_SYSTEM_PROMPT,
	type Answerer,
	type AnswerResult,
	type ContextBlock,
} from "./answer.js";
import { extractiveAnswer } from "./answer-extractive.js";
import { loadCorpus, type CorpusQuestion } from "./corpus.js";
import { chunkDocuments, chunkTables } from "./documents.js";
import { mapFactsToCandidates, FACT_NAMESPACE } from "./mapping.js";
import { runPilot, selectInputs } from "./pilot.js";
import { scoreAnswer } from "./scoring.js";

/** The arms of the evaluation. */
export type Arm = "raw" | "facts";

/** The cited block of an answer, with the place it comes from. */
export interface CitedLocation {
	/** The id of the block. */
	id: string;
	/** The source of the block, empty when the id names no block. */
	source?: string;
	/** The first line of the block in its source. */
	startLine?: number;
	/** The last line of the block in its source. */
	endLine?: number;
	/** The text of the block, so that a reviewer can judge the citation. */
	excerpt?: string;
}

/**
 * How much of a cited block the artifact keeps.
 *
 * The excerpt is enough to judge a citation and small enough to keep the
 * artifact readable.
 */
const EXCERPT_LIMIT = 600;

/** One repetition of one question. */
export interface Repetition {
	/** The answer of the model. */
	answer: string;
	/** The blocks the answer cited, with their place in the source. */
	citations: CitedLocation[];
	/** The answer was correct and correctly cited. */
	correct: boolean;
	/** The answer named the claims and cited a block that supports them. */
	answered: boolean;
	/** The claims of the answer without a source. */
	unsupportedClaims: number;
	/** The claims of the answer that a passage denies. */
	contradictedClaims: number;
	/** The citations that name no block or a source the claims do not allow. */
	wrongCitations: string[];
	/** The answer names a concrete answer to an unanswerable question. */
	falseAnswer: boolean;
	/** The tokens of the context of the question. */
	contextTokens: number;
	/** The cost of the call. */
	costUsd: number;
}

/** The outcome of one question in one arm. */
export interface QuestionOutcome {
	id: string;
	type: CorpusQuestion["type"];
	prompt: string;
	correct: boolean;
	/** The answer named the claims and cited a block that supports them. */
	answered: boolean;
	/** How many of the repetitions were correct. */
	correctRuns: number;
	/** How many of the repetitions were answered. */
	answeredRuns: number;
	/** How many repetitions the arm answered. */
	runs: number;
	/** The model calls of the question. */
	calls: number;
	unsupportedClaims: number;
	/** The claims the answer denied. */
	contradictedClaims: number;
	/** The claims the answer did not make. */
	missingClaims: number;
	missingCitations: number;
	wrongCitations: string[];
	falseAnswer: boolean;
	citations: string[];
	answer: string;
	/** Every repetition of the question, with its answer and its citations. */
	repetitions: Repetition[];
	contextTokens: number;
	inputTokens: number;
	outputTokens: number;
	costUsd: number;
	durationMs: number;
}

/** The result of one arm. */
export interface ArmResult {
	arm: Arm;
	outcomes: QuestionOutcome[];
	/** The answers that were correct and correctly cited. */
	correctlyCited: number;
	/** The answers that named the claims and cited a block that supports them. */
	answered: number;
	/** The correctly cited answers of every repetition. */
	perRepetition: number[];
	/** How many repetitions the arm answered. */
	repetitions: number;
	/** The counts by question type. */
	byType: Record<string, { total: number; correct: number }>;
	/** The claims that were asserted without a supporting citation. */
	unsupportedClaims: number;
	/** The claims that the answers denied. */
	contradictedClaims: number;
	/** The claims that the answers did not make. */
	missingClaims: number;
	/** The claims that were asserted without any citation. */
	missingCitations: number;
	/** The citations that pointed outside the allowed sources. */
	wrongCitations: number;
	/** The false answers to the unanswerable questions. */
	falseAnswers: number;
	/** The tokens of the context of all questions. */
	contextTokens: number;
	/** The model calls of the arm. */
	modelCalls: number;
	/** The cost of the arm, in dollars. */
	costUsd: number;
	/** How long the arm took. */
	durationMs: number;
}

/** Why a question was lost in the facts arm. */
export interface Miss {
	id: string;
	/** The question the arm got wrong. */
	prompt: string;
	/** Where the loss came from. */
	cause: "extraction" | "selection" | "generation";
}

/** The result of the evaluation. */
export interface EvaluationResult {
	raw: ArmResult;
	facts: ArmResult;
	/** The threshold of the plan and whether the run reached it. */
	threshold: {
		requiredGain: number;
		gain: number;
		unsupportedOk: boolean;
		falseAnswersOk: boolean;
		passed: boolean;
		/** The reasons why the run cannot decide. */
		inconclusive: string[];
	};
	/** The recommendation of the run. */
	recommendation: "adopt" | "keep_experimental" | "inconclusive";
	/** The questions the facts arm lost. */
	misses: Miss[];
	/** What the extraction did. */
	extraction: {
		status: string;
		reason?: string;
		durationMs: number;
		facts: number;
		diagnostics: number;
	};
	/** The answerer of the run. */
	answerer: string;
	/** The prompt both arms used. */
	systemPrompt: string;
	/** The questions with their labels, so that the artifact is enough to review. */
	questions: CorpusQuestion[];
}

/** The options of an evaluation. */
export interface EvaluationOptions {
	/** The path of the pinned CLI. */
	cliPath: string;
	/** The root of the corpus. */
	corpusRoot?: string;
	/** The token budget of both arms. */
	maximumTokens?: number;
	/** The answerer of both arms. */
	answerer?: Answerer;
	/** The revision of the exports. */
	revision?: string;
	/** The file that holds the fact ids of the last run. */
	statePath?: string;
	/** How many times every arm answers every question. */
	repetitions?: number;
}

/** The blocks of a compiled context. */
function toBlocks(
	items: {
		id: string;
		source: string;
		content: string;
		kind: string;
		trust: string;
		startLine?: number;
		endLine?: number;
	}[],
): ContextBlock[] {
	return items.map((item, index) => ({
		id: `S${index + 1}`,
		source: item.source,
		content: item.content,
		kind: item.kind,
		trust: item.trust,
		startLine: item.startLine,
		endLine: item.endLine,
	}));
}

/** Compile the context of one arm for one question. */
async function compileArm(
	candidates: ContextCandidate[],
	question: CorpusQuestion,
	maximumTokens: number,
	root: string,
): Promise<{ blocks: ContextBlock[]; tokens: number }> {
	const compiled = await compileContext({
		jobId: "ontology-evaluation",
		taskId: `ontology-evaluation-${question.id}`,
		taskObjective: question.prompt,
		maximumTokens,
		worktreePath: root,
		candidates,
	});
	return {
		blocks: toBlocks(compiled.items),
		tokens: compiled.estimatedTokens,
	};
}

/** The result of one arm and the context of every question. */
export interface ArmRun {
	result: ArmResult;
	/** The blocks of every question, by question id. */
	blocksByQuestion: Map<string, ContextBlock[]>;
}

/** Run one arm. */
async function runArm(
	arm: Arm,
	candidates: ContextCandidate[],
	questions: CorpusQuestion[],
	answerer: Answerer,
	maximumTokens: number,
	root: string,
	repetitions: number,
): Promise<ArmRun> {
	const outcomes: QuestionOutcome[] = [];
	const blocksByQuestion = new Map<string, ContextBlock[]>();
	const byType: Record<string, { total: number; correct: number }> = {};
	const perRepetition: number[] = [];

	for (let repetition = 0; repetition < repetitions; repetition++) {
		let correctInRepetition = 0;
		for (const question of questions) {
			const { blocks, tokens } = await compileArm(
				candidates,
				question,
				maximumTokens,
				root,
			);
			blocksByQuestion.set(question.id, blocks);
			const answer: AnswerResult = await answerer({
				question: question.prompt,
				blocks,
			});
			const score = scoreAnswer(question, answer, blocks);
			const outcome: QuestionOutcome = {
				id: question.id,
				type: question.type,
				prompt: question.prompt,
				correct: score.correct,
				answered: score.answered,
				correctRuns: score.correct ? 1 : 0,
				answeredRuns: score.answered ? 1 : 0,
				runs: repetitions,
				calls: answer.calls,
				unsupportedClaims: score.unsupportedClaims,
				contradictedClaims: score.contradictedClaims,
				missingClaims: score.missingClaims,
				missingCitations: score.missingCitations,
				wrongCitations: score.wrongCitations,
				falseAnswer: score.falseAnswer,
				citations: answer.citations,
				answer: answer.text,
				repetitions: [],
				contextTokens: tokens,
				inputTokens: answer.inputTokens,
				outputTokens: answer.outputTokens,
				costUsd: answer.costUsd,
				durationMs: answer.durationMs,
			};
			const repetition: Repetition = {
				answer: answer.text,
				citations: citedLocations(answer, blocks),
				correct: score.correct,
				answered: score.answered,
				unsupportedClaims: score.unsupportedClaims,
				contradictedClaims: score.contradictedClaims,
				wrongCitations: score.wrongCitations,
				falseAnswer: score.falseAnswer,
				contextTokens: tokens,
				costUsd: answer.costUsd,
			};
			const known = outcomes.find((entry) => entry.id === question.id);
			if (known) {
				known.repetitions.push(repetition);
				// The first repetition counted itself when the outcome was
				// created, so only the later ones are added here.
				known.correctRuns += score.correct ? 1 : 0;
				known.answeredRuns += score.answered ? 1 : 0;
				known.unsupportedClaims += score.unsupportedClaims;
				known.contradictedClaims += score.contradictedClaims;
				known.missingClaims += score.missingClaims;
				known.missingCitations += score.missingCitations;
				known.wrongCitations = [...known.wrongCitations, ...score.wrongCitations];
				known.falseAnswer = known.falseAnswer || score.falseAnswer;
				known.inputTokens += answer.inputTokens;
				known.outputTokens += answer.outputTokens;
				known.calls += answer.calls;
				known.costUsd += answer.costUsd;
				known.durationMs += answer.durationMs;
			} else {
				outcome.repetitions = [repetition];
				outcomes.push(outcome);
			}
			if (score.correct) correctInRepetition++;
		}
		perRepetition.push(correctInRepetition);
	}

	// A question counts when the majority of the repetitions agree.
	const majority = Math.floor(repetitions / 2) + 1;
	for (const outcome of outcomes) {
		outcome.correct = outcome.correctRuns >= majority;
		outcome.answered = outcome.answeredRuns >= majority;
	}
	for (const outcome of outcomes) {
		const bucket = byType[outcome.type] ?? { total: 0, correct: 0 };
		bucket.total++;
		if (outcome.correct) bucket.correct++;
		byType[outcome.type] = bucket;
	}

	return {
		result: {
			arm,
			outcomes,
			correctlyCited: outcomes.filter((outcome) => outcome.correct).length,
			answered: outcomes.filter((outcome) => outcome.answered).length,
			perRepetition,
			repetitions,
		byType,
		unsupportedClaims: outcomes.reduce(
			(sum, outcome) => sum + outcome.unsupportedClaims,
			0,
		),
		contradictedClaims: outcomes.reduce(
			(sum, outcome) => sum + outcome.contradictedClaims,
			0,
		),
		missingClaims: outcomes.reduce(
			(sum, outcome) => sum + outcome.missingClaims,
			0,
		),
		missingCitations: outcomes.reduce(
			(sum, outcome) => sum + outcome.missingCitations,
			0,
		),
		wrongCitations: outcomes.reduce(
			(sum, outcome) => sum + outcome.wrongCitations.length,
			0,
		),
		falseAnswers: outcomes.filter((outcome) => outcome.falseAnswer).length,
		contextTokens: outcomes.reduce(
			(sum, outcome) => sum + outcome.contextTokens,
			0,
		),
		modelCalls: outcomes.reduce((sum, outcome) => sum + outcome.calls, 0),
		costUsd: outcomes.reduce((sum, outcome) => sum + outcome.costUsd, 0),
			durationMs: outcomes.reduce((sum, outcome) => sum + outcome.durationMs, 0),
		},
		blocksByQuestion,
	};
}

/**
 * Classify the questions the facts arm lost.
 *
 * - `extraction`: the fact is not in the graph,
 * - `selection`: the fact is in the graph but the compiler dropped it,
 * - `generation`: the fact was in the context and the answer was still wrong.
 */
function classifyMisses(
	questions: CorpusQuestion[],
	raw: ArmResult,
	facts: ArmResult,
	factContent: string,
	factBlocksByQuestion: Map<string, ContextBlock[]>,
): Miss[] {
	const misses: Miss[] = [];
	for (const question of questions) {
		const rawOutcome = raw.outcomes.find((outcome) => outcome.id === question.id);
		const factOutcome = facts.outcomes.find(
			(outcome) => outcome.id === question.id,
		);
		if (!rawOutcome || !factOutcome) continue;
		if (rawOutcome.correct && !factOutcome.correct) {
			const keywords = question.claims.flatMap((claim) => claim.keywords);
			const inFacts = keywords.some((keyword) =>
				factContent.toLowerCase().includes(keyword.toLowerCase()),
			);
			const blocks = factBlocksByQuestion.get(question.id) ?? [];
			const inBlocks = keywords.some((keyword) =>
				blocks.some((block) =>
					block.content.toLowerCase().includes(keyword.toLowerCase()),
				),
			);
			const cause = !inFacts
				? "extraction"
				: !inBlocks
					? "selection"
					: "generation";
			misses.push({ id: question.id, prompt: question.prompt, cause });
		}
	}
	return misses;
}

/**
 * The blocks an answer cited, with the place they come from.
 *
 * A citation that names no block keeps its id and gets no source, so that
 * the artifact shows the mistake of the answer.
 */
function citedLocations(
	answer: AnswerResult,
	blocks: ContextBlock[],
): CitedLocation[] {
	const byId = new Map(blocks.map((block) => [block.id, block]));
	return answer.citations.map((id) => {
		const block = byId.get(id);
		if (block === undefined) return { id };
		return {
			id,
			source: block.source,
			startLine: block.startLine,
			endLine: block.endLine,
			excerpt: block.content.slice(0, EXCERPT_LIMIT),
		};
	});
}

/**
 * Whether a generated fact reached a prompt of the treatment arm.
 *
 * The blocks are the compiled contexts of the questions, so a fact that the
 * compiler dropped never counts.
 */
function carriesGeneratedFact(
	blocksByQuestion: Map<string, ContextBlock[]>,
): boolean {
	for (const blocks of blocksByQuestion.values()) {
		for (const block of blocks) {
			if (
				block.trust === "generated" ||
				block.id.startsWith(`${FACT_NAMESPACE}-`)
			) {
				return true;
			}
		}
	}
	return false;
}

/** An arm that answered nothing. */
function emptyArm(arm: Arm): ArmResult {
	return {
		arm,
		outcomes: [],
		correctlyCited: 0,
		answered: 0,
		perRepetition: [],
		repetitions: 0,
		byType: {},
		unsupportedClaims: 0,
		contradictedClaims: 0,
		missingClaims: 0,
		missingCitations: 0,
		wrongCitations: 0,
		falseAnswers: 0,
		contextTokens: 0,
		modelCalls: 0,
		costUsd: 0,
		durationMs: 0,
	};
}

/**
 * The result of a run that cannot compare its arms.
 *
 * The run applies no threshold and it reports no adoption.
 */
function inconclusiveResult(
	reason: string,
	pilot: {
		status: string;
		reason?: string;
		facts: unknown[];
		timings: { extractionMs: number };
		diagnostics: unknown[];
	},
	answerer: string,
	questions: CorpusQuestion[],
): EvaluationResult {
	return {
		raw: emptyArm("raw"),
		facts: emptyArm("facts"),
		threshold: {
			requiredGain: 3,
			gain: 0,
			unsupportedOk: true,
			falseAnswersOk: true,
			passed: false,
			inconclusive: [reason],
		},
		recommendation: "inconclusive",
		misses: [],
		extraction: {
			status: pilot.status,
			reason: pilot.reason,
			durationMs: pilot.timings.extractionMs,
			facts: pilot.facts.length,
			diagnostics: pilot.diagnostics.length,
		},
		answerer,
		systemPrompt: ANSWER_SYSTEM_PROMPT,
		questions,
	};
}

/**
 * The recommendation of a run.
 *
 * A run that cannot compare its arms is inconclusive: it applies no
 * threshold and it never reports an adoption.
 */
function recommend(
	inconclusive: string[],
	passed: boolean,
): "adopt" | "keep_experimental" | "inconclusive" {
	if (inconclusive.length > 0) return "inconclusive";
	return passed ? "adopt" : "keep_experimental";
}

/** Run the evaluation of the pilot. */
export async function runEvaluation(
	options: EvaluationOptions,
): Promise<EvaluationResult> {
	const corpus = loadCorpus(options.corpusRoot);
	const maximumTokens = options.maximumTokens ?? 8_000;
	const repetitions = Math.max(1, options.repetitions ?? 3);
	const answerer = options.answerer ?? extractiveAnswer;

	const pilot = await runPilot({
		cliPath: options.cliPath,
		corpusRoot: options.corpusRoot,
		revision: options.revision,
		maximumTokens,
		statePath: options.statePath,
	});

	// A run without an extraction cannot compare its arms. The answerer is
	// not called at all: the run stops before the first question, so a
	// broken extractor costs no call of the model.
	if (pilot.status !== "ok") {
		const reason = `the extraction was unavailable: ${pilot.reason ?? "unknown reason"}`;
		return inconclusiveResult(
			reason,
			pilot,
			answerer === extractiveAnswer ? "extractive" : "model",
			corpus.questions,
		);
	}

	// Both arms receive the same source material: the documents of the
	// corpus and the rows of the exports that the extraction read. Only the
	// facts differ, so a difference between the arms is the value of the
	// extraction and not a difference of the files.
	const sources = [
		...chunkDocuments(corpus.documents),
		...chunkTables(selectInputs(corpus, options.revision)),
	];
	const factCandidates = mapFactsToCandidates(pilot.facts);

	const rawRun = await runArm(
		"raw",
		sources,
		corpus.questions,
		answerer,
		maximumTokens,
		corpus.root,
		repetitions,
	);
	const factsRun = await runArm(
		"facts",
		[...sources, ...factCandidates],
		corpus.questions,
		answerer,
		maximumTokens,
		corpus.root,
		repetitions,
	);
	const raw = rawRun.result;
	const facts = factsRun.result;

	const requiredGain = 3;
	const gain = facts.correctlyCited - raw.correctlyCited;
	const unsupportedOk = facts.unsupportedClaims <= raw.unsupportedClaims;
	const falseAnswersOk = facts.falseAnswers <= raw.falseAnswers;

	// The verdict needs an extraction. Without facts the two arms receive
	// the same context, and the difference between them would be the
	// variance of the model and not the value of the extraction. A run that
	// cannot compare the arms is inconclusive and applies no threshold.
	const inconclusive: string[] = [];
	if (pilot.status !== "ok") {
		inconclusive.push(
			`the extraction was unavailable: ${pilot.reason ?? "unknown reason"}`,
		);
	}
	if (factCandidates.length === 0) {
		inconclusive.push("no fact reached the treatment arm");
	}
	// The gate looks at the compiled contexts and not at the number of
	// candidates: a budget that compiles nothing leaves the prompts of the
	// treatment arm without a fact, and the difference between the arms
	// would be the variance of the model.
	if (!carriesGeneratedFact(factsRun.blocksByQuestion)) {
		inconclusive.push("no generated fact reached a prompt of the treatment arm");
	}
	const passed =
		inconclusive.length === 0 &&
		gain >= requiredGain &&
		unsupportedOk &&
		falseAnswersOk;

	return {
		raw,
		facts,
		threshold: {
			requiredGain,
			gain,
			unsupportedOk,
			falseAnswersOk,
			passed,
			inconclusive,
		},
		recommendation: recommend(inconclusive, passed),
		misses: classifyMisses(
			corpus.questions,
			raw,
			facts,
			factCandidates.map((candidate) => candidate.content).join("\n"),
			factsRun.blocksByQuestion,
		),
		extraction: {
			status: pilot.status,
			reason: pilot.reason,
			durationMs: pilot.timings.extractionMs,
			facts: pilot.facts.length,
			diagnostics: pilot.diagnostics.length,
		},
		answerer: answerer === extractiveAnswer ? "extractive" : "model",
		systemPrompt: ANSWER_SYSTEM_PROMPT,
		questions: corpus.questions,
	};
}
