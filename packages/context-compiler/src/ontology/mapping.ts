/**
 * Ontology Pilot - Candidate mapping
 *
 * The admitted facts become optional context candidates of the context
 * compiler:
 *
 * - the kind is `okf_concept`, so the compiler treats them like knowledge,
 * - the trust is `generated`, never `authoritative`,
 * - they are never required, and they carry the lowest priority,
 * - their id lives in its own namespace, so a generated fact can never
 *   shadow a fact of the project,
 * - the source path, the locator and the quoted evidence stay in the
 *   candidate, so the answer can cite the original document.
 */

import { createHash } from "node:crypto";

import type { ContextCandidate } from "../types.js";

import type { Fact } from "./validate.js";

/** The namespace of the generated candidate ids. */
export const FACT_NAMESPACE = "oa-fact";

/** The options of the mapping. */
export interface MappingOptions {
	/** The namespace of the candidate ids. */
	namespace?: string;
}

/** The content hash of a candidate. */
export function contentHash(content: string): string {
	return createHash("sha256").update(content).digest("hex").slice(0, 32);
}

/** Map the admitted facts onto context candidates. */
export function mapFactsToCandidates(
	facts: Fact[],
	options: MappingOptions = {},
): ContextCandidate[] {
	const namespace = options.namespace ?? FACT_NAMESPACE;
	return facts.map((fact) => ({
		id: `${namespace}-${fact.id}`,
		kind: "okf_concept",
		content: fact.content,
		source: fact.sourcePath,
		priority: 0,
		required: false,
		trust: "generated",
		contentHash: contentHash(fact.content),
		filePath: fact.sourcePath,
		startLine: fact.startLine,
		endLine: fact.endLine,
	}));
}
