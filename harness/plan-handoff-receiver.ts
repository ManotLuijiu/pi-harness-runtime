/**
 * The receiver of the plans of this instance.
 *
 * The recipient of a plan is the only instance that reads the plan. The
 * receiver of the instance owns the loop that reads the mailbox of the
 * instance, claims every plan that is addressed to it, hands it to the
 * session and acknowledges the delivery.
 *
 * Without this loop a plan that was routed to an instance stays in its
 * mailbox: the routing decided who receives the plan, but nobody read it.
 * The instance that receives the plan is the one that executes it, never
 * the instance that sent it.
 *
 * The receiver never authorises anything: it hands a plan to the session
 * that was chosen, and the session decides what to do with it.
 */

import {
	acknowledgePlan,
	claimPlan,
	isMessageHeld,
	planHandoffReplies,
	receivePlans,
	refusePlan,
} from "./plan-handoff-bridge.ts";
import {
	validatePlanArtifact,
	type PlanArtifactValidation,
} from "./plan-handoff-artifact.ts";
import { PLAN_HANDOFF_INTAKE_TOOL } from "./plan-handoff-intake.ts";
import type {
	AgentRegistration,
	HandoffReply,
	Mailbox,
	PlanHandoffMessage,
} from "../packages/plan-handoff/dist/index.js";

/**
 * The bridge the receiver uses.
 *
 * The seam keeps the loop testable without a file system: a test replaces
 * the bridge and watches what the loop does.
 */
export interface PlanReceiverBridge {
	/** The plans that are addressed to this instance. */
	receive(options: {
		registration: AgentRegistration;
		now?: () => number;
		mailbox?: Mailbox;
	}): PlanHandoffMessage[];
	/** Claim a plan for this instance. */
	claim(agentId: string, messageId: string, mailbox?: Mailbox): boolean;
	/** Acknowledge the delivery of a plan. */
	acknowledge(agentId: string, messageId: string, mailbox?: Mailbox): boolean;
	/**
	 * Refuse a plan for this instance.
	 *
	 * The refusal is optional: a receiver without it writes the reply of
	 * the blocker and gives the lease back, and the plan waits in the
	 * mailbox until the lease of the other path runs out.
	 */
	refuse?(agentId: string, messageId: string, mailbox?: Mailbox): boolean;
	/**
	 * Write the reply of an intake into the store of the replies.
	 *
	 * The reply is the proof that the session took the work: without it
	 * the exchange stays pending and the sender cannot tell an accepted
	 * handoff from a lost one. The reply of an exchange without a
	 * correlation id cannot be written, because the store of the replies
	 * is keyed by the correlation id.
	 */
	reply?: (
		message: PlanHandoffMessage,
		event: HandoffReply["event"],
		detail?: string,
	) => void;
}

/**
 * The shared lease of a handoff.
 *
 * The path of the store and the path of the live plan lease the same
 * handoff, so the work of one handoff runs once: the lease is taken
 * before the plan is claimed, and it is held while the work runs.
 */
export interface PlanReceiverLease {
	/**
	 * Take the lease of the handoff of the plan.
	 *
	 * The lease is refused when the other path already runs the handoff:
	 * the plan then waits in the mailbox, unclaimed and undelivered.
	 */
	claim: (message: PlanHandoffMessage) => boolean;
	/**
	 * Give the lease of the handoff back.
	 *
	 * The lease is given back when the plan was not handed over: nobody
	 * runs the work, so the other path may run it.
	 */
	release: (message: PlanHandoffMessage) => void;
}

/**
 * The options of the receiver.
 */
