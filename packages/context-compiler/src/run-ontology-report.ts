/**
 * Ontology Anything pilot - report
 *
 * Writes the result section of the pilot document from the score artifact of
 * a run. The document therefore always reports the artifact that the verdict
 * was taken from.
 *
 * ```bash
 * bun packages/context-compiler/src/run-ontology-report.ts \
 *   --artifact ~/.pi-harness-runtime/pilot/ontology-anything/runs/model-3x.json \
 *   --review ~/.pi-harness-runtime/pilot/ontology-anything/review/review.json
 * ```
 */

import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import {
	assertReviewMatchesArtifact,
	renderResultSection,
	renderTranscript,
	replaceExample,
	replaceResultSection,
	type ReviewSummary,
	type ScoreArtifact,
} from "./ontology/report.js";

/** The default place of the document of the pilot. */
const DEFAULT_README =
	"packages/context-compiler/pilot/ontology-anything/README.md";

interface Options {
	artifact: string;
	readme: string;
	review?: string;
}

function parseArgs(argv: string[]): Options {
	const options: Options = { artifact: "", readme: DEFAULT_README };
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index];
		const next = () => argv[++index] ?? "";
		if (arg === "--artifact") options.artifact = resolve(next());
		else if (arg === "--readme") options.readme = resolve(next());
		else if (arg === "--review") options.review = resolve(next());
	}
	if (!options.artifact) {
		throw new Error(
			"the report needs the score artifact: --artifact <path to the artifact>",
		);
	}
	return options;
}

function main(): void {
	const options = parseArgs(process.argv.slice(2));
	const artifact = JSON.parse(
		readFileSync(options.artifact, "utf8"),
	) as ScoreArtifact;
	const document = readFileSync(options.readme, "utf8");
	const review =
		options.review === undefined
			? undefined
			: (JSON.parse(
					readFileSync(options.review, "utf8"),
				) as ReviewSummary);
	// A review of another run would judge the wrong answers, so it is
	// refused before it can be published with the artifact. The reason of
	// the refusal is kept, because it names what does not match.
	if (review !== undefined) {
		try {
			assertReviewMatchesArtifact(review, artifact);
		} catch (error) {
			throw new Error(
				`the review of ${options.review} does not belong to the artifact of ${options.artifact}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
	const updated = replaceExample(
		replaceResultSection(document, renderResultSection(artifact, review)),
		renderTranscript(artifact),
	);
	writeFileSync(options.readme, updated);
	process.stdout.write(
		`[ontology-report] the result section of ${options.readme} was written from ${options.artifact}\n`,
	);
}

/**
 * The command runs only when the file is the entry point of the process.
 *
 * A module that is imported by another one must not write a document.
 */
function isEntryPoint(): boolean {
	const script = process.argv[1];
	return script !== undefined && import.meta.url === pathToFileURL(script).href;
}

if (isEntryPoint()) {
	main();
}
