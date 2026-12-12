/**
 * The answer of a local model provider.
 *
 * The acceptances of the repository talk to a local service that speaks the
 * Anthropic messages API, so the quota of the owner of the machine is never
 * touched. The shape of the answer is the same for every provider of the
 * acceptances, so it lives here and every provider writes its own script.
 */

import type { ServerResponse } from "node:http";

/** The tool call of an answer. */
export interface ProviderToolCall {
	id: string;
	name: string;
	input: Record<string, unknown>;
}

/**
 * Write one answer of a local provider in the shape of the Anthropic
 * messages API.
 *
 * The answer is either a tool call or a text: the events of a message, the
 * block of the content and the end of the turn.
 */
export function writeAnthropicMessage(
	res: ServerResponse,
	answer: { tool: ProviderToolCall | null; text?: string },
): void {
	const tool = answer.tool;
	const text = answer.text;
	const content = tool
		? [{ type: "tool_use", id: tool.id, name: tool.name, input: tool.input }]
		: [{ type: "text", text: text ?? "" }];
	const message = {
		id: "msg_synthetic",
		type: "message",
		role: "assistant",
		model: "MiniMax-M2.7-local",
		content,
		stop_reason: tool ? "tool_use" : "end_turn",
		stop_sequence: null,
		usage: { input_tokens: 1, output_tokens: 1 },
	};
	res.writeHead(200, {
		"content-type": "text/event-stream",
		"cache-control": "no-cache",
		connection: "keep-alive",
	});
	const events = [
		{ type: "message_start", message: { ...message, content: [] } },
		tool
			? {
					type: "content_block_start",
					index: 0,
					content_block: {
						type: "tool_use",
						id: tool.id,
						name: tool.name,
						input: {},
					},
				}
			: {
					type: "content_block_start",
					index: 0,
					content_block: { type: "text", text: "" },
				},
		tool
			? {
					type: "content_block_delta",
					index: 0,
					delta: {
						type: "input_json_delta",
						partial_json: JSON.stringify(tool.input),
					},
				}
			: {
					type: "content_block_delta",
					index: 0,
					delta: { type: "text_delta", text: text ?? "" },
				},
		{ type: "content_block_stop", index: 0 },
		{
			type: "message_delta",
			delta: {
				stop_reason: tool ? "tool_use" : "end_turn",
				stop_sequence: null,
			},
			usage: { output_tokens: 1 },
		},
		{ type: "message_stop" },
	];
	for (const event of events) {
		res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
	}
	res.end();
}
