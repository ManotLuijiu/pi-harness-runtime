import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { EXPLORATION_CHECKPOINT_TOOL } from "./exploration-checkpoint-tool.ts";
import { BD_HANDOFF_TODO_TOOL } from "./bd-handoff-todo-tool.ts";
import {
	decideTodoReminder,
	type TodoReminderTodo,
} from "./todo-reminder.ts";
import type { ResumeWorkState } from "./resume-scope.ts";

/**
 * The reminder that keeps the work of a request durable.
 *
 * The text asks; it does not instruct. It names the tool of the
 * checkpoint and the rule that a finding is only saved when the tool
 * says so.
 */
export const TASK_MEMORY_REMINDER = [
	"[harness:task-memory-reminder] Keep this request's work and findings durable.",
	"Before more exploration, use exploration_checkpoint to record findings with file locations, rejected hypotheses, open questions and the next action. Put essential evidence and continuation notes in the relevant todo descriptions too, so compaction does not force you to repeat completed exploration. Reuse saved findings; recheck files only when they changed or a specific question requires it.",
	"Give every todo you create its own completion condition in the metadata key completionCondition: the check that decides it. An item without that condition has no acceptance, so nobody can tell when it is done.",
	"If either tool is unavailable, state that limitation instead of claiming that tasks or findings were saved. This reminder does not authorize new work, clear a pause or answer a pending approval.",
].join("\n");

type ReminderReason = "request-start" | "periodic" | "context-pressure" | "recovery";

/** The tool that holds the task list of the session. */
const TODO_TOOL = "todo";

/**
 * The actions of the task list that write the list.
 *
 * A read of the list is not a capture: it changes nothing.
 */
const CAPTURE_ACTIONS = new Set(["create", "update", "delete"]);

/**
 * The actions of the task list that record the work of the request.
 *
 * A removed task records nothing, so a removal does not silence the
 * nudge about the missing task.
 */
const RECORD_ACTIONS = new Set(["create", "update"]);

/**
 * The action of a call of the task list.
 */
function taskListAction(args: unknown): string {
	const action = (args as { action?: unknown } | undefined)?.action;
	return typeof action === "string" ? action : "";
}

/**
 * The details of the result of a call.
 */
function resultDetails(result: unknown): Record<string, unknown> | undefined {
	const details = (result as { details?: unknown } | undefined)?.details;
	if (!details || typeof details !== "object") return undefined;
	return details as Record<string, unknown>;
}

/**
 * Did the tool of the checkpoint record the findings?
 *
 * The tool answers with the evidence in its details: a call that says
 * `recorded: false` recorded nothing, however it ended. A call without
 * that evidence is not a capture either - the counters of the activity
 * must never rest on an assumption.
 */
function checkpointRecorded(result: unknown): boolean {
	return resultDetails(result)?.recorded === true;
}

/**
 * Did the call of the task list succeed?
 *
 * The list reports a failure in the details of its answer, and a failed
 * write changes nothing: the counters of the activity stay where they
 * are.
 */
function taskWriteSucceeded(result: unknown): boolean {
	const details = resultDetails(result);
	const error = details?.error;
	if (typeof error === "string" && error.length > 0) return false;
	return true;
}

/**
 * Is this call a capture of the work?
 *
 * A saved checkpoint and a written task are captures. The counters of
 * the activity reset after a capture, so an agent that is already
 * recording its work is not nagged about it.
 */
function isCapture(
	toolName: string,
	args: unknown,
	result: unknown,
): boolean {
	if (toolName === EXPLORATION_CHECKPOINT_TOOL) return checkpointRecorded(result);
	// The tool of the handoff records the work of the handoff in the same
	// list, so it is a capture like the plain tool of the list.
	if (toolName === BD_HANDOFF_TODO_TOOL) return handoffTodoRecorded(result);
	if (toolName !== TODO_TOOL) return false;
	if (!taskWriteSucceeded(result)) return false;
	return CAPTURE_ACTIONS.has(taskListAction(args));
}