export interface PlanReceiverOptions {
	/** The registration of this instance. */
	registration: AgentRegistration;
	/**
	 * Hand a plan to the session of this instance.
	 *
	 * The delivery is awaited: a plan that was not handed over stays
	 * claimed. A rejected delivery is tried again in the next round; a
	 * delivery that only timed out stays in flight, because the attempt
	 * may still arrive.
	 */
	deliver: (message: PlanHandoffMessage) => Promise<void> | void;
	/** The interval between two rounds. */
	intervalMs?: number;
	/** The clock. */
	now?: () => number;
	/** The bridge. The real one by default. */
	bridge?: PlanReceiverBridge;
	/**
	 * The mailbox of this instance.
	 *
	 * The mailbox of the agent by default. A test passes its own mailbox
	 * and still exercises the real bridge.
	 */
	mailbox?: Mailbox;
	/**
	 * Should this plan wait instead of being handed over?
	 *
	 * A plan that is held stays pending in the mailbox: it is never
	 * claimed, never delivered and never acknowledged. The human decides
	 * when it is handed over.
	 */
	hold?: (message: PlanHandoffMessage) => boolean;
	/**
	 * Should this plan wait for the session to be free?
	 *
	 * A plan that is deferred stays pending in the mailbox: it is never
	 * claimed, never delivered and never acknowledged. The session of a
	 * busy agent is not the place for the plan of another request, and a
	 * paused session does not act on it at all.
	 *
	 * The answer may name the reason: a plan that waits says what waits
	 * it, so the sender learns why the handover has not happened.
	 */
	defer?: (message: PlanHandoffMessage) => boolean | string;
	/**
	 * Is the work of this plan already recorded in the local Todo list?
	 *
	 * A plan whose work is already recorded is not handed to the session a
	 * second time: it is acknowledged, so a retry of a delivery or a crash
	 * between the delivery and the acknowledgement reconciles instead of
	 * starting the work again. The list that could not be read is not an
	 * answer, and the caller decides what it means.
	 */
	alreadyRecorded?: (message: PlanHandoffMessage) => boolean | Promise<boolean>;
	/**
	 * Rebind the handoffs that wait for this instance.
	 *
	 * A handoff that was published while no instance ran in its workspace
	 * waits. When an instance registers there, the waiting handoffs are
	 * claimed by it and published into its mailbox, so the work reaches a
	 * session instead of waiting for a sender that never comes back.
	 *
	 * The rebind happens once per round, and a rebind that fails is not a
	 * failure of the round: the handoffs wait for the next one.
	 */
	rebind?: () => void;
	/**
	 * Publish the compact status of the handoffs.
	 *
	 * The status is published once per round, after the mailbox was read:
	 * the row of the session says which handoffs wait and why. The
	 * publication never steers the session, and a status that cannot be
	 * computed never fails the round.
	 */
	publishStatus?: () => void;
	/**
	 * Report the result of the handoffs of this instance.
	 *
	 * The result is reported once per round, after the mailbox was read:
	 * the work of a handoff that is recorded in the local Todo list is
	 * reported back to its sender, so the sender can read the result of
	 * its own exchange.
	 */
	reportLifecycle?: () => void | Promise<void>;
	/**
	 * How long the delivery of a plan may take.
	 *
	 * A delivery that never settles would keep the round and the mailbox
	 * of this session blocked for the rest of the process.
	 */
	deliveryTimeoutMs?: number;
	/**
	 * How long a delivery that never settles may hold its plan.
	 *
	 * The plan is never handed over a second time, so the bound is the
	 * age after which the receiver reports the delivery as stuck. The
	 * bound is far above the timeout of the delivery: a delivery that
	 * only timed out is still running and may still reach the session.
	 */
	stuckDeliveryAfterMs?: number;
	/**
	 * The log of the receiver.
	 */
	log?: (message: string) => void;
	/**
	 * The shared lease of the handoffs.
	 *
	 * The lease is taken before the plan is claimed: a plan whose handoff
	 * is leased by the other path waits in the mailbox. The lease is held
	 * while the work runs, and it is given back when the plan was not
	 * handed over.
	 */
	lease?: PlanReceiverLease;
}

/**
 * The receiver of one instance.
 */
export interface PlanReceiver {
	/** The runtime-generated identity of the instance. */
	readonly agentId: string;
	/** The session of the instance. */
	readonly sessionId: string;
	/** The generation of the instance. */
	readonly generation: number;
	/** Start the loop. */
	start(): void;
	/** Stop the loop. */
	stop(): void;
	/**
	 * Run one round now.
	 *
	 * The number of the plans that were handed over is returned, so a test
	 * and a caller can see what the round did.
	 */
	poll(): Promise<number>;
}

