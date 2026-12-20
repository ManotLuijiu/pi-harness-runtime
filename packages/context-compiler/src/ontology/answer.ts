/**
 * Ontology Pilot - Answering
 *
 * Both arms of the evaluation answer the same question with the same prompt
 * and the same model. The only difference is the context: the raw arm sees
 * the documents, the facts arm sees the documents and the extracted facts.
 */

/** One block of the context the answerer sees. */
export interface ContextBlock {
	/** The id of the block, e.g. `S1`. */
	id: string;
	/** The file the block comes from. */
	source: string;
	/** The text of the block. */
	content: string;
	/** The kind of the candidate the block came from. */
	kind: string;
	/** The trust of the candidate the block came from. */
	trust: string;
	/** The first line of the block in its file. */
	startLine?: number;
	/** The last line of the block in its file. */
	endLine?: number;
}

/** What the answerer gets. */
export interface AnswerRequest {
	question: string;
	blocks: ContextBlock[];
}

/** What the answerer returns. */
export interface AnswerResult {
	/** The answer of the model. */
	text: string;
	/** The ids of the blocks the answer cites. */
	citations: string[];
	/** The model that answered. */
	model: string;
	/** The number of model calls the answer took. */
	calls: number;
	/** The tokens the answer took. */
	inputTokens: number;
	outputTokens: number;
	/** What the answer cost, in dollars. */
	costUsd: number;
	/** How long the answer took. */
	durationMs: number;
}

/** An answerer. */
export type Answerer = (request: AnswerRequest) => Promise<AnswerResult>;

/** The system prompt of the pilot. It is the same for both arms. */
export const ANSWER_SYSTEM_PROMPT = [
	"You answer questions about an incident, component and runbook corpus.",
	"Answer only from the context blocks you are given.",
	"Name the ids of the blocks you used, so every claim can be checked.",
	"If the context does not contain the answer, say that it is not documented",
	"in the context and name the blocks you checked.",
].join(" ");

/** The instruction of the pilot. It is the same for both arms. */
export const ANSWER_INSTRUCTION = [
	"Answer in at most 80 words.",
	'Finish with a line "CITATIONS: S1, S3" that names the blocks you used.',
].join(" ");

/** Build the prompt of a question. */
export function buildPrompt(request: AnswerRequest): string {
	const blocks = request.blocks
		.map((block) => {
			const lines =
				block.startLine && block.endLine
					? ` lines ${block.startLine}-${block.endLine}`
					: "";
			return `[${block.id}] source=${block.source}${lines}\n${block.content}`;
		})
		.join("\n\n");

	return [
		"Context blocks:",
		blocks || "(no context)",
		"",
		`Question: ${request.question}`,
		ANSWER_INSTRUCTION,
	].join("\n\n");
}

/** Read the cited block ids out of an answer. */
export function parseCitations(text: string): string[] {
	const cited = new Set<string>();
	const line = text.match(/CITATIONS:\s*(.+)/i);
	if (line?.[1]) {
		for (const id of line[1].split(/[,\s]+/)) {
			const clean = id.trim().replace(/[[\]]/g, "");
			if (/^S\d+$/.test(clean)) cited.add(clean);
		}
	}
	for (const match of text.matchAll(/\[(S\d+)\]/g)) {
		if (match[1]) cited.add(match[1]);
	}
	return [...cited].sort();
}
