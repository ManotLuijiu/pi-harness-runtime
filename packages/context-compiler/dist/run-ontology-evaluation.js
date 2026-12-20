/**
 * Ontology Anything pilot - evaluation
 *
 * Answers the twenty pre-labelled questions twice: with the raw documents and
 * with the raw documents plus the extracted facts. Both arms use the same
 * answer model, the same prompt and the same total context budget.
 *
 * ```bash
 * bun packages/context-compiler/src/run-ontology-evaluation.ts --answerer model
 * ```
 */
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { extractiveAnswer } from "./ontology/answer-extractive.js";
import { modelAnswerer } from "./ontology/answer-model.js";
import { DEFAULT_CLI_PATH, expandHome } from "./ontology/extract.js";
import { runEvaluation } from "./ontology/evaluate.js";
import { automaticRecommendationLine } from "./ontology/report.js";
function parseArgs(argv) {
    const options = {
        cliPath: expandHome(DEFAULT_CLI_PATH),
        maximumTokens: 8_000,
        answerer: "extractive",
        repetitions: 3,
    };
    for (let index = 0; index < argv.length; index++) {
        const arg = argv[index];
        const next = () => argv[++index] ?? "";
        switch (arg) {
            case "--cli":
                options.cliPath = expandHome(next());
                break;
            case "--corpus":
                options.corpusRoot = resolve(next());
                break;
            case "--budget":
                options.maximumTokens = Number.parseInt(next(), 10);
                break;
            case "--answerer":
                options.answerer = next() === "model" ? "model" : "extractive";
                break;
            case "--revision":
                options.revision = next();
                break;
            case "--out":
                options.out = resolve(next());
                break;
            case "--repeat":
                options.repetitions = Math.max(1, Number.parseInt(next(), 10) || 1);
                break;
            default:
                break;
        }
    }
    return options;
}
function report(arm) {
    const lines = [];
    lines.push(`[${arm.arm}] correctly cited: ${arm.correctlyCited}/20 (answered with support: ${arm.answered}/20, repetitions: ${arm.repetitions}, per repetition: ${arm.perRepetition.join(", ")})`);
    for (const [type, counts] of Object.entries(arm.byType)) {
        lines.push(`[${arm.arm}] ${type}: ${counts.correct}/${counts.total}`);
    }
    lines.push(`[${arm.arm}] unsupported claims: ${arm.unsupportedClaims}`);
    lines.push(`[${arm.arm}] missing citations: ${arm.missingCitations}`);
    lines.push(`[${arm.arm}] wrong citations: ${arm.wrongCitations}`);
    lines.push(`[${arm.arm}] false answers to unanswerable questions: ${arm.falseAnswers}`);
    lines.push(`[${arm.arm}] context tokens: ${arm.contextTokens}`);
    lines.push(`[${arm.arm}] model calls: ${arm.modelCalls}`);
    lines.push(`[${arm.arm}] cost: $${arm.costUsd.toFixed(6)}`);
    return lines;
}
async function main() {
    const options = parseArgs(process.argv.slice(2));
    const result = await runEvaluation({
        cliPath: options.cliPath,
        corpusRoot: options.corpusRoot,
        maximumTokens: options.maximumTokens,
        revision: options.revision,
        repetitions: options.repetitions,
        answerer: options.answerer === "model" ? modelAnswerer() : extractiveAnswer,
    });
    const lines = [];
    lines.push(`[ontology-evaluation] answerer: ${result.answerer}`);
    lines.push(`[ontology-evaluation] extraction: ${result.extraction.status}, ${result.extraction.facts} facts, ${result.extraction.diagnostics} excluded, ${result.extraction.durationMs} ms`);
    if (result.extraction.reason) {
        lines.push(`[ontology-evaluation] extraction reason: ${result.extraction.reason}`);
    }
    lines.push(...report(result.raw));
    lines.push(...report(result.facts));
    lines.push(`[ontology-evaluation] gain: ${result.threshold.gain} (needed ${result.threshold.requiredGain}), unsupported ok: ${result.threshold.unsupportedOk}, false answers ok: ${result.threshold.falseAnswersOk}`);
    lines.push(automaticRecommendationLine(result.recommendation));
    for (const miss of result.misses) {
        lines.push(`[I] miss ${miss.id} (${miss.cause}): ${miss.prompt}`);
    }
    process.stdout.write(`${lines.join("\n")}\n`);
    if (options.out) {
        writeFileSync(options.out, `${JSON.stringify({
            answerer: result.answerer,
            systemPrompt: result.systemPrompt,
            threshold: result.threshold,
            recommendation: result.recommendation,
            extraction: result.extraction,
            misses: result.misses,
            raw: result.raw,
            facts: result.facts,
            questions: result.questions,
        }, null, 2)}\n`);
        process.stdout.write(`[ontology-evaluation] scores: ${options.out}\n`);
    }
}
await main();
//# sourceMappingURL=run-ontology-evaluation.js.map