/**
 * The provenance of the selected option, in the record of a decision.
 *
 * The recommendation of the fallback and the provenance of the option are
 * two different judgments:
 *
 * - the recommendation says what the harness concluded about a MISSING
 *   answer ("continue", "close_candidate", "wait_required"),
 * - the provenance says what the SOURCE recommended about the option that
 *   was selected (explicit, conditional, none).
 *
 * A reader has to be able to tell them apart, so they live in fields of
 * their own. These tests prove:
 *
 *   - the record keeps the provenance of the option,
 *   - the label renders the option and its provenance,
 *   - the recommendation of the fallback stays what it was,
 *   - a decision without a choice keeps the exact old output.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
	createJevDecisionStore,
	jevDecisionRecordLabel,
} from "../harness/jev-decision-record.ts";

const here = dirname(fileURLToPath(import.meta.url));
const recordSource = readFileSync(
	join(here, "..", "harness", "jev-decision-record.ts"),
	"utf8",
);
const indexSource = readFileSync(join(here, "..", "index.ts"), "utf8");

test("the record keeps the provenance of the selected option", () => {
	const store = createJevDecisionStore();
	const record = store.record({
		requestId: "q-choice-1",
		outcome: "approve",
		reason: "the option was recommended",
		choice: {
			option: "B",
			index: 1,
			kind: "explicit",
			preferenceApplied: "explicit-recommendation",
		},
	});
	assert.equal(record.choice?.option, "B");
	assert.equal(record.choice?.index, 1);
	assert.equal(record.choice?.kind, "explicit");
	// The record of the request keeps it too.
	assert.equal(store.get("q-choice-1")?.choice?.option, "B");
});

test("the label renders the option and the provenance of the option", () => {
	const store = createJevDecisionStore();
	const record = store.record({
		requestId: "q-choice-1",
		outcome: "approve",
		reason: "the option was recommended",
		choice: { option: "B", index: 1, kind: "explicit" },
	});
	const label = jevDecisionRecordLabel(record);
	assert.match(label, /selected B/);
	// The position of the option is the place of the option, so the label
	// never has to guess it from the text of the alternative.
	assert.match(label, /option 2/);
	assert.match(label, /explicitly recommended/);
});

test("a conditional recommendation names its condition", () => {
	const store = createJevDecisionStore();
	const record = store.record({
		requestId: "q-choice-2",
		outcome: "approve",
		reason: "the option fits the goal",
		choice: {
			option: "C",
			index: 2,
			kind: "conditional",
			condition: "preserve the optical size",
		},
	});
	const label = jevDecisionRecordLabel(record);
	assert.match(label, /selected C/);
	assert.match(label, /conditionally recommended/);
	assert.match(label, /preserve the optical size/);
});

test("the recommendation of the fallback stays what it was", () => {
	const store = createJevDecisionStore();
	const record = store.record({
		requestId: "q-choice-3",
		outcome: "approve",
		reason: "the work is done",
		recommendation: "close_candidate",
		choice: { option: "A", index: 0, kind: "explicit" },
	});
	// The two judgments are two fields of their own.
	assert.equal(record.recommendation, "close_candidate");
	assert.equal(record.choice?.kind, "explicit");
	// The label of the record renders the choice, and the recommendation
	// of the fallback is still rendered by its own renderer.
	assert.match(jevDecisionRecordLabel(record), /explicitly recommended/);
});

test("a decision without a choice keeps the exact old output", () => {
	const store = createJevDecisionStore();
	const record = store.record({
		requestId: "q-choice-4",
		outcome: "approve",
		reason: "the tests are green",
	});
	assert.equal(record.choice, undefined);
	assert.equal(
		jevDecisionRecordLabel(record),
		"[RUN] Jev: YES - decided | request q-choice-4 | the tests are green",
	);
});

test("a choice without a position does not invent one", () => {
	const store = createJevDecisionStore();
	const record = store.record({
		requestId: "q-choice-5",
		outcome: "approve",
		reason: "the option was recommended",
		choice: { option: "B", kind: "explicit" },
	});
	const label = jevDecisionRecordLabel(record);
	assert.match(label, /selected B/);
	assert.doesNotMatch(label, /option \d/);
});

test("the runtime carries the provenance of the evaluation into the record", () => {
	// The evaluation of the judge carries the provenance of the option;
	// the record has to receive it.
	assert.match(indexSource, /choice: jevChoiceProvenance\(evaluation\)/);
	assert.match(indexSource, /function jevChoiceProvenance\(/);
	// The helper reads the provenance and the position of the option.
	assert.match(indexSource, /const kind = evaluation\.optionRecommendation\?\.kind/);
	assert.match(indexSource, /index: evaluation\.selectedOptionIndex/);
});

test("the record and the runtime agree on the name of the field", () => {
	// The field of the record is `choice`, and it is its own type: it is
	// not the recommendation of the fallback.
	assert.match(recordSource, /export interface JevChoiceProvenance/);
	assert.match(recordSource, /choice\?: JevChoiceProvenance;/);
	assert.match(recordSource, /recommendation\?: ReviewFallbackRecommendation;/);
});
