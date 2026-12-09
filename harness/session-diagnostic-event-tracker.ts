/**
 * The last structured event of a session.
 *
 * The module answers one question: when a failure of a provider arrives,
 * what had the harness observed just before it?
 *
 * The answer is a NAME and nothing else. A reader of the archive wants to
 * know which link of the chain came before the failure, and a name says
 * that. The body of the event, its fields, its content and the raw text
 * of a failure never enter this module: the tracker keeps a pointer to a
 * fact, not a copy of it.
 *
 * Two rules keep the module honest:
 *
 *   1. The tracker is bounded. The number of sessions it remembers is
 *      fixed, the least recent session is forgotten first, and a name is
 *      cut to a fixed length.
 *   2. A failure of a provider never describes itself. The event of the
 *      failure is not the context of the failure, so it never becomes the
 *      remembered link of the chain.
 *
 * The module has no dependency, so it can be loaded and proved on its
 * own, under node and under bun.
 */

/** The number of sessions the tracker remembers. */
export const DIAGNOSTIC_EVENT_TRACKER_MAX_SESSIONS = 32;

/** The longest name of an event the tracker keeps. */
export const DIAGNOSTIC_EVENT_TRACKER_MAX_EVENT_LENGTH = 120;

/**
 * The event of a failure of a provider.
 *
 * The name is the one of the contract. The tracker repeats it instead of
 * importing the contract, so the module stays a leaf: the check that the
 * name is still the name of the contract lives in the test.
 */
export const PROVIDER_FAILURE_EVENT = "session.diagnostics.provider.failure";

/** The last link of the chain, per session. */
const lastEventBySession = new Map<string, string>();

/**
 * The accepted form of the name of an event.
 *
 * A name is a dotted identifier: no space, no sentence, no value. The
 * form is what keeps a body out of the tracker even when a caller passes
 * one by mistake.
 */
const EVENT_TYPE_NAME = /^[a-z0-9][a-z0-9._-]*$/;

/**
 * Remember the last link of the chain of a session.
 *
 * The event of a failure of a provider is not remembered: a failure never
 * becomes the context of a failure. The names of the other events are
 * remembered, and the least recent session is forgotten when the number
 * of sessions grows past the bound.
 */
export function noteDiagnosticEvent(
	sessionId: string,
	eventType: string,
): void {
	if (!sessionId || !eventType) return;
	if (eventType === PROVIDER_FAILURE_EVENT) return;
	if (!EVENT_TYPE_NAME.test(eventType)) return;
	const bounded = eventType.slice(0, DIAGNOSTIC_EVENT_TRACKER_MAX_EVENT_LENGTH);
	// The map keeps the order of the recency: the session that was
	// mentioned again moves to the end, so the first key is the least
	// recent one.
	lastEventBySession.delete(sessionId);
	lastEventBySession.set(sessionId, bounded);
	while (lastEventBySession.size > DIAGNOSTIC_EVENT_TRACKER_MAX_SESSIONS) {
		const oldest = lastEventBySession.keys().next();
		if (oldest.done) break;
		lastEventBySession.delete(oldest.value);
	}
}

/**
 * The name of the last link of the chain of a session.
 *
 * The name is `undefined` when the session has no link yet, and it is
 * never the event of a failure of a provider.
 */
export function lastDiagnosticEventType(
	sessionId: string,
): string | undefined {
	if (!sessionId) return undefined;
	return lastEventBySession.get(sessionId);
}

/**
 * Forget every link of every session.
 *
 * The tracker is a memory of the running process, and a test needs a
 * clean one.
 */
export function clearDiagnosticEventTracker(): void {
	lastEventBySession.clear();
}