/**
 * The interval between two rounds of the receiver.
 */
export const PLAN_RECEIVER_INTERVAL_MS = 2_000;

/**
 * How long the delivery of a plan may take.
 *
 * A delivery that never settles must not keep the mailbox of the session
 * blocked. The plan stays in flight while its attempt may still arrive,
 * and the next round waits for that attempt instead of handing the plan
 * over a second time.
 */
export const PLAN_DELIVERY_TIMEOUT_MS = 30_000;

/**
 * How long a delivery that never settles may hold its plan.
 *
 * The bound is far above the timeout of the delivery: a delivery that
 * only timed out is still in flight, and it is never handed over a second
 * time. A delivery that hangs for this long is reported as stuck, and the
 * plan waits for it: the plan may still arrive, so it is never delivered
 * twice.
 */
export const PLAN_STUCK_DELIVERY_AFTER_MS = 5 * PLAN_DELIVERY_TIMEOUT_MS;

/**
 * Wait for a promise, but not longer than a bound.
 *
 * The timer is released, so a delivery that settles in time does not leave
 * a timer behind.
 */
async function withTimeout<T>(
	promise: Promise<T> | T,
	timeoutMs: number,
): Promise<T> {
	if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
		return Promise.resolve(promise);
	}
	let timer: ReturnType<typeof setTimeout> | undefined;
	const race = Promise.race([
		Promise.resolve(promise),
		new Promise<never>((_resolve, reject) => {
			timer = setTimeout(() => {
				reject(new Error(`the delivery did not settle in ${timeoutMs}ms`));
			}, timeoutMs);
			if (typeof timer.unref === "function") timer.unref();
		}),
	]);
	try {
		return await race;
	} finally {
		if (timer) clearTimeout(timer);
	}
}

/**
 * The bridge of the real store.
 */
const realBridge: PlanReceiverBridge = {
	receive: (options) => receivePlans(options),
	claim: (agentId, messageId, mailbox) =>
		claimPlan(agentId, messageId, mailbox),
	acknowledge: (agentId, messageId, mailbox) =>
		acknowledgePlan(agentId, messageId, mailbox),
	refuse: (agentId, messageId, mailbox) =>
		refusePlan(agentId, messageId, mailbox),
	reply: (message, event, detail) => {
		const correlationId = message.correlationId;
		if (!correlationId) return;
		try {
			planHandoffReplies().write({
				// The identity of the reply is derived from the plan and from
				// the event, so a receiver that is started again writes the
				// same reply and the exchange never carries it twice.
				id: `${message.id}-${event}`,
				correlationId,
				event,
				createdAt: Date.now(),
				...(detail ? { detail } : {}),
			});
		} catch {
			// The reply could not be written: the exchange stays pending
			// and the sender waits. The work itself is not affected.
		}
	},
};

/**
 * The message with the decision of the artifact validation.
 *
 * A plan whose file cannot be read any more is delivered as the verified
 * copy that travels with the message: the decision travels with the
 * message, so the text that hands the plan to the session and the session
 * itself read the same copy.
 */
export function withArtifactSource(
	message: PlanHandoffMessage,
	artifact: PlanArtifactValidation,
): PlanHandoffMessage {
	if (artifact.source !== "payload") return message;
	if (message.plan.payload === undefined) return message;
	return {
		...message,
		plan: { ...message.plan, source: "payload" },
	};
}

/**
 * The text that hands a plan to a session.
 *
 * The text says what the plan is and where it lives. It never tells the
 * session to commit, to push or to build: the plan itself carries that
 * decision, and the human owns the rest.
 *
 * The action of the message decides what the session is asked to do. A
 * plan that is handed over for information is not a task, and a plan that
 * is handed over for a review is not an order to implement it.
 */
