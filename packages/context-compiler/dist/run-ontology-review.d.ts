/**
 * Ontology Pilot - The blinded review
 *
 * The command builds the packet that a reviewer reads and it applies the
 * judgments of the reviewer. The arm of every group stays in a separate key
 * file, so the packet names no arm: the reviewer reads the answers without
 * the label of the group.
 *
 * ```bash
 * # The packet for the reviewer, and the key that stays with the pilot.
 * bun packages/context-compiler/src/run-ontology-review.ts build \
 *   --artifact ~/.pi-harness-runtime/pilot/ontology-anything/runs/model-3x.json \
 *   --out ~/.pi-harness-runtime/pilot/ontology-anything/review
 *
 * # The verdict of the review, after the reviewer wrote the judgments.
 * bun packages/context-compiler/src/run-ontology-review.ts apply \
 *   --artifact ~/.pi-harness-runtime/pilot/ontology-anything/runs/model-3x.json \
 *   --key ~/.pi-harness-runtime/pilot/ontology-anything/review/key.json \
 *   --judgments ~/.pi-harness-runtime/pilot/ontology-anything/review/judgments.json \
 *   --out ~/.pi-harness-runtime/pilot/ontology-anything/review/review.json
 * ```
 */
import { type ReviewPacket } from "./ontology/review.js";
export type { ReviewPacket };
//# sourceMappingURL=run-ontology-review.d.ts.map