/**
 * Does this call record the work of the request in the task list?
 */
function recordsWork(
	toolName: string,
	args: unknown,
	result: unknown,
): boolean {
	if (toolName === BD_HANDOFF_TODO_TOOL) return handoffTodoRecorded(result);
	if (toolName !== TODO_TOOL) return false;
	if (!taskWriteSucceeded(result)) return false;
	return RECORD_ACTIONS.has(taskListAction(args));
}

/**
 * Did the tool of the handoff record a todo?
 *
 * The tool of the handoff says what it did: it names the id of the todo it
 * wrote, and it refuses to say so when it cannot prove it.
 */
function handoffTodoRecorded(result: unknown): boolean {
	const details = resultDetails(result);
	return details?.recorded === true;
}

/** Counts work, never wall-clock time: an idle session cannot trigger a turn. */
export class TaskMemoryReminder {
	/**
	 * The clock of the reminder.
	 *
	 * The reminder counts work, not seconds. The clock only decides how
	 * far two nudges about the task list stay apart, and a test can
	 * replace it.
	 */
	private readonly clock: () => number;

	constructor(clock: () => number = Date.now) {
		this.clock = clock;
	}

	private scope: string | undefined;
	/** The generation of the request that the reminder belongs to. */
	private generation = "";
	private turns = 0;
	private tools = 0;
	private pressureTier = 0;
	private recoveryPending = false;
	private stopped = false;
	/** When the last nudge about the task list went out. */
	private lastTodoNudgeAt = 0;
	/** The fingerprint of the steps that the last nudge named. */
	private lastTodoNudgeFingerprint = "";
	/** The turns of the request since the last nudge about the task list. */
	private todoTurns = 0;
	/** The tools of the request since the last nudge about the task list. */
	private todoTools = 0;

	reset(): void {
		this.scope = undefined;
		this.generation = "";
		this.turns = 0;
		this.tools = 0;
		this.pressureTier = 0;
		this.recoveryPending = false;
		this.stopped = false;
		this.lastTodoNudgeAt = 0;
		this.lastTodoNudgeFingerprint = "";
		this.todoTurns = 0;
		this.todoTools = 0;
	}

	stop(): void { this.stopped = true; }
	turnEnded(): void {
		if (this.stopped) return;
		this.turns += 1;
		this.todoTurns += 1;
	}
	toolEnded(): void {
		if (this.stopped) return;
		this.tools += 1;
		this.todoTools += 1;
	}

	/**
	 * The findings of the exploration were saved.
	 *
	 * The counters of the activity start again: an agent that records
	 * its findings does not need a reminder about the work it just
	 * recorded. Only an observed capture resets them - a failed write
	 * and a mere invocation leave them alone.
	 */
	captured(): void {
		if (this.stopped) return;
		this.turns = 0;
		this.tools = 0;
	}

	/**
	 * The work of the request was written to the task list.
	 *
	 * The counters of the nudge about the task list start again, and
	 * only they: a saved finding says nothing about the task list.
	 */
	taskCaptured(): void {
		if (this.stopped) return;
		this.todoTurns = 0;
		this.todoTools = 0;
	}

	/**
	 * Is this still the request that the reminder belongs to?
	 *
	 * The read of the task list is asynchronous: the session can end,
	 * and another request can begin, while the list is read. A reminder
	 * that arrives afterwards belongs to a moment that has passed.
	 *
	 * The generation decides, not the scope that the reminder remembers:
	 * the reminder only learns of the new request when it is asked again,
	 * and a reminder that waits for that answer would answer a question
	 * that is already old.
	 */
	isCurrentRequest(generation: string): boolean {
		return !this.stopped && this.generation === generation;
	}