export function planDeliveryText(message: PlanHandoffMessage): string {
	const lines = ["A plan was handed to this session."];
	if (message.plan.summary) {
		lines.push(`Summary: ${message.plan.summary}`);
	}
	// The identity of the handoff travels with the text: the session
	// records the work as a Todo that carries this name, so a retry of the
	// delivery or a crash between the delivery and the acknowledgement
	// reconciles instead of starting the work a second time.
	lines.push(`Handoff ID: ${message.id}`);
	// The copy of the plan that the session reads is the copy the
	// receiver decided on: the file of the worktree when it is the
	// revision that was published, the verified copy that travels with the
	// message when the file cannot be read any more.
	const source =
		message.plan.source ?? (message.plan.reference ? "reference" : "payload");
	if (source === "payload" && message.plan.payload !== undefined) {
		// The plan travels with the message: the session gets the plan
		// itself and not a path to it. A plan that is only a path would
		// arrive without its content.
		lines.push("", "The plan:", message.plan.payload, "");
	} else if (message.plan.reference) {
		lines.push("", `Read the plan at: ${message.plan.reference}`, "");
	} else if (message.plan.payload !== undefined) {
		lines.push("", "The plan:", message.plan.payload, "");
	}
	// The scope travels with the plan: the session knows the paths the
	// work stays inside, so a rebind or a retry never widens them. The
	// scope is the guidance of the sender and not a limit that the
	// session enforces, so the text says so: a session that has to leave
	// the scope asks the owner instead of pretending that it may not.
	const scopePaths = message.scope?.paths ?? [];
	if (scopePaths.length > 0) {
		lines.push(
			`Scope: the work stays inside ${scopePaths.join(", ")}. That is the guidance of the sender, not a limit this session enforces.`,
		);
	}
	switch (message.action) {
		case "review":
			lines.push(
				"Treat that plan as the requirements of a review. Read it, then report what it asks for and what is missing. Do not implement it.",
			);
			break;
		case "implement":
			lines.push(
				"Treat that plan as the task requirements. Start by summarizing the plan and then carry it out. Do not edit the plan unless the user asks.",
			);
			break;
		default:
			lines.push(
				"That plan is for your information. Read it so you know what the other session is working on. Do not carry it out: the human decides what happens next.",
			);
			break;
	}
	// The intake instruction belongs to the work, not to the information: a
	// plan that is handed over to be read is not a task of this session, so
	// it creates no item of the task list and no receipt.
	if (message.action === "review" || message.action === "implement") {
		lines.push(
			"",
			`Record the work of this plan in the task list with the tool ${PLAN_HANDOFF_INTAKE_TOOL} (handoff id ${message.id}).`,
			`The tool writes one item through the todo extension and carries the handoff ${message.id} in its metadata,`,
			"so a retry of this delivery does not start the work again.",
			"If the tool reports that the work waits for the handover, call the tool again once the handover settled:",
			"the same item becomes runnable, and no second item is written.",
		);
	} else {
		lines.push(
			"",
			"That plan is for information, so it is not work of this session: no task is recorded for it.",
		);
	}
	return lines.join("\n");
}

/**
 * The reconciliation of a plan whose work is already recorded.
 *
 * The work of a handoff that is already recorded in the local Todo list is
 * not started again: the plan is acknowledged, so a retry of a delivery or
 * a crash between the delivery and the acknowledgement reconciles instead
 * of duplicating the work.
 *
 * A list that could not be read is not an answer: the plan is delivered as
 * it was before.
 */
function reconcileRecordedWork(context: {
	options: PlanReceiverOptions;
	bridge: PlanReceiverBridge;
	message: PlanHandoffMessage;
	leased: boolean;
	dropLease: (message: PlanHandoffMessage) => void;
}): boolean | Promise<boolean> {
	const { options, bridge, message, leased, dropLease } = context;
	const answer = (): boolean | Promise<boolean> => {
		try {
			return options.alreadyRecorded?.(message) === true;
		} catch {
			// The list could not be read: that is not an answer, and the plan
			// is delivered as it was before.
			return false;
		}
	};
	const settle = (recorded: boolean): boolean => {
		if (!recorded) return false;
		options.log?.(
			`The plan ${message.id} was already recorded in the list of the session - it is not handed over again.`,
		);
		writeReply(
			bridge,
			message,
			"received",
			"the work of this handoff is already recorded in the local todo list",
		);
		try {
			bridge.acknowledge(
				options.registration.agentId,
				message.id,
				options.mailbox,
			);
		} catch {
			// The acknowledgement failed: the plan stays in the mailbox and is
			// acknowledged in a later round.
		}
		if (leased) dropLease(message);
		return true;
	};
	const answered = answer();
	if (answered instanceof Promise) {
		return answered.then(settle, () => false);
	}
	return settle(answered);
}

