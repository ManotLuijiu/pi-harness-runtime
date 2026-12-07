/**
 * The matching of a question and a decision.
 *
 * A question of a message carries one decision, and the text of the
 * question and the action of the decision are the two facts that match
 * them. The matching is a pure function of the two texts, so it can be
 * decided without a session and without a clock.
 */

/**
 * The text of a decision or of a question, without the punctuation and
 * without the case.
 */
export function normalizedDecisionText(value: string): string {
	return value
		.toLowerCase()
		.replace(/[^a-z0-9\s]+/g, " ")
		.replace(/\s+/g, " ")
		.trim();
}

/**
 * Whether a question is about a decision.
 *
 * The question is a part of the text of the decision, the question carries
 * the action, the action carries the question, or the question is a short
 * form of the action ("commit them" is the question of "commit them (with
 * the wiring test)").
 */
export function questionIsAbout(
	question: string,
	text: string,
	action: string,
): boolean {
	const q = normalizedDecisionText(question);
	const t = normalizedDecisionText(text);
	const a = normalizedDecisionText(action);
	if (!q || !a) return false;
	if (t.includes(q)) return true;
	if (q.includes(a)) return true;
	if (a.includes(q)) return true;
	const words = q.split(" ");
	if (words.length < 2) return false;
	const head = words.slice(0, Math.min(4, words.length)).join(" ");
	return head.length >= 8 && a.startsWith(head);
}
