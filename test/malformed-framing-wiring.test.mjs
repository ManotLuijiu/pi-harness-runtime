/**
 * The wiring of the guard of a malformed provider framing.
 *
 * The behaviour of the guard is tested in its own suite: the detection, the
 * gate of the continuation and the state of the runs.
 *
 * This suite checks that the harness wires the guard the way the contract
 * asks:
 *
 * - the answer is examined when it ends, and a turn that failed is left to
 *   the failure path of the provider,
 * - the continuation is decided when the run settles, and not before,
 * - the continuation continues the request that runs, it is delivered as a
 *   followUp (the run is over when it is decided) and it is bounded,
 * - the repair of a stranded request is not held back by the scope guard,
 * - the repair never becomes work of the owner: it is a message of the
 *   harness, and the intake of the request skips it.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const indexSource = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
const guardSource = readFileSync(
	new URL("../harness/malformed-framing.ts", import.meta.url),
	"utf8",
);
const scopeSource = readFileSync(
	new URL("../harness/resume-scope.ts", import.meta.url),
	"utf8",
);

test("the harness imports the guard of the framing", () => {
	assert.match(
		indexSource,
		/import \{\s*MalformedFramingGuard,\s*MALFORMED_FRAMING_REASON,\s*MALFORMED_FRAMING_RESUME_PROMPT,\s*decideMalformedFramingRecovery,\s*detectMalformedFraming,\s*withoutStreamedInvocation,\s*\} from "\.\/harness\/malformed-framing\.ts";/,
		"the harness imports the guard of the framing",
	);
});

test("the answer is examined when it ends", () => {
	assert.match(
		indexSource,
		/pi\.on\("message_end",[\s\S]{0,6000}?noteMalformedFramingOfAnswer\(event\.message\)/,
		"the message end seam examines the answer",
	);
});

test("the answer that leaks an invocation is cleaned before it is rendered", () => {
	// The import of the sanitizer is not its use: the answer of the
	// provider has to be cleaned where it is shown, otherwise the
	// invocation of a tool is rendered as text of the assistant.
	assert.match(
		indexSource,
		/pi\.registerMarkdownTransformer\?\.\(\(markdown, context\) =>\s*context\.messageType === "assistant" \? withoutStreamedInvocation\(markdown\) : markdown/,
		"the rendering of an assistant message applies the sanitizer",
	);
	assert.match(
		indexSource,
		/const text = withoutStreamedInvocation\(part\.text\);/,
		"the text of a part of a stopped answer is cleaned as well",
	);
});

test("a turn that failed is left to the failure path of the provider", () => {
	assert.match(
		indexSource,
		/if \(carriesError\(message\)\) return;/,
		"the guard does not fire beside the recovery of a failed turn",
	);
});

test("an answer that called a tool is not a failure", () => {
	assert.match(
		indexSource,
		/hadToolCall: carriesToolCall\(message\),/,
		"the guard reads whether the answer called a tool",
	);
});

test("the continuation is decided when the run settles", () => {
	assert.match(
		indexSource,
		/pi\.on\("agent_settled",[\s\S]{0,4000}?malformedFramingGuard\.takeState\(\)/,
		"the settled seam takes the state of the run",
	);
	assert.match(
		indexSource,
		/pi\.on\("agent_settled",[\s\S]{0,4000}?decideMalformedFramingRecovery\(\{/,
		"the settled seam decides the continuation",
	);
});

test("the stop of the human is never overridden", () => {
	assert.match(
		indexSource,
		/abortedByHuman =[\s\S]{0,300}?event\.aborted === true/,
		"the settled seam reads the stop of the human",
	);
	assert.match(
		guardSource,
		/if \(input\.abortedByHuman\) \{[\s\S]{0,200}?action: "skip"/,
		"the gate refuses the continuation when the human stopped the run",
	);
});

test("the continuation continues the request that runs", () => {
	assert.match(
		indexSource,
		/queueAutoResume\(\s*MALFORMED_FRAMING_REASON,\s*MALFORMED_FRAMING_RESUME_PROMPT,\s*"followUp",\s*\{[\s\S]{0,300}?scope: "request",/,
		"the continuation is delivered as a followUp with the scope of the request",
	);
});

test("one continuation is claimed per run", () => {
	assert.match(
		indexSource,
		/malformedFramingGuard\.claimRecovery\(state\.requestGeneration\)/,
		"the run claims its continuation",
	);
	assert.match(
		indexSource,
		/malformedFramingGuard\.resetRun\(\);/,
		"a new request starts with a clean guard",
	);
});

test("the budget of the continuations belongs to the request", () => {
	assert.match(
		guardSource,
		/export const MALFORMED_FRAMING_MAX_RECOVERIES = 2;/,
		"the number of the continuations of a request is bounded",
	);
	assert.match(
		guardSource,
		/claimRecovery\(requestGeneration: number\): boolean \{[\s\S]{0,400}?this\.recoveries\.set\(/,
		"the budget is counted per request",
	);
});

test("the repair is not held back by the scope guard", () => {
	assert.match(
		scopeSource,
		/import \{ MALFORMED_FRAMING_REASON \} from "\.\/malformed-framing\.ts";/,
		"the scope guard knows the reason of the repair",
	);
	assert.match(
		scopeSource,
		/if \(input\.work === "pending"\) \{[\s\S]{0,600}?input\.reason === MALFORMED_FRAMING_REASON[\s\S]{0,400}?action: "continue"/,
		"the review that the workflow has not materialized does not hold the repair back",
	);
	assert.match(
		scopeSource,
		/if \(input\.work === "complete"\) \{[\s\S]{0,300}?action: "suppress"/,
		"a request whose work is done is not reopened by the repair",
	);
});

test("the mark carries the generation of the run that carried the framing", () => {
	assert.match(
		indexSource,
		/pi\.on\("agent_start",[\s\S]{0,600}?malformedFramingGeneration = requestScopeTracker\.generation;/,
		"the seam of the run records the generation of the request that runs",
	);
	assert.match(
		indexSource,
		/requestGeneration: malformedFramingGeneration,/,
		"the mark carries the generation of its own run",
	);
	assert.doesNotMatch(
		indexSource,
		/malformedFramingGuard\.mark\(\{[\s\S]{0,200}?requestGeneration: requestScopeTracker\.generation,/,
		"the mark does not take the generation of the moment of the mark",
	);
});

test("the stop of a marked run survives the start of the next run", () => {
	assert.match(
		indexSource,
		/!state\.stoppedByStream &&/,
		"the settlement reads the stop of the run that was marked",
	);
	assert.match(
		guardSource,
		/if \(this\.live\) this\.live\.stoppedByStream = true;/,
		"the stop of the run belongs to the mark that the run left",
	);
	assert.match(
		guardSource,
		/stoppedMarkedRun\(\): boolean \{[\s\S]{0,120}?this\.live\?\.stoppedByStream === true/,
		"the guard knows that it stopped the run that it marked",
	);
});

test("a truncated answer belongs to the failure path of the provider", () => {
	assert.match(
		indexSource,
		/stopReason === "length" \|\| stopReason === "error"/,
		"the failed turn reads the stop reason of the message",
	);
});

test("a continuation that was not sent releases the claim of the run", () => {
	assert.match(
		indexSource,
		/malformedFramingGuard\.releaseRecovery\(state\.requestGeneration\)/,
		"the claim of the run is released when the dispatch refused",
	);
	assert.match(
		indexSource,
		/dispatched\.kind === "failed"/,
		"a failed dispatch is reported to the human",
	);
	assert.match(
		guardSource,
		/releaseRecovery\(requestGeneration: number\): void \{/,
		"the guard releases the claim of a continuation that did not leave",
	);
});

test("the repair never becomes work of the owner", () => {
	assert.match(
		indexSource,
		/if \(msg\.customType\?\.startsWith\("harness:"\)\) \{/,
		"the intake of the request skips the messages of the harness",
	);
	assert.match(
		guardSource,
		/Never copy the frame of the provider into the work/,
		"the repair asks the agent to keep the frame out of the work",
	);
});
