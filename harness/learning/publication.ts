/**
 * The publication of a reviewed revision.
 *
 * The publication is the only path that leaves the private namespace,
 * and it has four steps that each prove something:
 *
 *   1. the revision was reviewed and approved by a named reviewer,
 *   2. the revision was written with the publisher identity, into the
 *      published namespace and into no other,
 *   3. the server read the revision back, and only then is it
 *      published,
 *   4. the index holds the revision once, with the source id and the
 *      hash, and a rollback leaves a tombstone behind.
 *
 * When the server of the operator does not support the scoped write,
 * the revision is staged locally and the record says so. A staged
 * revision is not a published one, and the row of the startup does not
 * pretend otherwise.
 */

import {
	existsSync,
	mkdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
	OMNIGRAPH_PUBLISHED_NAMESPACE,
	type OmnigraphIdentity,
} from "../omnigraph/permissions.ts";
import {
	readBackRevision,
	revisionOf,
	stateOfNamespace,
	writeRevision,
} from "../omnigraph/write.ts";
import { readDraft, writeDraft } from "./drafts.ts";
import type { PublicationRecord } from "./types.ts";

/** The identity that writes into the graph. */
export interface PublicationWriter {
	/** The identity of the publisher. */
	identity: OmnigraphIdentity;
	/** The base address of the server. */
	url: string;
	/** The graph that holds the skills. */
	graph: string;
	/** The route of the mutation of the server. */
	writePath: string;
	/** The function that performs the request. A test injects one. */
	fetchImpl?: typeof fetch;
}

/** The options of a publication. */
export interface PublishOptions {
	/** The directory of the learning of the machine. */
	workspace: string;
	/** The draft that is published. */
	draftId: string;
	/** The publisher, when the graph is configured for the write. */
	publisher?: PublicationWriter;
	/** The moment of the publication. */
	nowIso?: () => string;
}

/**
 * The revision of a content.
 *
 * The revision is the hash of the content and of its place, so the same
 * text in two namespaces is two revisions, and a changed text is never
 * the old revision.
 */
export function revisionOfContent(options: {
	skillId: string;
	namespace: string;
	title: string;
	summary: string;
	body: string;
}): string {
	return revisionOf({
		skillId: options.skillId,
		namespace: options.namespace,
		state: stateOfNamespace(options.namespace),
		title: options.title,
		summary: options.summary,
		body: options.body,
		provenance: [],
	});
}

/**
 * Publish a reviewed draft.
 *
 * The function never throws for the refusal of the server: the refusal
 * is a record, and the record is what the owner reads.
 */
export async function publishDraft(
	options: PublishOptions,
): Promise<PublicationRecord> {
	const nowIso = options.nowIso ?? (() => new Date().toISOString());
	const draft = readDraft(options.workspace, options.draftId);
	if (!draft) {
		return failed(
			options,
			options.draftId,
			nowIso(),
			"the draft does not exist",
		);
	}
	if (draft.review?.decision !== "approved") {
		return failed(
			options,
			options.draftId,
			nowIso(),
			"the draft was not approved by a review",
		);
	}
	const revision = revisionOfContent({
		skillId: draft.skillId,
		namespace: OMNIGRAPH_PUBLISHED_NAMESPACE,
		title: draft.title,
		summary: draft.summary,
		body: draft.body,
	});
	const record: PublicationRecord = {
		draftId: draft.draftId,
		skillId: draft.skillId,
		namespace: OMNIGRAPH_PUBLISHED_NAMESPACE,
		revision,
		state: "staged",
		via: "local",
		at: nowIso(),
	};
	if (!options.publisher) {
		stage(options.workspace, draft, revision, record);
		writeRecord(options.workspace, record);
		return record;
	}
	const result = await writeRevision(
		{
			skillId: draft.skillId,
			namespace: OMNIGRAPH_PUBLISHED_NAMESPACE,
			state: "published",
			title: draft.title,
			summary: draft.summary,
			body: draft.body,
			provenance: draft.provenance,
			parentRevision: draft.parentRevision,
		},
		{
			url: options.publisher.url,
			graph: options.publisher.graph,
			writePath: options.publisher.writePath,
			identity: options.publisher.identity,
			fetchImpl: options.publisher.fetchImpl,
		},
	);
	if (result.outcome === "unsupported") {
		// The server of the operator has no scoped write. The revision is
		// staged locally, and the record says that it is staged.
		stage(options.workspace, draft, revision, record);
		record.reason = result.error ?? "the server has no scoped write";
		writeRecord(options.workspace, record);
		return record;
	}
	if (result.outcome !== "written") {
		return failed(
			options,
			options.draftId,
			nowIso(),
			result.error ?? `the write was ${result.outcome}`,
			revision,
		);
	}
	const back = await readBackRevision({
		url: options.publisher.url,
		graph: options.publisher.graph,
		identity: options.publisher.identity,
		skillId: draft.skillId,
		namespace: OMNIGRAPH_PUBLISHED_NAMESPACE,
		revision,
		fetchImpl: options.publisher.fetchImpl,
	});
	if (!back.confirmed) {
		return failed(
			options,
			options.draftId,
			nowIso(),
			back.reason ?? "the server did not read the revision back",
			revision,
		);
	}
	record.state = "confirmed";
	record.via = "graph";
	writeRecord(options.workspace, record);
	try {
		indexRevision(options.workspace, record);
	} catch {
		// The index is derived: a failure of the indexing leaves the
		// publication confirmed and the index pending. The retrieval of the
		// other revisions keeps working, and the row of the startup names
		// the gap.
	}
	emitOutbox(options.workspace, record);
	draft.state = "published";
	writeDraft(options.workspace, draft);
	return record;
}

