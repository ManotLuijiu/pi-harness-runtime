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
import { DeliveredRequestTracker } from "../harness/delivered-request.ts";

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
		/import \{\s*MalformedFramingGuard,\s*MALFORMED_FRAMING_REASON,\s*MALFORMED_FRAMING_RESUME_PROMPT,\s*decideMalformedFramingRecovery,\s*detectMalformedFraming,\s*withoutStreamedInvocation,\s*framingRequestMatches,\s*\} from "\.\/harness\/malformed-framing\.ts";/,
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
		/pi\.on\("agent_settled",[\s\S]{0,4000}?decideMalformedFramingRecovery\(recoveryFacts\(\)\)/,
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
		/pi\.on\("agent_start",[\s\S]{0,600}?malformedFramingGuard\.noteRunStart\(requestScopeTracker\.generation\);/,
		"the seam of the run records the generation of the request that runs",
	);
	assert.match(
		guardSource,
		/requestGeneration: input\.requestGeneration \?\? this\.requestGeneration,/,
		"the mark carries the generation of its own run",
	);
	assert.doesNotMatch(
		indexSource,
		/malformedFramingGuard\.mark\(\{[\s\S]{0,200}?requestGeneration: requestScopeTracker\.generation,/,
		"the mark does not take the generation of the moment of the mark",
	);
});

test("a queued user message of the run records the generation of its request", () => {
	// Pi drains a prompt of the human that was queued while the answer
	// arrived inside the run that goes, and no run of its own starts for
	// it: the seam of the run never sees it, so the delivery of the
	// message is the only place where the generation of the new request
	// can be learned.
	assert.match(
		indexSource,
		/pi\.on\("message_start",[\s\S]{0,1400}?event\.message\.role === "user"[\s\S]{0,600}?deliveredRequestTracker\.generationOf\([\s\S]{0,300}?malformedFramingGuard\.noteDeliveredUserMessage\(generation\)/,
		"the delivery of a queued message records the generation of the request that it started",
	);
	assert.match(
		guardSource,
		/noteDeliveredUserMessage\(requestGeneration: number\): void \{[\s\S]{0,200}?this\.requestGeneration = requestGeneration;/,
		"the guard follows the generation of the delivered message",
	);
});

test("the generation of a delivered message is the one of its own request", () => {
	// The newest accepted request is not the request that a delivered
	// message belongs to: two prompts can wait in the queue of Pi at the
	// same time, and the message that arrives first belongs to the
	// request that Pi delivered first.
	assert.match(
		indexSource,
		/function beginHumanRequest\(\): void \{[\s\S]{0,400}?deliveredRequestTracker\.accept\(requestScopeTracker\.generation\);/,
		"the helper that begins a request remembers the request that waits for its message",
	);
	assert.match(
		indexSource,
		/deliveredRequestTracker\.accept\(\s*requestScopeTracker\.generation,\s*event\.text \?\? "",\s*event\.streamingBehavior,\s*\);/,
		"the input of the human carries the words of its message and the queue it waits in",
	);
	assert.doesNotMatch(
		indexSource,
		/malformedFramingGuard\.noteDeliveredUserMessage\(\s*requestScopeTracker\.generation\s*[,\)]/,
		"the delivery does not take the generation of the newest request",
	);
});

test("a message without words claims the request that waits for it", () => {
	// A prompt that carries no words (a prompt with an image alone) is a
	// request like every other one: the delivery looks up the empty words
	// as well, so the request of that prompt is not lost.
	assert.match(
		indexSource,
		/const text = textBlocksOfMessage\(event\.message\) \?\? "";[\s\S]{0,400}?deliveredRequestTracker\.generationOf\(text\)/,
		"the delivery of a message without words looks up the empty words",
	);
});

test("the harness names the message that it queues", () => {
	// The harness knows the words of its own message before it queues it,
	// so the request that waits for that message takes them there: a
	// message of the harness never takes the message of a request of the
	// human.
	assert.match(
		indexSource,
		/deliveredRequestTracker\.noteQueuedMessage\(\s*harnessMessageText\(content\),\s*deliverAs === "followUp" \? "followUp" : "steer",\s*requestScopeTracker\.generation,\s*\)/,
		"the words of a message of the harness name the request that waits for them",
	);
	for (const seam of ["sendHarnessMessage", "sendHumanMessage"]) {
		assert.match(
			indexSource,
			new RegExp(
				`function ${seam}\\([\\s\\S]{0,800}?noteQueuedMessage\\(content, options\\?\\.deliverAs\\);`,
			),
			`the seam ${seam} names the message that it queues`,
		);
	}
});

test("the settlement compares the mark with the request that the run answers", () => {
	// A delivery that followed the framing took the run to another
	// request: the framing of the answer before that delivery is not the
	// framing of the answer now.
	assert.match(
		indexSource,
		/requestGeneration:\s*malformedFramingGuard\.currentRequestGeneration\(\),/,
		"the settlement reads the request that the run answers now",
	);
	assert.match(
		guardSource,
		/export function framingRequestMatches\([\s\S]{0,400}?answered: \{ requestGeneration: number \},[\s\S]{0,600}?marked\.requestGeneration === answered\.requestGeneration/,
		"the rule of the harness compares the request of the mark, the request of the session and the request of the run",
	);
	assert.match(
		indexSource,
		/pi\.on\("agent_settled",[\s\S]{0,4000}?requestMatches: framingRequestMatches\(\s*state,[\s\S]{0,600}?requestGeneration:\s*malformedFramingGuard\.currentRequestGeneration\(\),/,
		"the settlement compares the mark with the request that the run answers",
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

/**
 * The handler of the input, taken out of the source and run against the
 * real tracker. `pending` is what Pi reports while the input arrives.
 */
function inputSeam() {
	const start = indexSource.indexOf('pi.on("input", (event, ctx) => {');
	assert.notEqual(start, -1, "the handler of the input reads the context");
	const end = indexSource.indexOf("\n\t});", start);
	const body = indexSource.slice(indexSource.indexOf("{", start) + 1, end);
	const tracker = new DeliveredRequestTracker();
	const scope = { generation: 0, request: "a request" };
	const handler = new Function(
		"event",
		"ctx",
		"deps",
		`let humanPromptPending = false;
		const { deliveredRequestTracker, requestScopeTracker, beginHumanRequest,
			providerRecoveryRuntime, humanInputAnnouncesRun, messageProvenance,
			ownerIntentOf, isPureControlDirective, logToFile,
			sendHarnessMessage, pi } = deps;
		${body}`,
	);
	const deps = {
		deliveredRequestTracker: tracker,
		requestScopeTracker: scope,
		beginHumanRequest: () => {
			scope.generation++;
			tracker.accept(scope.generation);
		},
		providerRecoveryRuntime: undefined,
		humanInputAnnouncesRun: () => false,
		messageProvenance: { noteHuman: () => {} },
		ownerIntentOf: (text) => ({ text }),
		isPureControlDirective: (text) => text === "continue",
		logToFile: () => {},
		sendHarnessMessage: () => {},
		pi: {},
	};
	const input = (text, streamingBehavior, pending, source = "interactive") =>
		handler(
			{ text, streamingBehavior, source },
			{ hasPendingMessages: () => pending },
			deps,
		);
	return { tracker, input };
}

test("a message that Pi still holds keeps its request when the same words arrive again", () => {
	const { tracker, input } = inputSeam();
	input("the same words", "steer", false); // request 1
	input("the same words", "followUp", true); // request 2
	// Pi delivers the steering message first.
	assert.equal(tracker.generationOf("the same words"), 1);
	assert.equal(tracker.generationOf("the same words"), 2);
});

test("messages that Pi returned to the editor do not win the words that are sent again", () => {
	const { tracker, input } = inputSeam();
	input("first", "steer", false); // request 1
	input("second", "steer", true); // request 2
	// Pi cleared its queue. A directive fills it again and begins no
	// request, so only the directive sees the empty queue.
	input("continue", "steer", false);
	input("first", "steer", true); // request 3
	input("second", "steer", true); // request 4
	assert.equal(tracker.generationOf("first"), 3);
	assert.equal(tracker.generationOf("second"), 4);
});

test("a message of an extension reveals the cleared queue as well", () => {
	const { tracker, input } = inputSeam();
	input("first", "steer", false); // request 1
	input("a message of the harness", "steer", false, "extension");
	input("first", "steer", true); // request 2
	assert.equal(tracker.generationOf("first"), 2);
});

test("a prompt that is sent again after a cleared queue starts its own request", () => {
	const { tracker, input } = inputSeam();
	input("first", "steer", false); // request 1
	input("first", undefined, false); // request 2
	assert.equal(tracker.generationOf("first"), 2);
	assert.equal(tracker.generationOf("first"), undefined);
});

test("the settlement passes the request of the session under the name the matcher reads", () => {
	assert.match(
		indexSource,
		/framingRequestMatches\(\s*state,\s*\{\s*sessionId: activeSessionId,\s*requestGeneration: requestScopeTracker\.generation,/,
		"a wrong name compares against undefined and refuses every recovery",
	);
});

test("the settlement tells the gate who stopped the run and who paused the work", () => {
	assert.match(
		indexSource,
		/const recoveryFacts = \(\) => \(\{[\s\S]{0,1600}?stoppedByStream: state\.stoppedByStream,\s*pauseOwner: todoContinuationHandle\?\.pauseOwner\?\.\(\) \?\? null,/,
		"a pause without its owner is treated as a pause of the human",
	);
});

test("a decline that arrives while the work is read stops the continuation", () => {
	assert.match(
		indexSource,
		/refusalBeforeSend: \(\) => \{\s*const now = decideMalformedFramingRecovery\(\{\s*\.\.\.recoveryFacts\(\),/,
		"the recovery reads the pause and the question again",
	);
	const start = indexSource.indexOf("async function queueAutoResume(");
	const body = indexSource.slice(start, indexSource.indexOf("pi.sendMessage(", start));
	const check = body.indexOf("options.refusalBeforeSend?.()");
	assert.ok(check > 0, "the resume asks right before it is sent");
	assert.ok(
		!body.slice(check).includes("await "),
		"nothing can happen between the check and the send",
	);
});

test("words of a channel that are sent again withdraw their older copy", () => {
	assert.match(
		indexSource,
		/if \(queueIsEmpty && event\.source === "extension"\) \{\s*deliveredRequestTracker\.withdrawOlderCopies\(event\.text \?\? ""\);/,
	);
});