/**
 * The state of the session that decides whether a plan may go.
 *
 * Every reader is optional and is asked only when the reason before it
 * did not hold, so the state of a session is never read further than the
 * reason needs.
 */
export interface PlanReceiverSessionState {
	/** Is the session explicitly paused, so it does not act at all? */
	paused?: () => boolean;
	/** Is the session busy with other work? */
	busy?: () => boolean;
	/** Has the session messages that wait? */
	pendingMessages?: () => boolean;
}

/**
 * The reason why a plan waits in this session, from the state of the
 * session.
 *
 * The order of the reasons is the order of the waits: a paused session
 * does not act at all, a busy session has other work, and a session with
 * messages that wait reads them first. The reason names the wait, so the
 * sender learns why the handover did not happen.
 *
 * @param state The state of the session.
 * @returns The reason why the plan waits, or null when the session may
 * take the plan now.
 */
export function planWaitingReason(
	state: PlanReceiverSessionState,
): string | null {
	if (state.paused?.() === true) {
		return "the session is paused, so the plan waits";
	}
	if (state.busy?.() === true) {
		return "the session is busy with other work, so the plan waits";
	}
	if (state.pendingMessages?.() === true) {
		return "the session has messages that wait, so the plan waits";
	}
	return null;
}

/**
 * The reason why a plan waits in this session, or null when it may go.
 *
 * The hold of the message wins over the environment of the receiver: a
 * plan that was published under the manual mode waits even here, and a
 * plan whose hold was released is handed over even here.
 *
 * @param message The plan of the exchange.
 * @param options The options of the receiver.
 * @returns The reason why the plan waits, or null when it may be handed
 * over.
 */
function waitingReasonOf(
	message: PlanHandoffMessage,
	options: PlanReceiverOptions,
): string | null {
	if (isMessageHeld(message, options.hold)) {
		return "the plan waits for the human";
	}
	let answer: boolean | string = false;
	try {
		answer = options.defer?.(message) ?? false;
	} catch {
		// The callback could not answer: the plan waits.
		return "the session could not answer, so the plan waits";
	}
	if (typeof answer === "string") return answer;
	if (answer === true) return "the session cannot take the plan now";
	return null;
}

/**
 * The refusal of a plan whose artifact is not the one that was published.
 *
 * The plan is not delivered: it stays in the mailbox and the sender is
 * told why, so the publication can be repeated with the current revision.
 *
 * The check is repeated at the delivery because the document may have
 * changed between the publication and the handover.
 */
function refuseChangedArtifact(context: {
	options: PlanReceiverOptions;
	bridge: PlanReceiverBridge;
	message: PlanHandoffMessage;
	leased: boolean;
	dropLease: (message: PlanHandoffMessage) => void;
	reason: string;
}): void {
	const { options, bridge, message, leased, dropLease, reason } = context;
	options.log?.(`The plan ${message.id} was not delivered: ${reason}`);
	writeReply(bridge, message, "blocked", reason);
	// The plan leaves the claimable set: a plan whose artifact was not the
	// one that was published is not handed over again in every round. The
	// sender decides what happens next: an explicit publication hands the
	// plan over once more, and the reason of the refusal waits in the
	// reply of the exchange.
	try {
		bridge.refuse?.(
			options.registration.agentId,
			message.id,
			options.mailbox,
		);
	} catch {
		// The refusal could not be written: the plan stays in the mailbox
		// and the lease runs out on its own.
	}
	if (leased) dropLease(message);
}

