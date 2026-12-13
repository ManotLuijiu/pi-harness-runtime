/**
 * The table of the transitions of a mailbox.
 *
 * The table is the only place where the rules of the states live, so the
 * tests cover it per state and per transition: a cancellation is final, a
 * delivery is final, the acknowledgement needs the matching claim, a
 * refusal waits for an explicit publication, the tombstone of a move takes
 * a message that waits for a recipient, and the hold is cleared only by
 * an explicit release.
 */

import { describe, expect, it } from "bun:test";
import {
	decideTransition,
	type MailboxState,
	type MailboxTransition,
} from "../src/transitions.js";

const STATES: MailboxState[] = [
	"pending",
	"claimed",
	"delivered",
	"refused",
	"cancelled",
];

const TRANSITIONS: MailboxTransition[] = [
	"publish",
	"claim",
	"acknowledge",
	"cancel",
	"refuse",
	"releaseHold",
	"invalidate",
];

/**
 * The decision of the table for a transition and a state.
 */
function decide(
	transition: MailboxTransition,
	state: MailboxState | null,
	extra: { allowRefused?: boolean; cancelledBy?: "user" | "migration" } = {},
) {
	return decideTransition({ transition, state, ...extra });
}

describe("the prune of the table", () => {
	it("removes a delivered message and the cancellation of the user", () => {
		expect(decide("prune", "delivered").outcome).toBe("removed");
		expect(
			decide("prune", "cancelled", { cancelledBy: "user" }).outcome,
		).toBe("removed");
	});

	it("keeps the tombstone of a move and a cancellation without a reason", () => {
		expect(
			decide("prune", "cancelled", { cancelledBy: "migration" }).outcome,
		).toBe("unchanged");
		expect(decide("prune", "cancelled").outcome).toBe("unchanged");
	});

	it("keeps a message that is not settled", () => {
		expect(decide("prune", "pending").outcome).toBe("unchanged");
		expect(decide("prune", "claimed").outcome).toBe("unchanged");
		expect(decide("prune", "refused").outcome).toBe("unchanged");
	});
});

describe("the table of the transitions", () => {
	it("keeps a cancellation final: no transition leaves the cancelled state", () => {
		for (const transition of TRANSITIONS) {
			expect(decide(transition, "cancelled").outcome).toBe("unchanged");
		}
	});

	it("keeps a delivery final: only the acknowledgement changes it", () => {
		for (const transition of TRANSITIONS) {
			if (transition === "acknowledge") continue;
			expect(decide(transition, "delivered").outcome).toBe("unchanged");
		}
		expect(decide("acknowledge", "delivered").outcome).toBe("unchanged");
	});

	it("needs the matching claim for an acknowledgement", () => {
		expect(decide("acknowledge", "pending").outcome).toBe("unchanged");
		expect(decide("acknowledge", "claimed")).toMatchObject({
			outcome: "changed",
			state: "delivered",
		});
		expect(decide("acknowledge", "refused").outcome).toBe("unchanged");
		expect(decide("acknowledge", "cancelled").outcome).toBe("unchanged");
	});

	it("lets the claim, the refusal, the cancellation and the publication change a waiting message", () => {
		expect(decide("claim", "pending")).toMatchObject({
			outcome: "changed",
			state: "claimed",
		});
		expect(decide("refuse", "pending")).toMatchObject({
			outcome: "changed",
			state: "refused",
		});
		expect(decide("cancel", "pending")).toMatchObject({
			outcome: "changed",
			state: "cancelled",
		});
		expect(decide("publish", null)).toMatchObject({
			outcome: "changed",
			state: "pending",
		});
	});

	it("keeps the claim of a message that is claimed or delivered", () => {
		expect(decide("claim", "claimed").outcome).toBe("unchanged");
		expect(decide("claim", "delivered").outcome).toBe("unchanged");
		expect(decide("claim", "refused").outcome).toBe("unchanged");
		expect(decide("claim", "cancelled").outcome).toBe("unchanged");
	});

	it("rearms a refused message only with an explicit publication", () => {
		expect(decide("publish", "refused")).toMatchObject({
			outcome: "changed",
			state: "pending",
		});
		for (const transition of TRANSITIONS) {
			// The publication rearms the refusal, and the cancellation of the
			// user ends the work of a refused handoff.
			if (transition === "publish" || transition === "cancel") continue;
			expect(decide(transition, "refused").outcome).toBe("unchanged");
		}
		// The cancellation of the user ends the work of a refused handoff.
		expect(decide("cancel", "refused")).toMatchObject({
			outcome: "changed",
			state: "cancelled",
		});
	});

	it("takes a message that waits for a recipient with the tombstone of the move", () => {
		expect(decide("invalidate", "pending")).toMatchObject({
			outcome: "changed",
			state: "cancelled",
		});
		expect(decide("invalidate", "claimed").outcome).toBe("unchanged");
		expect(decide("invalidate", "delivered").outcome).toBe("unchanged");
		expect(decide("invalidate", "cancelled").outcome).toBe("unchanged");
	});

	it("takes a refused message only when the caller allows it", () => {
		expect(decide("invalidate", "refused").outcome).toBe("unchanged");
		expect(decide("invalidate", "refused", { allowRefused: true })).toMatchObject(
			{
				outcome: "changed",
				state: "cancelled",
			},
		);
	});

	it("clears the hold without changing the state of the message", () => {
		for (const state of STATES) {
			expect(decide("releaseHold", state).outcome).toBe("unchanged");
		}
	});

	it("names a message that is not there as absent and never as a state", () => {
		for (const transition of TRANSITIONS) {
			if (transition === "publish") continue;
			expect(decide(transition, null).outcome).toBe("absent");
		}
	});

	it("names the reason of every decision", () => {
		for (const transition of TRANSITIONS) {
			for (const state of STATES) {
				const decision = decide(transition, state);
				expect(typeof decision.reason).toBe("string");
				expect(decision.reason.length).toBeGreaterThan(0);
			}
		}
	});
});
