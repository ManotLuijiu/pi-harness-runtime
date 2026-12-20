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
import type { ContextCandidate } from "../types.js";
import type { Fact } from "./validate.js";
/** The namespace of the generated candidate ids. */
export declare const FACT_NAMESPACE = "oa-fact";
/** The options of the mapping. */
export interface MappingOptions {
    /** The namespace of the candidate ids. */
    namespace?: string;
}
/** The content hash of a candidate. */
export declare function contentHash(content: string): string;
/** Map the admitted facts onto context candidates. */
export declare function mapFactsToCandidates(facts: Fact[], options?: MappingOptions): ContextCandidate[];
//# sourceMappingURL=mapping.d.ts.map