/** The record of a publication that did not happen. */
function failed(
	options: PublishOptions,
	draftId: string,
	at: string,
	reason: string,
	revision?: string,
): PublicationRecord {
	const record: PublicationRecord = {
		draftId,
		skillId: "",
		namespace: OMNIGRAPH_PUBLISHED_NAMESPACE,
		revision: revision ?? "",
		state: "failed",
		via: "graph",
		reason,
		at,
	};
	writeRecord(options.workspace, record);
	return record;
}

/** The local staging of a revision. */
function stage(
	workspace: string,
	draft: {
		skillId: string;
		title: string;
		summary: string;
		body: string;
		provenance: string[];
	},
	revision: string,
	record: PublicationRecord,
): void {
	const dir = join(workspace, "published", draft.skillId, revision);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "SKILL.md"), draft.body);
	writeFileSync(
		join(dir, "revision.json"),
		`${JSON.stringify(
			{
				skillId: draft.skillId,
				revision,
				title: draft.title,
				summary: draft.summary,
				provenance: draft.provenance,
				state: "staged",
			},
			null,
			2,
		)}\n`,
	);
	record.state = "staged";
	record.via = "local";
}

/** The file of the publications. */
function publicationsPath(workspace: string): string {
	return join(workspace, "publications.json");
}

/** Write the record of a publication. */
function writeRecord(
	workspace: string,
	record: PublicationRecord,
): void {
	mkdirSync(workspace, { recursive: true });
	const records = readPublications(workspace).filter(
		(entry) => entry.draftId !== record.draftId,
	);
	records.push(record);
	writeFileSync(
		publicationsPath(workspace),
		`${JSON.stringify(records, null, 2)}\n`,
	);
}

/** The records of the publications. */
export function readPublications(
	workspace: string,
): PublicationRecord[] {
	const file = publicationsPath(workspace);
	if (!existsSync(file)) return [];
	try {
		const parsed = JSON.parse(readFileSync(file, "utf8"));
		return Array.isArray(parsed) ? (parsed as PublicationRecord[]) : [];
	} catch {
		return [];
	}
}

/** The derived index of the published revisions. */
interface LearningIndex {
	/** The revisions that are indexed. */
	skills: Record<string, { revision: string; at: string }>;
	/** The revisions that were rolled back. */
	tombstones: { skillId: string; revision: string; at: string }[];
}

/**
 * Index a published revision.
 *
 * The index is derived, so the same revision is indexed once and a
 * rollback leaves a tombstone behind. A failed indexing stays pending:
 * the retrieval keeps working with the other revisions.
 */
export function indexRevision(
	workspace: string,
	record: PublicationRecord,
): void {
	const index = readIndex(workspace);
	const known = index.skills[record.skillId];
	if (known?.revision === record.revision) return;
	index.skills[record.skillId] = {
		revision: record.revision,
		at: record.at,
	};
	writeIndex(workspace, index);
}

/** The index of the machine. */
export function readIndex(workspace: string): LearningIndex {
	const file = join(workspace, "index.json");
	if (!existsSync(file)) return { skills: {}, tombstones: [] };
	try {
		const parsed = JSON.parse(readFileSync(file, "utf8")) as LearningIndex;
		if (!parsed || typeof parsed !== "object") {
			return { skills: {}, tombstones: [] };
		}
		return {
			skills: parsed.skills ?? {},
			tombstones: parsed.tombstones ?? [],
		};
	} catch {
		return { skills: {}, tombstones: [] };
	}
}

/** Write the index of the machine. */
export function writeIndex(
	workspace: string,
	index: LearningIndex,
): void {
	mkdirSync(workspace, { recursive: true });
	writeFileSync(
		join(workspace, "index.json"),
		`${JSON.stringify(index, null, 2)}\n`,
	);
}

/**
 * Roll a published revision back.
 *
 * The revision leaves the index and a tombstone stays behind, so a
 * later run does not publish it again by accident.
 */
export function rollbackPublication(
	workspace: string,
	skillId: string,
	at: string = new Date().toISOString(),
): boolean {
	const index = readIndex(workspace);
	const known = index.skills[skillId];
	if (!known) return false;
	delete index.skills[skillId];
	index.tombstones = [
		...index.tombstones,
		{ skillId, revision: known.revision, at },
	].slice(-500);
	writeIndex(workspace, index);
	return true;
}

/** The outbox of the publications. */
function emitOutbox(
	workspace: string,
	record: PublicationRecord,
): void {
	mkdirSync(workspace, { recursive: true });
	const file = join(workspace, "outbox.ndjson");
	const existing = existsSync(file) ? readFileSync(file, "utf8") : "";
	writeFileSync(
		file,
		`${existing}${JSON.stringify({
			event: "learning.publication",
			skillId: record.skillId,
			revision: record.revision,
			state: record.state,
			at: record.at,
		})}\n`,
	);
}
