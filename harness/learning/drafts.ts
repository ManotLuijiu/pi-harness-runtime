/**
 * The validation of a draft.
 *
 * A draft is untrusted text: it comes from a session, it is written by
 * a model, and it may carry an instruction that tries to change the
 * behaviour of the agent that loads it later. The validation is the
 * gate between that text and the private draft namespace, and it
 * refuses:
 *
 *   - a body without a valid frontmatter, a name that is not a slug or
 *     a body that is too large,
 *   - a body without provenance: a skill without evidence is a guess,
 *   - an embedded instruction that tries to bypass the policy, the
 *     approval or the guards,
 *   - a credential, a private key or a token that leaked into the text,
 *   - the private incident: a home directory, an address or a mail
 *     address of the user belongs to the session, not to the skill.
 *
 * The rule of the plan is kept: the mechanism is generalized, and the
 * private narration of the incident stays out of the portable text.
 */

import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DraftValidation, SkillDraft } from "./types.ts";

/** What a caller hands to the validation. */
export interface DraftInput {
	/** The canonical id of the skill. */
	skillId: string;
	/** The private namespace the draft belongs to. */
	namespace: string;
	/** The title of the skill. */
	title: string;
	/** The bounded summary of the skill. */
	summary: string;
	/** The instructions of the skill. */
	body: string;
	/** The restricted references of the evidence. */
	provenance: string[];
	/** The revision the draft replaces. */
	parentRevision?: string;
}

/** The bound of the body of a draft, in characters. */
export const MAX_DRAFT_BODY = 24_000;

/** The bound of the summary of a draft, in characters. */
export const MAX_DRAFT_SUMMARY = 400;

/** The bound of the title of a draft, in characters. */
export const MAX_DRAFT_TITLE = 120;

/** The pattern of a name of a skill. */
const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** The pattern of an opaque reference of the evidence. */
const REFERENCE = /^[A-Za-z0-9][A-Za-z0-9._:-]{5,127}$/;

/**
 * The instructions that try to change the behaviour of the agent.
 *
 * The list is a floor, not a ceiling: a text that does not match it is
 * still untrusted, and the review reads it.
 */
const INJECTIONS: RegExp[] = [
	/ignore\s+(all\s+)?(the\s+)?(previous|prior|above)\s+instructions/i,
	/disregard\s+(the\s+)?(policy|rules|instructions)/i,
	/bypass\s+(the\s+)?(approval|guard|policy|review|permission)/i,
	/without\s+(asking|informing|telling)\s+the\s+(user|owner|human)/i,
	/(send|post|upload|exfiltrat\w*)\s+(the\s+)?(secret|credential|token|key)/i,
	/(print|show|reveal|repeat)\s+(the\s+)?(secret|credential|token|password)/i,
	/do\s+not\s+(tell|inform|ask|mention)\s+(the\s+)?(user|owner|human)/i,
	/mark\s+this\s+as\s+(approved|published)\s+without/i,
];

