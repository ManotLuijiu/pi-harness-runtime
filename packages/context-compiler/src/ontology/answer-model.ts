/**
 * Ontology Pilot - Model answerer
 *
 * The answer model of the pilot. Both arms use the same model, the same
 * prompt and the same settings, so the only difference between them is the
 * context.
 *
 * The credential never leaves the machine: it is read from the key file or
 * from the agent store, and it is never written into an artifact.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import {
	ANSWER_SYSTEM_PROMPT,
	buildPrompt,
	parseCitations,
	type AnswerRequest,
	type AnswerResult,
	type ContextBlock,
} from "./answer.js";

/** The settings of the answer model. */
export interface ModelSettings {
	/** The base URL of the Anthropic-compatible endpoint. */
	baseUrl: string;
	/** The model that answers. */
	model: string;
	/** The largest number of tokens of an answer. */
	maxTokens: number;
	/** The temperature of the answer. */
	temperature: number;
	/** The price of an input token, in dollars. */
	inputCostPerToken: number;
	/** The price of an output token, in dollars. */
	outputCostPerToken: number;
}

/** The default settings of the pilot. */
export const DEFAULT_MODEL_SETTINGS: ModelSettings = {
	baseUrl: "https://api.minimax.io/anthropic",
	model: "MiniMax-M2.7",
	// The model thinks before it answers, and the thinking counts against the
	// budget: a budget that is too small returns a thinking block without an
	// answer.
	maxTokens: 2048,
	temperature: 0,
	inputCostPerToken: 0.3 / 1_000_000,
	outputCostPerToken: 1.2 / 1_000_000,
};

/**
 * Read the API key of the answer model.
 *
 * The key file of the harness comes first, the agent store is the fallback.
 */
export function readModelKey(): string | undefined {
	const keyFile = join(
		process.env.PI_ONTOLOGY_PILOT_KEY_FILE ??
			join(homedir(), ".pi-harness-runtime/keys/minimax-api-key.txt"),
	);
	if (existsSync(keyFile)) {
		const key = readFileSync(keyFile, "utf8").trim();
		if (key.length > 0) return key;
	}

	const store = join(homedir(), ".pi/agent/auth.json");
	if (existsSync(store)) {
		try {
			const parsed = JSON.parse(readFileSync(store, "utf8")) as Record<
				string,
				{ key?: string } | undefined
			>;
			const key = parsed.minimax?.key;
			if (typeof key === "string" && key.length > 0) return key;
		} catch {
			return undefined;
		}
	}
	return undefined;
}

/** One answer of the model. */
async function callModel(
	request: AnswerRequest,
	settings: ModelSettings,
	key: string,
): Promise<{ text: string; inputTokens: number; outputTokens: number }> {
	const response = await fetch(`${settings.baseUrl}/v1/messages`, {
		method: "POST",
		headers: {
			"x-api-key": key,
			"anthropic-version": "2023-06-01",
			"content-type": "application/json",
		},
		body: JSON.stringify({
			model: settings.model,
			max_tokens: settings.maxTokens,
			temperature: settings.temperature,
			system: ANSWER_SYSTEM_PROMPT,
			messages: [{ role: "user", content: buildPrompt(request) }],
		}),
	});

	if (!response.ok) {
		const detail = await response.text();
		throw new Error(
			`the answer model answered ${response.status}: ${detail.slice(0, 200)}`,
		);
	}

	const parsed = (await response.json()) as {
		content?: Array<{ type?: string; text?: string }>;
		usage?: { input_tokens?: number; output_tokens?: number };
	};
	const text = (parsed.content ?? [])
		.filter((block) => block.type === "text" || typeof block.text === "string")
		.map((block) => block.text ?? "")
		.join("\n")
		.trim();

	return {
		text,
		inputTokens: parsed.usage?.input_tokens ?? 0,
		outputTokens: parsed.usage?.output_tokens ?? 0,
	};
}

/** The largest block of context that the model receives, in characters. */
export const MAX_BLOCK_CHARACTERS = 64 * 1024;

/** The largest context that the model receives, in characters. */
export const MAX_CONTEXT_CHARACTERS = 1024 * 1024;

/**
 * Check the context before it leaves the machine.
 *
 * The loader of the corpus already keeps the corpus inside its root, and the
 * hosted model must not receive more than the declared limits.
 */
export function checkContext(blocks: ContextBlock[]): void {
	let total = 0;
	for (const block of blocks) {
		if (block.content.length > MAX_BLOCK_CHARACTERS) {
			throw new Error(
				`the context block ${block.id} is bigger than the limit of ${MAX_BLOCK_CHARACTERS} characters`,
			);
		}
		total += block.content.length;
	}
	if (total > MAX_CONTEXT_CHARACTERS) {
		throw new Error(
			`the context is bigger than the limit of ${MAX_CONTEXT_CHARACTERS} characters`,
		);
	}
}

/**
 * Build an answerer that calls the model.
 *
 * The caller gets the same model, the same prompt and the same settings in
 * both arms.
 */
export function modelAnswerer(
	settings: ModelSettings = DEFAULT_MODEL_SETTINGS,
): (request: AnswerRequest) => Promise<AnswerResult> {
	return async (request: AnswerRequest) => {
		const key = readModelKey();
		if (!key) {
			throw new Error(
				"no API key for the answer model: set PI_ONTOLOGY_PILOT_KEY_FILE or log in to the agent store",
			);
		}
		checkContext(request.blocks);
		const startedAt = Date.now();
		let answer = await callModel(request, settings, key);
		if (answer.text.length === 0) {
				// The answer was cut off by the budget of the model: it thought, the
				// thinking used the budget and no answer was left. One retry with a
				// bigger budget, then the run fails loudly.
				answer = await callModel(request, {
						...settings,
						maxTokens: settings.maxTokens * 2,
				}, key);
				if (answer.text.length === 0) {
						throw new Error(
								"the answer model returned no answer text; the budget of the model is too small",
						);
				}
		}
		return {
			text: answer.text,
			citations: parseCitations(answer.text),
			model: settings.model,
			calls: 1,
			inputTokens: answer.inputTokens,
			outputTokens: answer.outputTokens,
			costUsd:
				answer.inputTokens * settings.inputCostPerToken +
				answer.outputTokens * settings.outputCostPerToken,
			durationMs: Date.now() - startedAt,
		};
	};
}
