/**
 * The events of the work of the agent.
 *
 * The owner decided on 2026-12-28: one event goes to one function, and
 * the function is the seam. Telegram is the first channel. Paperclip and
 * Hermes come later, and they read the same event: a channel shows the
 * event and sends an answer back, and no channel has a state of its own.
 *
 * Two rules hold for every channel:
 *
 * - A channel that fails does not stop the work. The event waits in a
 *   local file, and it goes out when the channel is back.
 * - Every message passes the filter of secrets. The summary of an event
 *   is plain words, and the filter removes what must not leave the
 *   machine.
 *
 * The event is a fact about the work, never a command: nothing here
 * pushes, releases or approves anything.
 */
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { redactText } from "../packages/logging/dist/index.js";

/**
 * The kinds of the events of the work.
 */
export type AgentEventKind =
	| "review-round"
	| "committed"
	| "pushed-unreviewed"
	| "parked"
	| "owner-question"
	| "decided-for-owner";

/**
 * One event of the work.
 */
export interface AgentEvent {
	/** The id of the event: unique, so a channel can ignore a repeated event. */
	id: string;
	/** The time of the event. */
	at: string;
	/** The project the event belongs to. */
	project: string;
	/** The todo the event belongs to, when it belongs to one. */
	todo?: string;
	/** The kind of the event. */
	kind: AgentEventKind;
	/** The summary of the event: plain words, no secrets. */
	summary: string;
	/** The round of the review, when the event is about a round. */
	round?: number;
	/** The commit of the event, when the event is about a commit. */
	commit?: string;
	/** Whether the event asks the owner for a decision. */
	needsOwner: boolean;
	/** The actions the owner may choose, when the event asks for one. */
	actions?: string[];
}

/**
 * A channel of the events.
 *
 * A channel shows the event. It returns nothing, and it never throws: a
 * channel that fails is a channel that is down, and the emitter keeps
 * the event for later.
 */
export type AgentEventChannel = (event: AgentEvent) => void | Promise<void>;

/**
 * What the emitter sends.
 *
 * The id, the time and the project are filled in by the emitter, and a
 * caller that knows them may name them itself.
 */
export type AgentEventInput = Omit<
	AgentEvent,
	"id" | "at" | "project"
> & {
	id?: string;
	at?: string;
	project?: string;
};

/**
 * The result of one send.
 */
export interface AgentEventResult {
	/** The event that was sent. */
	event: AgentEvent;
	/** How many channels took the event. */
	delivered: number;
	/** How many channels failed. */
	failed: number;
	/** Whether the event waits in the local file. */
	spooled: boolean;
}

/**
 * The options of the emitter.
 */
export interface AgentEventEmitterOptions {
	/** The project the events belong to. */
	project: string;
	/** The channels of the events. */
	channels?: readonly AgentEventChannel[];
	/**
	 * The file the events wait in.
	 *
	 * It is the local file of the plan: the events that no channel took
	 * are written there, and the work goes on.
	 */
	spoolPath?: string;
	/** The clock. */
	now?: () => number;
	/** The log of the harness. */
	log?: (message: string) => void;
}

/**
 * The emitter of the events of the work.
 */
export class AgentEventEmitter {
	private readonly project: string;
	private readonly channels: readonly AgentEventChannel[];
	private readonly spoolPath: string | undefined;
	private readonly now: () => number;
	private readonly log: (message: string) => void;

	constructor(options: AgentEventEmitterOptions) {
		this.project = options.project;
		this.channels = options.channels ?? [];
		this.spoolPath = options.spoolPath;
		this.now = options.now ?? Date.now;
		this.log = options.log ?? (() => undefined);
	}

	/**
	 * Send an event to the channels.
	 *
	 * A channel that fails does not stop the other channels, and the
	 * failure does not leave the work: the event waits in the local file
	 * when no channel took it.
	 *
	 * The rule holds for an emitter without a channel as well: the work
	 * of the agent throws no event away. A machine without a channel
	 * keeps the event in the local file, and the event goes out when a
	 * channel is there.
	 */
	async send(input: AgentEventInput): Promise<AgentEventResult> {
		const event = this.build(input);
		let delivered = 0;
		let failed = 0;
		for (const channel of this.channels) {
			try {
				await channel(event);
				delivered += 1;
			} catch (error) {
				failed += 1;
				this.log(
					`[agent-event] the channel of the event ${event.id} failed: ${
						error instanceof Error ? error.message : String(error)
					}`,
				);
			}
		}
		// The event waits in the local file when no channel took it: a
		// channel that failed and a machine without a channel are the
		// same case for the event, and neither of them throws it away.
		const spooled = delivered === 0;
		if (spooled) this.spool(event);
		return { event, delivered, failed, spooled };
	}

	/**
	 * The event of an input.
	 *
	 * The summary passes the filter of secrets: the words of an event go
	 * to the channels of the machine, and a credential has no place
	 * there.
	 */
	private build(input: AgentEventInput): AgentEvent {
		const at = input.at ?? new Date(this.now()).toISOString();
		const summary = redactText(input.summary);
		return {
			id: input.id ?? idOf({ ...input, at, summary }),
			at,
			project: input.project ?? this.project,
			...(input.todo ? { todo: input.todo } : {}),
			kind: input.kind,
			summary,
			...(input.round !== undefined ? { round: input.round } : {}),
			...(input.commit ? { commit: input.commit } : {}),
			needsOwner: input.needsOwner,
			...(input.actions && input.actions.length > 0
				? { actions: [...input.actions] }
				: {}),
		};
	}

	/**
	 * Write the event in the local file, so that it goes out when a
	 * channel is back.
	 */
	private spool(event: AgentEvent): void {
		if (!this.spoolPath) return;
		try {
			mkdirSync(dirname(this.spoolPath), { recursive: true });
			appendFileSync(this.spoolPath, `${JSON.stringify(event)}\n`, "utf8");
		} catch (error) {
			this.log(
				`[agent-event] the event ${event.id} could not be written in the local file: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
		}
	}
}

/**
 * The id of an event.
 *
 * The id is the hash of the event: the same event has the same id, and
 * a channel can ignore an event that it has seen.
 */
function idOf(event: {
	at: string;
	kind: string;
	project?: string;
	todo?: string;
	round?: number;
	summary: string;
}): string {
	return createHash("sha256")
		.update(
			[
				event.kind,
				event.project ?? "",
				event.todo ?? "",
				event.round === undefined ? "" : String(event.round),
				event.summary,
				event.at,
			].join("\u0000"),
		)
		.digest("hex")
		.slice(0, 32);
}