	/**
	 * Is the nudge about the task list due?
	 *
	 * The nudge counts its own activity: an agent that saves findings
	 * but never writes a task keeps the nudge alive, and an agent that
	 * writes its tasks does not hear about it again.
	 *
	 * The counters of the reminder do not matter here. A saved finding
	 * must never silence the nudge: the finding and the task are two
	 * different records, and an agent that records only the first one
	 * still loses its work when the context window fills.
	 */
	todoDue(occasion?: string): boolean {
		if (this.stopped) return false;
		if (occasion === "request-start" || occasion === "recovery") return true;
		return this.todoTurns >= 8 || this.todoTools >= 12;
	}
	recover(): void {
		if (this.stopped) return;
		this.recoveryPending = true;
		this.pressureTier = 0;
	}

	/**
	 * The nudge that asks the agent to record its work in the task list.
	 *
	 * The nudge is occasional: it rides along with an occasion of the
	 * reminder, it only goes out when the task list does not hold the
	 * work, and a pause has passed since the last one. A session that
	 * already tracks its work is never nudged about it.
	 *
	 * @param todos The todos of the session. `undefined` means that the
	 * list cannot be read, and then no nudge goes out: an agent that
	 * cannot add a task cannot act on the nudge.
	 */
	todoNudge(
		todos: TodoReminderTodo[] | undefined,
		occasion: string,
		requiredSteps?: string[],
		requestText?: string,
		todoToolName?: string,
	): string | undefined {
		if (this.stopped) return undefined;
		if (!this.todoDue(occasion)) return undefined;
		const decision = decideTodoReminder({
			todos,
			occasion,
			requiredSteps,
			requestText,
			todoToolName,
			lastReminderAt: this.lastTodoNudgeAt || undefined,
			lastReminderFingerprint: this.lastTodoNudgeFingerprint || undefined,
			now: this.clock(),
		});
		if (!decision.remind || !decision.text) return undefined;
		this.lastTodoNudgeAt = this.clock();
		this.lastTodoNudgeFingerprint = decision.fingerprint ?? "";
		this.todoTurns = 0;
		this.todoTools = 0;
		return decision.text;
	}

	next(scope: string, usage?: { tokens: number | null; contextWindow: number }, generation?: string): ReminderReason | undefined {
		if (this.stopped) return undefined;
		const newScope = scope !== this.scope;
		if (generation !== undefined) this.generation = generation;
		if (newScope) {
			// A recovered checkpoint of the old request is not the new request's memory.
			if (this.scope !== undefined) this.recoveryPending = false;
			this.scope = scope;
			this.turns = 0;
			this.tools = 0;
			this.todoTurns = 0;
			this.todoTools = 0;
			// The pause of the nudge belongs to the request that it went
			// out for. A new request has not heard anything yet, so it
			// must not wait for a pause that is not its own.
			this.lastTodoNudgeAt = 0;
			// The fingerprint of the nudge belongs to the request as
			// well: the same step of another request is another reminder,
			// and a reminder that went out for the old request must not
			// silence it.
			this.lastTodoNudgeFingerprint = "";
			this.pressureTier = 0;
		}
		const ratio = usage && typeof usage.tokens === "number" && Number.isFinite(usage.tokens) &&
			Number.isFinite(usage.contextWindow) && usage.contextWindow > 0
			? usage.tokens / usage.contextWindow : 0;
		const tier = ratio >= 0.9 ? 2 : ratio >= 0.75 ? 1 : 0;
		const reason = this.recoveryPending ? "recovery" : newScope ? "request-start" :
			tier > this.pressureTier ? "context-pressure" : this.turns >= 8 || this.tools >= 12 ? "periodic" : undefined;
		if (!reason) return undefined;
		this.recoveryPending = false;
		this.turns = 0;
		this.tools = 0;
		this.pressureTier = Math.max(this.pressureTier, tier);
		return reason;
	}
}

/**
 * The nudge that asks the agent to record its work in the task list.
 *
 * It rides along with an occasion of the reminder, and it only goes out
 * when the task list of the session does not hold the work of the
 * request. A session that already tracks its work is never nudged about
 * it.
 */