/**
 * Write the reply of an event of the exchange into the store of the replies.
 *
 * The reply is the proof that the session took the work: without it the
 * exchange stays pending and the sender cannot tell an accepted handoff
 * from a lost one.
 *
 * A reply that cannot be written is not a failure of the round: the work
 * is already handed over, and the exchange stays pending until the sender
 * waits it out.
 */
function writeReply(
	bridge: PlanReceiverBridge,
	message: PlanHandoffMessage,
	event: HandoffReply["event"],
	detail?: string,
): void {
	try {
		bridge.reply?.(message, event, detail);
	} catch {
		// The reply could not be written: the exchange stays pending and
		// the sender waits.
	}
}

/**
 * Start the receiver of the plans of this instance.
 *
 * The loop is owned by the session: it starts with the session and stops
 * with it, so a plan never arrives in a session that is gone.
 */
export function startPlanReceiver(
	options: PlanReceiverOptions,
): PlanReceiver {
	const bridge = options.bridge ?? realBridge;
	const now = options.now ?? (() => Date.now());
	const intervalMs = options.intervalMs ?? PLAN_RECEIVER_INTERVAL_MS;
	/**
	 * The plans this instance already handed over.
	 *
	 * A plan that was delivered but whose acknowledgement failed stays in
	 * the mailbox: the next round sees it again and acknowledges it, but it
	 * is never delivered twice.
	 */
	const delivered = new Set<string>();
	/**
	 * The plans that are on their way to the session right now.
	 *
	 * A plan that is claimed and awaited must not be handed over by a
	 * second round: the round that is running owns the plan until the
	 * delivery is over.
	 *
	 * The memory belongs to this instance: a receiver that is started
	 * again has an empty set, so the guarantee is per receiver instance.
	 * The value is the time the attempt started, so a delivery that never
	 * settles can be reported as stuck.
	 */
	const inFlight = new Map<string, number>();
	/**
	 * The plans whose stuck delivery was already reported.
	 *
	 * The report happens once per plan, so a plan that waits for a
	 * delivery that never settles does not fill the log of the session
	 * with the same line every round.
	 */
	const stuckReported = new Set<string>();
	/**
	 * The reasons the plans of this instance wait.
	 *
	 * A plan that waits reports its reason once: the exchange keeps the
	 * reason, and a round that finds the same reason does not write the
	 * reply again. The memory belongs to this instance, so a receiver
	 * that is started again reports the reason once more.
	 */
	const queuedReasons = new Map<string, string>();
	/**
	 * Report that a plan waits here, and why.
	 *
	 * The reply is the proof for the sender: a plan that waits says what
	 * waits it, so a handover that did not happen is never read as a
	 * handover that is on its way.
	 *
	 * @param message The plan that waits.
	 * @param reason The reason why the plan waits.
	 */
	const reportQueued = (message: PlanHandoffMessage, reason: string): void => {
		if (queuedReasons.get(message.id) === reason) return;
		queuedReasons.set(message.id, reason);
		writeReply(bridge, message, "queued", reason);
	};
	/**
	 * The number of the handovers of this instance.
	 *
	 * A delivery that settles after the round moved on is still a
	 * handover, and it has to be reported by a round: the counter belongs
	 * to the receiver, not to the round that started the attempt.
	 */
	let handoverCount = 0;
	/**
	 * The number of the handovers that a round already reported.
	 */
	let reportedHandoverCount = 0;
	/**
	 * True while a round is running.
	 *
	 * One round at a time: two overlapping rounds would both see a claimed
	 * plan, and both would hand it over.
	 */
	let polling = false;
	let timer: ReturnType<typeof setInterval> | null = null;
	let stopped = false;

	/**
	 * Take the lease of the handoff of a plan.
	 *
	 * The lease is taken before the plan is claimed: a plan whose handoff
	 * runs in the other path waits in the mailbox, unclaimed and
	 * undelivered.
	 */
	const takeLease = (message: PlanHandoffMessage): boolean => {
		if (!options.lease) return true;
		try {
			return options.lease.claim(message) === true;
		} catch {
			return false;
		}
	};

	/**
	 * Give the lease of the handoff of a plan back.
	 *
	 * The lease runs out on its own, so a failure to give it back is not
	 * a failure of the round.
	 */
	const dropLease = (message: PlanHandoffMessage): void => {
		if (!options.lease) return;
		try {
			options.lease.release(message);
		} catch {
			// The lease of the handoff stays until it runs out.
		}
	};

	const poll = async (): Promise<number> => {
		if (stopped) return 0;
		if (polling) {
			// A round is running: this one does nothing. The running round
			// owns the plans it found.
			return 0;
		}
		polling = true;
		try {
			await runRound();
		} finally {
			polling = false;
		}
		// The handovers of this window. A delivery that settled after its
		// round moved on is a handover too, and it is reported here: the
		// counter belongs to the receiver, not to the round that started
		// the attempt.
		const handed = handoverCount - reportedHandoverCount;
		reportedHandoverCount = handoverCount;
		return handed;
	};

	const runRound = async (): Promise<void> => {
		// The handoffs that wait for this instance are rebound first: a
		// plan that was published while no instance ran in the workspace
		// reaches the session that registers there.
		try {
			options.rebind?.();
		} catch {
			// The rebind failed: the handoffs wait for the next round.
		}
		// The compact status is published at the end of the round, and also
		// when the mailbox could not be read: a handoff that waits stays
		// visible even when the round could not read its own mailbox.
		const publish = (): void => {
			try {
				options.publishStatus?.();
			} catch {
				// The status could not be published: the round is not a
				// failure of the session.
			}
		};
		// The result of the handoffs is reported after the status: the
		// row of the session says what waits, and the replies say what the
		// work became.
		const report = async (): Promise<void> => {
			try {
				await options.reportLifecycle?.();
			} catch {
				// The result could not be reported: the next round tries
				// again, and nothing is lost.
			}
		};
		let messages: PlanHandoffMessage[];
		try {
			messages = bridge.receive({
				registration: options.registration,
				now,
				mailbox: options.mailbox,
			});
		} catch {
			// The mailbox could not be read: the round is skipped, never a
			// failure of the session.
			publish();
			await report();
			return;
		}

		for (const message of messages) {
			if (delivered.has(message.id)) {
				// The plan was handed over already: the acknowledgement is
				// retried, the plan is not delivered twice. A plan that
				// waits for its acknowledgement does not need a free
				// session: the acknowledgement is not a delivery.
				try {
					bridge.acknowledge(
						options.registration.agentId,
						message.id,
						options.mailbox,
					);
				} catch {
					continue;
				}
				continue;
			}
			// The callbacks of the session decide whether the plan waits.
			// A callback that throws must not take the round and the
			// session with it: the plan waits for the next round.
			//
			// The hold of the message wins over the environment of the
			// receiver: a plan that was published under the manual mode
			// waits even here, and a plan whose hold was released is
			// handed over even here.
			const waiting = waitingReasonOf(message, options);
			if (waiting !== null) {
				// The plan waits: the human holds it, or the session cannot
				// take it now. The sender learns what waits it.
				reportQueued(message, waiting);
				continue;
			}
			if (inFlight.has(message.id)) {
				// The plan is in flight: another round is handing this plan
				// over right now, or a delivery of it is still running.
				// The claim is reconciled below: the plan is acknowledged
				// once the delivery is over.
				//
				// The plan stays in flight until the attempt settles. A
				// delivery that only timed out may still reach the
				// session, so a second handover would deliver the same
				// plan twice and acknowledge it twice. A delivery that
				// never settles is reported after the bound, and the plan
				// waits for it: a plan that may still arrive is never
				// handed over a second time.
				const startedAt = inFlight.get(message.id) ?? 0;
				const stuckAfter =
					options.stuckDeliveryAfterMs ??
					PLAN_STUCK_DELIVERY_AFTER_MS;
				if (now() - startedAt >= stuckAfter && !stuckReported.has(message.id)) {
					stuckReported.add(message.id);
					options.log?.(
						`The delivery of the plan ${message.id} never settled - the plan waits for it.`,
					);
				}
				reportQueued(
					message,
					"the delivery of the plan is still running",
				);
				continue;
			}
			// The lease of the handoff is taken before the plan is claimed:
			// a plan whose handoff runs in the other path waits in the
			// mailbox, unclaimed and undelivered.
			const leased = takeLease(message);
			if (!leased) {
				continue;
			}
			try {
				if (
					!bridge.claim(
						options.registration.agentId,
						message.id,
						options.mailbox,
					)
				) {
					// The plan was delivered by somebody else or cancelled.
					if (leased) dropLease(message);
					continue;
				}
			} catch {
				if (leased) dropLease(message);
				continue;
			}
			inFlight.set(message.id, now());
			// The work of a handoff that is already recorded in the local Todo
			// list is not started again: the plan is acknowledged, so a retry
			// of a delivery or a crash between the delivery and the
			// acknowledgement reconciles instead of duplicating the work.
			if (
				await reconcileRecordedWork({
					options,
					bridge,
					message,
					leased,
					dropLease,
				})
			) {
				inFlight.delete(message.id);
				continue;
			}
			// The artifact of the plan is validated again at the delivery:
			// the document may have changed between the publication and the
			// handover, and a plan that names a revision must never be
			// delivered as the work of another revision.
			const artifact = validatePlanArtifact({
				message,
				workspace: options.registration.workspace,
				now,
			});
			if (!artifact.ok) {
				refuseChangedArtifact({
					options,
					bridge,
					message,
					leased,
					dropLease,
					reason: artifact.reason,
				});
				inFlight.delete(message.id);
				continue;
			}
			// The delivery is bounded: a delivery that never settles
			// would keep the round and the mailbox of this session
			// blocked for the rest of the process.
			//
			// The bound is a bound of the round, not a cancellation of the
			// delivery. A delivery that is still running when the bound
			// passed may still reach the session, so the plan stays in
			// flight until the attempt settles: a second round must not
			// hand the same plan over a second time.
			let settled = false;
			const attempt = (async () =>
				options.deliver(withArtifactSource(message, artifact)))();
			const finish = (handedOver: boolean, error?: unknown) => {
				if (settled) return;
				settled = true;
				inFlight.delete(message.id);
				if (!handedOver) {
					// The plan was not handed over: nobody runs the work, so
					// the lease is given back and the other path may run it.
					// The sender learns that the handover failed, so a
					// failure is never read as a plan that waits.
					writeReply(
						bridge,
						message,
						"failed",
						error instanceof Error
							? error.message
							: `the handover failed: ${String(error)}`,
					);
					if (leased) dropLease(message);
					return;
				}
				delivered.add(message.id);
				handoverCount += 1;
				// The reply of the intake is the proof that the session took
				// the work. It is written after the delivery settled, so an
				// exchange never reports an acceptance that did not happen.
				writeReply(bridge, message, "received");
				try {
					bridge.acknowledge(
						options.registration.agentId,
						message.id,
						options.mailbox,
					);
				} catch {
					// The acknowledgement failed: the plan stays in the mailbox
					// and is acknowledged in a later round.
				}
			};
			// The attempt is watched even after the round moved on: a
			// delivery that settles later still has to be acknowledged, and
			// a rejection must not become an unhandled rejection.
			attempt.then(
				() => finish(true),
				(error) => finish(false, error),
			);
			try {
				await withTimeout(
					attempt,
					options.deliveryTimeoutMs ?? PLAN_DELIVERY_TIMEOUT_MS,
				);
			} catch {
				// The plan is not lost, and it is not delivered twice.
				// The attempt that may still arrive keeps the plan in
				// flight, so the next round waits for it instead of
				// handing the plan over again.
				continue;
			}
			// The delivery settled in time: the plan is handed over and
			// acknowledged above.
			continue;
		}
		publish();
		await report();
	};

	return {
		agentId: options.registration.agentId,
		sessionId: options.registration.sessionId,
		generation: options.registration.generation,
		start: () => {
			if (timer || stopped) return;
			timer = setInterval(() => {
				void poll();
			}, intervalMs);
			if (typeof timer.unref === "function") timer.unref();
		},
		stop: () => {
			stopped = true;
			if (timer) {
				clearInterval(timer);
				timer = null;
			}
		},
		poll,
	};
}
