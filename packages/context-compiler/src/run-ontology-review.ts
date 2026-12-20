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

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

import {
	applyJudgments,
	assertJudgmentsMatchPacket,
	assertKeyMatchesArtifact,
	buildPacket,
	type ReviewJudgmentFile,
	type ReviewKey,
	type ReviewResult,
	type ReviewPacket,
} from "./ontology/review.js";
import type { ScoreArtifact } from "./ontology/report.js";

/** The options of the command. */
interface Options {
	mode: "build" | "apply";
	artifact: string;
	out: string;
	key?: string;
	judgments?: string;
	seed?: string;
}

/** Read the options of the command. */
function parseOptions(argv: string[]): Options {
	const mode = argv[0] === "apply" ? "apply" : "build";
	const options: Options = {
		mode,
		artifact: "",
		out: "",
		seed: "ontology-pilot-1",
	};
	for (let index = 1; index < argv.length; index += 1) {
		const flag = argv[index];
		const value = argv[index + 1];
		if (flag === "--artifact") options.artifact = value ?? "";
		else if (flag === "--out") options.out = value ?? "";
		else if (flag === "--key") options.key = value ?? "";
		else if (flag === "--judgments") options.judgments = value ?? "";
		else if (flag === "--seed") options.seed = value ?? options.seed;
		index += 1;
	}
	return options;
}

/**
 * The recommendation of the pilot.
 *
 * The pilot adopts only when the automatic score and the blinded review
 * agree. A run that cannot compare its arms stays inconclusive.
 */
function recommendationOf(
	artifact: ScoreArtifact,
	review: ReviewResult,
): { recommendation: string; reasons: string[] } {
	const metricAdopts = artifact.recommendation === "adopt";
	const reviewAdopts = review.recommendation === "adopt";
	// A run that cannot compare its arms stays inconclusive, and so does a
	// review that does not cover every answer of every group: an
	// incomplete review can never approve the pilot.
	const recommendation =
		artifact.recommendation === "inconclusive" ||
		review.recommendation === "inconclusive"
			? "inconclusive"
			: metricAdopts && reviewAdopts
				? "adopt"
				: "keep_experimental";
	const reasons: string[] = [];
	if (review.recommendation === "inconclusive") {
		reasons.push(
			`the review does not cover every answer of every group (missing ${review.missing.length}, incomplete ${review.incomplete.length}, invalid ${review.invalid.length})`,
		);
	}
	if (!metricAdopts) {
		reasons.push(
			`the metric did not reach the threshold (gain ${artifact.threshold.gain}, needed ${artifact.threshold.requiredGain})`,
		);
	}
	if (!reviewAdopts) {
		reasons.push(
			`the review did not reach the threshold (gain ${review.gain}, needed ${review.requiredGain})`,
		);
	}
	if (metricAdopts && !reviewAdopts) {
		reasons.push("the metric and the review disagree");
	}
	return { recommendation, reasons };
}

/** Run the command. */
function main(): void {
	const options = parseOptions(process.argv.slice(2));
	if (options.artifact.length === 0) {
		throw new Error("the review needs the score artifact: --artifact <path>");
	}
	if (options.out.length === 0) {
		throw new Error("the review needs an output path: --out <path>");
	}
	const artifact = JSON.parse(
		readFileSync(resolve(options.artifact), "utf8"),
	) as ScoreArtifact;

	if (options.mode === "build") {
		const { packet, key } = buildPacket(artifact, options.seed ?? "pilot");
		const directory = resolve(options.out);
		mkdirSync(directory, { recursive: true });
		writeFileSync(
			resolve(directory, "packet.json"),
			`${JSON.stringify(packet, null, 2)}\n`,
		);
		writeFileSync(
			resolve(directory, "key.json"),
			`${JSON.stringify(key, null, 2)}\n`,
		);
		process.stdout.write(
			`[ontology-review] the packet of ${packet.groups.length} group(s) is in ${resolve(directory, "packet.json")}\n`,
		);
		process.stdout.write(
			`[ontology-review] the key of the arms is in ${resolve(directory, "key.json")}\n`,
		);
		return;
	}

	if (options.key === undefined || options.judgments === undefined) {
		throw new Error(
			"the review needs the key of the arms and the judgments: --key <path> --judgments <path>",
		);
	}
	const key = JSON.parse(
		readFileSync(resolve(options.key), "utf8"),
	) as ReviewKey;
	try {
		assertKeyMatchesArtifact(key, artifact);
	} catch {
		throw new Error(
			`the key of ${resolve(options.key)} does not belong to ${resolve(options.artifact)}: rebuild it with build`,
		);
	}
	const judgments = JSON.parse(
		readFileSync(resolve(options.judgments), "utf8"),
	) as ReviewJudgmentFile | ReviewJudgmentFile[];
	if (Array.isArray(judgments)) {
		throw new Error(
			`the judgments of ${resolve(options.judgments)} name no packet: write the identity of the packet of this run into them`,
		);
	}
	// The groups of a packet carry the positional ids of its shuffle, so the
	// judgments have to name the packet they belong to.
	try {
		assertJudgmentsMatchPacket(
			buildPacket(artifact, key.seed ?? "pilot").packet.id,
			judgments,
		);
	} catch {
		throw new Error(
			`the judgments of ${resolve(options.judgments)} belong to another packet: rebuild them from the packet of this run`,
		);
	}
	const review = applyJudgments(
		key,
		judgments.judgments,
		artifact.threshold.requiredGain,
	);
	const { recommendation, reasons } = recommendationOf(artifact, review);

	const result = {
		recommendation,
		reasons,
		metric: {
			gain: artifact.threshold.gain,
			passed: artifact.threshold.passed,
			unsupportedOk: artifact.threshold.unsupportedOk,
			falseAnswersOk: artifact.threshold.falseAnswersOk,
		},
		review,
	};
	writeFileSync(resolve(options.out), `${JSON.stringify(result, null, 2)}\n`);
	process.stdout.write(
		`[ontology-review] the review judged ${review.judged} answer(s), the gain is ${review.gain} (needed ${review.requiredGain})\n`,
	);
	process.stdout.write(
		`[ontology-review] the recommendation of the pilot is ${recommendation}\n`,
	);
	for (const groupId of review.incomplete) {
		process.stdout.write(
			`[ontology-review] the judgments of ${groupId} do not cover every answer of the group\n`,
		);	}
	for (const reason of reasons) {
		process.stdout.write(`[ontology-review] ${reason}\n`);
	}
}

/**
 * The command runs only when the file is the entry point of the process.
 */
function isEntryPoint(): boolean {
	const script = process.argv[1];
	if (script === undefined) return false;
	return import.meta.url === new URL(`file://${resolve(script)}`).href;
}

if (isEntryPoint()) {
	main();
}

export type { ReviewPacket };