async function todoNudgeText(
	reminder: TaskMemoryReminder,
	todoList: ((ctx: unknown) => Promise<TodoReminderTodo[] | undefined>) | undefined,
	ctx: unknown,
	occasion: string,
	requiredSteps?: string[],
	requestText?: string,
	todoInstruction?: string,
	todoToolName?: string,
	current?: () => boolean,
): Promise<string> {
	if (!todoList) return "";
	try {
		const todos = await todoList(ctx);
		// The list was read asynchronously: the request may have ended,
		// and another request may have begun, while it was read. The
		// bookkeeping of the shared state of the reminder belongs to the
		// request that is running, so a request that ended does not
		// silence the nudge of the request that replaced it.
		if (current && !current()) return "";
		const nudge =
			reminder.todoNudge(
				todos,
				occasion,
				requiredSteps,
				requestText,
				todoToolName,
			) ?? "";
		const instruction = todoInstruction?.trim() ?? "";
		if (instruction.length === 0) return nudge;
		return nudge ? `${nudge}\n${instruction}` : instruction;
	} catch {
		return "";
	}
}

/**
 * The state of the work of the request, when it can be read.
 *
 * A state that cannot be read is not a completion: the uncertainty
 * is preserved, so the caller keeps what it keeps for an unknown
 * state.
 */
async function workStateOf(
	workState?: () => Promise<ResumeWorkState> | undefined,
): Promise<ResumeWorkState> {
	if (!workState) return "unknown";
	try { return (await workState()) ?? "unknown"; }
	catch { return "unknown"; }
}

