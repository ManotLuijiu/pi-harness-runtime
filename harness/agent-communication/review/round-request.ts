/**
 * The request of a round.
 *
 * The first round of a task asks the whole question: the diff of the
 * task and the requirements. Every round after it has a smaller
 * question: the change since the last round and the answer of the agent
 * to every finding of the last round.
 *
 * A new full review in every round finds new things every time and
 * never ends. The later rounds therefore see less: the reviewer reads
 * what changed and the answers, and it judges whether each finding is
 * fixed and whether the new change has a defect of its own.
 *
 * The third round is the last one. The reviewer names two fields for
 * every finding that is still open - the impact of the finding and how
 * it compares with the code of `develop` - and the rule of the owner
 * reads them. The agent may not fill them in.
 */

/**
 * One finding of an earlier round.
 */
export interface RoundFinding {
	/** The id of the finding inside the review. */
	id: string;
	/** How bad the finding is. */
	severity: string;
	/** The file the finding is about. */
	path: string;
	/** The concrete evidence of the finding. */
	evidence: string;
	/** The proposed repair. */
	fix: string;
	/**
	 * The answer of the agent to this finding.
	 *
	 * The answer belongs to the finding of the job that delivered it:
	 * two parts of a split change may name their findings with the same
	 * id, and the answer of one of them is not the answer of the other.
	 */
	answer?: RoundAnswer;
}

/**
 * The answer of the agent about one finding.
 */
export interface RoundAnswer {
	/** The id of the finding the answer is about. */
	findingId: string;
	/** What the agent decided. */
	disposition: "confirmed" | "rejected" | "needs_check";
	/** Why the agent decided that. */
	note?: string;
	/** The check of the finding against the code of the workspace. */
	check?: {
		path: string;
		line?: number;
		result: string;
		note?: string;
	};
}

/**
 * Everything the instruction of a round is built from.
 */
export interface RoundInput {
	/** The number of the round, from 1 to 3. */
	round: number;
	/** The number of the round before it, when there was one. */
	previousRound?: number;
	/** The files that changed since the last round. */
	changedFiles: string[];
	/** The manifest of the change since the last round. */
	manifest: string[];
	/** The findings of the last round, each with the answer to it. */
	findings: RoundFinding[];
}

/**
 * The words of an answer.
 */
function answerWords(answer: RoundAnswer): string {
	// A confirmation says that the finding is a defect. It is not a
	// proof that the defect is repaired, and the reviewer is told what
	// the agent knows.
	const disposition =
		answer.disposition === "confirmed"
			? "confirmed: the finding is a defect"
			: answer.disposition === "rejected"
				? "rejected: the code is right there"
				: "not checked yet";
	const note = answer.note ? ` - ${answer.note}` : "";
	const check = answer.check
		? ` (checked ${answer.check.path}${answer.check.line ? `:${answer.check.line}` : ""}: ${answer.check.result}${
				answer.check.note ? `, ${answer.check.note}` : ""
			})`
		: "";
	return `${disposition}${note}${check}`;
}

/**
 * The instruction of a round.
 *
 * The instruction of the first round names the round and asks the whole
 * question. The instruction of a later round names the change since the
 * last round and the answer to every finding, and it asks the reviewer
 * to judge the findings that are still open.
 *
 * The instruction carries no patch: the patch of the change since the last
 * round is the patch of the review, and the limit of a patch applies to
 * it. A second copy of that patch in the instruction would give the prompt
 * of a round two patches, and the limit of a patch would apply to neither
 * of them alone.
 */
export function roundInstruction(input: RoundInput): string {
	const lines: string[] = [];
	if (input.round === 1) {
		lines.push(
			"This is the first round of the review of this task: judge the whole change and every real defect that it introduces.",
		);
	} else {
		const previous = input.previousRound ?? input.round - 1;
		lines.push(
			`This is round ${input.round} of the review of this task. The question of this round is smaller: judge whether the findings of round ${previous} are fixed and whether the change since then has a defect of its own.`,
		);
		lines.push("");
		lines.push(`The files that changed since round ${previous}:`);
		lines.push(
			...(input.changedFiles.length > 0
				? input.changedFiles.map((file) => `  - ${file}`)
				: ["  (no file of the scope changed)"]),
		);
		lines.push("");
		lines.push("The manifest of the change since the last round:");
		lines.push(...(input.manifest.length > 0 ? input.manifest : ["  (the change is empty)"]));
		lines.push("");
		if (input.findings.length > 0) {
			lines.push(`The findings of round ${previous} and the answer of the agent to each of them:`);
			for (const finding of input.findings) {
				lines.push(`  ${finding.id} (${finding.severity}, ${finding.path}): ${finding.evidence}`);
				lines.push(
					finding.answer
						? `    the agent: ${answerWords(finding.answer)}`
						: "    the agent: the finding was not checked yet",
				);
			}
			lines.push("");
		}
		lines.push(
			"Answer about the change since the last round and about the findings that are still open. Do not repeat a finding that is fixed.",
		);
	}

	if (input.round >= 3) {
		lines.push("");
		lines.push(
			"This is the last round of this task. For every finding that is still open, name two more fields:",
		);
		lines.push('  "impact": "data-loss" | "security" | "crash" | "other"');
		lines.push('  "comparedWithDevelop": "worse" | "not-worse" | "unknown"');
		lines.push(
			"The impact says what the finding can do, and the comparison says how the code compares with the code of develop. Use \"unknown\" when you cannot compare.",
		);
	}

	return lines.join("\n");
}
