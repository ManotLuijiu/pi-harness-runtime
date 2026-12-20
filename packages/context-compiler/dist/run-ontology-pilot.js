/**
 * Ontology Anything pilot - entry point
 *
 * An opt-in, local run of the pilot:
 *
 * ```bash
 * bun packages/context-compiler/src/run-ontology-pilot.ts \
 *   --cli ~/.pi-harness-runtime/pilot/ontology-anything/bin/ontology-anything \
 *   --query INC-17
 * ```
 *
 * The run is disposable: it writes its state under
 * `~/.pi-harness-runtime/pilot/ontology-anything/` and never touches
 * `~/.pi/okf/`.
 */
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { DEFAULT_CLI_PATH, expandHome } from "./ontology/extract.js";
import { defaultStatePath, runPilot } from "./ontology/pilot.js";
function parseArgs(argv) {
    const options = {
        cliPath: expandHome(DEFAULT_CLI_PATH),
        maximumTokens: 8_000,
        rawOnly: false,
        statePath: defaultStatePath(),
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
            case "--query":
                options.query = next();
                break;
            case "--revision":
                options.revision = next();
                break;
            case "--budget":
                options.maximumTokens = Number.parseInt(next(), 10);
                break;
            case "--raw":
                options.rawOnly = true;
                break;
            case "--out":
                options.out = resolve(next());
                break;
            case "--state":
                options.statePath = resolve(next());
                break;
            case "--help":
            case "-h":
                printUsage();
                process.exit(0);
                break;
            default:
                break;
        }
    }
    return options;
}
function printUsage() {
    process.stdout.write([
        "Usage: run-ontology-pilot [options]",
        "",
        "  --cli <path>       the pinned Ontology Anything CLI",
        "  --corpus <dir>     the corpus root",
        "  --query <id|name>  the entity of the relationship lookup",
        "  --revision <rev>   the revision of the exports, e.g. rev2",
        "  --budget <tokens>  the token budget of the compilation",
        "  --raw              run with the raw documents only",
        "  --out <file>       write the report as JSON",
        "  --state <file>     the file that holds the fact ids of the last run",
        "",
    ].join("\n"));
}
async function main() {
    const options = parseArgs(process.argv.slice(2));
    const result = await runPilot(options);
    const lines = [];
    lines.push(`[ontology-pilot] corpus: ${result.corpusRoot}`);
    if (result.status === "unavailable") {
        lines.push(`[F] extraction unavailable: ${result.reason ?? "unknown"}`);
        lines.push("[I] the raw-document run still works; use --raw to skip the extraction");
    }
    else {
        lines.push(`[P] facts: ${result.facts.length} admitted, ${result.diagnostics.length} excluded`);
    }
    if (result.lookup) {
        lines.push(`[P] lookup: ${result.lookup.match.kind} ${result.lookup.match.candidates.join(", ")} -> ${result.lookup.hops} hops, ${result.lookup.factIds.length} facts`);
        if (result.lookup.match.ambiguous) {
            lines.push(`[W] ambiguous display name, the ids stay distinct: ${result.lookup.match.candidates.join(", ")}`);
        }
    }
    if (result.compiled) {
        lines.push(`[P] compiled: ${result.compiled.items.length} items, ${result.compiled.estimatedTokens} tokens, ${result.compiled.omitted.length} omitted`);
    }
    if (result.removedFacts.length > 0) {
        lines.push(`[P] obsolete facts removed: ${result.removedFacts.length} (${result.removedFacts.join(", ")})`);
    }
    if (result.addedFacts.length > 0) {
        lines.push(`[P] new facts: ${result.addedFacts.length}`);
    }
    lines.push(`[P] timings: extraction ${result.timings.extractionMs} ms, compile ${result.timings.compileMs} ms`);
    for (const diagnostic of result.diagnostics) {
        lines.push(`[I] excluded ${diagnostic.code}: ${diagnostic.message} (${diagnostic.sourcePath})`);
    }
    process.stdout.write(`${lines.join("\n")}\n`);
    if (options.out) {
        writeFileSync(options.out, `${JSON.stringify({
            status: result.status,
            reason: result.reason,
            facts: result.facts.map((fact) => ({
                id: fact.id,
                type: fact.type,
                kind: fact.kind,
                sourcePath: fact.sourcePath,
                startLine: fact.startLine,
                endLine: fact.endLine,
                evidence: fact.evidence,
            })),
            diagnostics: result.diagnostics,
            lookup: result.lookup,
            compiled: result.compiled
                ? {
                    items: result.compiled.items.map((item) => ({
                        id: item.id,
                        kind: item.kind,
                        trust: item.trust,
                        source: item.source,
                        estimatedTokens: item.estimatedTokens,
                    })),
                    estimatedTokens: result.compiled.estimatedTokens,
                    omitted: result.compiled.omitted,
                }
                : undefined,
            removedFacts: result.removedFacts,
            addedFacts: result.addedFacts,
            timings: result.timings,
            command: result.command,
        }, null, 2)}\n`);
        process.stdout.write(`[ontology-pilot] report: ${options.out}\n`);
    }
}
await main();
//# sourceMappingURL=run-ontology-pilot.js.map