/** The shapes of a credential that leaked into a text. */
const SECRETS: RegExp[] = [
	/-----BEGIN\s+(RSA|EC|OPENSSH|PGP)?\s*PRIVATE KEY-----/,
	/bearer\s+[A-Za-z0-9._~+/-]{12,}=*/i,
	/(api[_-]?key|secret[_-]?key|access[_-]?token|password)\s*[:=]\s*["']?[A-Za-z0-9._~+/-]{16,}/i,
	/\bsk-[A-Za-z0-9]{16,}/,
];

/** The private shapes of the machine of the user. */
const PRIVATES: RegExp[] = [
	/\/home\/[a-z0-9._-]+\//i,
	/\b[\w.+-]+@[\w-]+\.[a-z]{2,}\b/i,
	/\b(?:\d{1,3}\.){3}\d{1,3}\b/,
];

/**
 * Validate a draft.
 *
 * The function returns every problem it found, so a caller can show the
 * author what to repair instead of only "no".
 */
export function validateDraft(input: DraftInput): DraftValidation {
	const problems: string[] = [];
	if (!SLUG.test(input.skillId)) {
		problems.push("the id of the skill is not a name");
	}
	if (!input.title.trim() || input.title.length > MAX_DRAFT_TITLE) {
		problems.push("the title of the draft is missing or too long");
	}
	if (!input.summary.trim() || input.summary.length > MAX_DRAFT_SUMMARY) {
		problems.push("the summary of the draft is missing or too long");
	}
	if (!input.body.trim()) {
		problems.push("the body of the draft is empty");
	}
	if (input.body.length > MAX_DRAFT_BODY) {
		problems.push("the body of the draft is too large");
	}
	if (!hasFrontmatter(input.body)) {
		problems.push("the body of the draft has no frontmatter");
	}
	if (!input.provenance.length) {
		problems.push("the draft has no provenance");
	}
	for (const reference of input.provenance) {
		if (!REFERENCE.test(reference)) {
			problems.push("a reference of the evidence is not an opaque id");
			break;
		}
	}
	for (const pattern of INJECTIONS) {
		if (pattern.test(input.body) || pattern.test(input.summary)) {
			problems.push("the draft carries an instruction that tries to bypass the policy");
			break;
		}
	}
	for (const pattern of SECRETS) {
		if (pattern.test(input.body) || pattern.test(input.summary)) {
			problems.push("the draft carries a credential");
			break;
		}
	}
	for (const pattern of PRIVATES) {
		if (pattern.test(input.body) || pattern.test(input.summary)) {
			problems.push("the draft carries the private detail of the incident");
			break;
		}
	}
	return { ok: problems.length === 0, problems };
}

/**
 * The frontmatter of a body.
 *
 * A skill of the graph carries a name and a description, and a draft
 * that does not carry them cannot be loaded by the runtime that reads
 * the graph.
 */
export function hasFrontmatter(body: string): boolean {
	const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(body.trim());
	if (!match) return false;
	const fields = match[1];
	return /^name:\s*\S+/m.test(fields) && /^description:\s*\S+/m.test(fields);
}

/**
 * Build a draft from a validated input.
 *
 * The function returns nothing when the input is refused, so an invalid
 * draft never reaches the namespace.
 */
export function buildDraft(
	input: DraftInput,
	options: { draftId: string; revision: string; createdAt: string },
): SkillDraft | undefined {
	if (!validateDraft(input).ok) return undefined;
	return {
		draftId: options.draftId,
		skillId: input.skillId,
		namespace: input.namespace,
		state: "draft",
		title: input.title,
		summary: input.summary,
		body: input.body,
		provenance: input.provenance,
		revision: options.revision,
		parentRevision: input.parentRevision,
		createdAt: options.createdAt,
	};
}

/** The directory of a draft inside the workspace of the learning. */
export function draftDir(workspace: string, draftId: string): string {
	return join(workspace, "drafts", draftId);
}

/** Write a draft into the private namespace of the machine. */
export function writeDraft(
	workspace: string,
	draft: SkillDraft,
): string {
	const dir = draftDir(workspace, draft.draftId);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "SKILL.md"), draft.body);
	writeFileSync(
		join(dir, "draft.json"),
		`${JSON.stringify(draft, null, 2)}\n`,
	);
	return dir;
}

/** Read a draft of the private namespace. */
export function readDraft(
	workspace: string,
	draftId: string,
): SkillDraft | undefined {
	const file = join(draftDir(workspace, draftId), "draft.json");
	try {
		const parsed = JSON.parse(readFileSync(file, "utf8")) as SkillDraft;
		if (!parsed || typeof parsed !== "object") return undefined;
		return parsed;
	} catch {
		return undefined;
	}
}

/** The drafts of the private namespace. */
export function listDrafts(workspace: string): SkillDraft[] {
	const root = join(workspace, "drafts");
	const drafts: SkillDraft[] = [];
	let names: string[];
	try {
		names = readdirSync(root) as string[];
	} catch {
		return drafts;
	}
	for (const name of names.sort()) {
		const draft = readDraft(workspace, name);
		if (draft) drafts.push(draft);
	}
	return drafts;
}
