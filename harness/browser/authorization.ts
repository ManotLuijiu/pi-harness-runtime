/**
 * The authorisation of a request that leaves Playwright.
 *
 * Playwright is the default of the browser work. A request that reads the
 * browser of Shoulder is allowed only when Playwright cannot do the work,
 * and the proof of that belongs to the decision, not to the request.
 *
 * The capability is not a flag. It is an object that this module issues, it
 * is bound to one session, and only this module can tell an issued
 * capability from a made up one. A caller that wants the browser of
 * Shoulder has to bring the facts that the route uses, and the harness
 * decides about them.
 */

import { mayFallBack } from "./fallback.ts";
import type { PlaywrightAvailability, PlaywrightFailure } from "./fallback.ts";

/**
 * The brand of the capability.
 *
 * The symbol is not exported, so no other module can build an object that
 * satisfies the type of the capability. The runtime does not trust the type:
 * the set below holds every capability that the harness issued, and a
 * capability that is not in it is refused before a share is opened.
 */
const brand = Symbol("shoulder.authorization");

/** The proof that the work of a request cannot stay on Playwright. */
export interface ShoulderAuthorization {
	/** The session the capability is bound to. */
	readonly session: string;
	/** The brand of the harness. */
	readonly [brand]: true;
}

/**
 * Every capability that the harness issued, with the session it was issued
 * for.
 *
 * The map holds the fact of the issuance, not the object that carries it:
 * the session of a capability is the fact of the issuance, so it is kept
 * beside the identity of the capability and never read from a property that
 * a caller could change.
 */
const issued = new WeakMap<object, string>();

/**
 * The rule of the route, in one place.
 *
 * The route and the request decide the same way: an observed failure that
 * the classifier calls an availability failure leaves Playwright, even when
 * the executable of the browser is on the machine. Without an observed
 * failure only a Playwright that is not there at all leaves it: a Playwright
 * that is installed but cannot be loaded is still a Playwright that the
 * agent has to try.
 */
export function mayUseShoulder(input: {
	failure?: PlaywrightFailure | null;
	playwright?: PlaywrightAvailability | null;
}): boolean {
	// A failure that the agent observed decides by itself: the browser
	// itself is not usable, and the state of Playwright does not change
	// that.
	if (input.failure) return mayFallBack(input.failure);
	// Without a failure the state of Playwright decides. A state that was
	// not asked for keeps Playwright as the default of the work: the
	// harness cannot prove that Playwright cannot do the work.
	return !(input.playwright?.available ?? true);
}

/**
 * Issues the capability that authorises a request to use Shoulder.
 *
 * The facts are the ones of the route: the failure that the agent observed
 * and what the harness knows about Playwright. The capability is bound to
 * the session of the request, so a capability of one session cannot open
 * the share of another one.
 */
export function authorizeShoulderRequest(input: {
	session: string;
	failure?: PlaywrightFailure | null;
	playwright?: PlaywrightAvailability | null;
}): ShoulderAuthorization | undefined {
	const session = input.session.trim();
	if (!session) return undefined;
	if (!mayUseShoulder(input)) return undefined;
	// The capability is frozen: the session of the issuance is a fact of
	// this module, and a caller that changes the property of the object
	// does not change the fact.
	const capability: ShoulderAuthorization = { session, [brand]: true };
	issued.set(capability, session);
	return Object.freeze(capability);
}

/**
 * The check of the capability of a request.
 *
 * The check runs before a share is opened and before anything is resolved
 * over the network: a request without a capability, with a capability that
 * the harness did not issue, or with a capability of another session never
 * reaches the CLI of Shoulder.
 */
export function checkAuthorization(
	capability: ShoulderAuthorization | undefined,
	session: string,
): { ok: true } | { ok: false; reason: string } {
	if (!capability) {
		return {
			ok: false,
			reason:
				"the request carries no authorisation, so it cannot be bound to a decision that Playwright cannot do the work. Stay on Playwright, or pass the failure of Playwright.",
		};
	}
	const issuedSession = issued.get(capability);
	if (issuedSession === undefined) {
		return {
			ok: false,
			reason:
				"the authorisation of the request was not issued by the harness, so the request is refused before a share is opened.",
		};
	}
	// The session of the capability is the session it was issued for, read
	// from the fact of the issuance and not from a property of the object.
	if (issuedSession !== session) {
		return {
			ok: false,
			reason:
				"the authorisation of the request names another session than the request, so the request is refused before a share is opened.",
		};
	}
	return { ok: true };
}