/** Append only to an already scheduled model call; never send a synthetic user prompt. */
export function registerTaskMemoryReminders(pi: ExtensionAPI, options: {
	requestGeneration(): string;
	recoveryText(): string | undefined;
	/**
	 * The state of the work of the request.
	 *
	 * The recovery of a compaction replays the saved continuation of
	 * the request. When the work of the request is complete, that
	 * continuation describes work that is done, and replaying it sends
	 * the agent back into finished work. An unknown state is not a
	 * completion: the uncertainty is preserved and the replay goes on.
	 */
	workState?(): Promise<ResumeWorkState>;
	/**
	 * The todos of the session.
	 *
	 * `undefined` means that the list cannot be read, and then the nudge
	 * about the task list stays away.
	 */
	todoList?(ctx: unknown): Promise<TodoReminderTodo[] | undefined>;
	/**
	 * The steps of the request that is running.
	 *
	 * The steps are the work the request names. When they are known, the
	 * task list is reconciled with them, so one item of the list does not
	 * silence the reminder about the steps that have no item.
	 */
	requestSteps?(): string[];
	/**
	 * The request that is running.
	 *
	 * The text of the request is what the reminder names, so the agent
	 * knows which work the items belong to.
	 */
	requestText?(): string | undefined;
	/**
	 * The way to record the work of a handoff.
	 *
	 * A handoff of the issue tracker is recorded with the tool of the
	 * handoff, so the item names the issue it belongs to. The instruction
	 * is empty when the session received no handoff.
	 */
	todoInstruction?(): string | undefined;
	/**
	 * The name of the tool that records the work.
	 *
	 * The nudge names one tool. The tool of the handoff when the work of a
	 * handoff was not recorded yet, and the plain tool of the task list
	 * otherwise.
	 */
	todoToolName?(): string | undefined;
	/** The clock of the reminder. */
	now?(): number;
}): void {
	const reminder = new TaskMemoryReminder(options.now ?? Date.now);
	pi.on("session_start", (event) => {
		reminder.reset();
		if (event.reason === "resume" || event.reason === "reload" || event.reason === "fork") reminder.recover();
	});
	pi.on("session_shutdown", () => reminder.stop());
	pi.on("session_compact", () => reminder.recover());
	pi.on("turn_end", () => reminder.turnEnded());
	// The arguments of a call arrive with its start, and its result with
	// its end. A capture is only a capture when the write succeeded.
	const calls = new Map<string, { toolName: string; args: unknown }>();
	pi.on("tool_execution_start", (event) => {
		const toolEvent = event as { toolCallId?: string; toolName?: string; args?: unknown };
		calls.set(String(toolEvent.toolCallId ?? ""), {
			toolName: String(toolEvent.toolName ?? ""),
			args: toolEvent.args,
		});
	});
	pi.on("tool_execution_end", (event) => {
		const toolEvent = event as {
			toolCallId?: string;
			toolName?: string;
			isError?: boolean;
			result?: unknown;
		};
		if (toolEvent.isError) return;
		reminder.toolEnded();
		const call = calls.get(String(toolEvent.toolCallId ?? ""));
		const toolName = String(toolEvent.toolName ?? call?.toolName ?? "");
		if (isCapture(toolName, call?.args, toolEvent.result)) {
			reminder.captured();
			if (recordsWork(toolName, call?.args, toolEvent.result)) {
				reminder.taskCaptured();
			}
		}
		calls.delete(String(toolEvent.toolCallId ?? ""));
	});
	pi.on("context", async (event, ctx) => {
		if (ctx.signal?.aborted) return undefined;
		// The generation names the request. The list is read afterwards, so
		// the generation is read again when the answer arrives: a request
		// that began in between owns the work now.
		const generation = options.requestGeneration();
		const scope = `${ctx.sessionManager.getSessionId()}:${generation}`;
		const reason = reminder.next(scope, ctx.getContextUsage(), generation);
		// The nudge about the task list has a cadence of its own. It does
		// not wait for the reminder: a session that saves findings every
		// few turns would otherwise never hear about the missing task.
		const nudgeDue = reminder.todoDue(reason);
		if (!reason && !nudgeDue) return undefined;
		let recovery = "";
		if (reason === "recovery") {
			let saved = "";
			try { saved = options.recoveryText()?.slice(0, 3000) ?? ""; }
			catch { saved = "The saved exploration checkpoint is unavailable; do not assume it was restored."; }
			// The saved continuation of a finished request describes work
			// that is done. Replaying it would send the agent back into
			// that work, so the continuation goes away when the work of
			// the request is complete. An unknown state is not a
			// completion: the uncertainty is preserved and the replay
			// goes on.
			//
			// The accessor is called as a method of the options: it may
			// read the state of the object that owns it, and a call
			// without the receiver turns the state of the work into an
			// error, and an error is not a completion.
			if (saved && await workStateOf(() => options.workState?.()) !== "complete") recovery = saved;
		}
		// The state of the work was read asynchronously. The request may
		// have ended, and another request may have begun, while it was
		// read: the inputs of the nudge belong to the request that is
		// running, not to the one that ended.
		const current = () =>
			reminder.isCurrentRequest(generation) &&
			options.requestGeneration() === generation;
		if (!current()) return undefined;
		const nudge = nudgeDue
			? await todoNudgeText(
					reminder,
					options.todoList,
					ctx,
					reason ?? "periodic",
					options.requestSteps?.(),
					options.requestText?.(),
					options.todoInstruction?.(),
					options.todoToolName?.(),
					current,
				)
			: "";
		// The read was asynchronous. The session may have ended, and
		// another request may have begun, while the list was read: a
		// reminder that arrives now belongs to a moment that has passed.
		if (!reminder.isCurrentRequest(generation)) return undefined;
		if (options.requestGeneration() !== generation) return undefined;
		if (!reason && !nudge) return undefined;
		const parts: string[] = [];
		if (reason) parts.push(TASK_MEMORY_REMINDER);
		if (nudge) parts.push(nudge);
		if (recovery) parts.push(recovery);
		return {
			messages: [...event.messages, {
				role: "custom" as const,
				customType: "harness:task-memory-reminder",
				display: false,
				content: `${parts.join("\n\n")}\nReason: ${reason ?? "the work of the request is not in the task list"}.`,
				timestamp: Date.now(),
			}],
		};
	});
}
