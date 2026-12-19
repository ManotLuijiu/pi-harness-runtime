/**
 * Resolve the relative imports of a published file.
 *
 * The published package is a single app: every internal package lives in
 * `packages/<name>/` and the runtime reaches it through relative paths. A
 * relative import that does not resolve is a broken module graph, and a
 * consumer finds out when the import runs - long after the release.
 *
 * The check that used to guard this only followed specifiers that contained
 * "packages/", so an import inside a package (`./locks.js`) was never
 * looked at, and the compiled output was never scanned at all. That gap
 * let a package whose entry point could not be imported ship.
 *
 * The rules:
 *
 *   1. A TYPE-only import is erased at runtime, so it does not need a
 *      runtime target. It is skipped.
 *   2. Comments are removed before the scan, so a commented-out import is
 *      not a broken import. The same holds for text inside a string or a
 *      template literal: documentation that shows an import is not an
 *      import.
 *   3. A relative import resolves when the target file exists:
 *        - the specifier as written (`./x.js` -> `x.js`),
 *        - the TypeScript source of a `.js` specifier (`./x.js` -> `x.ts`),
 *          because the compiler and the Bun runtime map it, or
 *        - a directory entry point (`./x` -> `x/index.js`).
 *   4. A PUBLISHED importer must reach a file that is PUBLISHED: a
 *      consumer never sees the repository. The harness tree ships as
 *      TypeScript source, so a published `.ts` file is a runtime artifact
 *      like a compiled one. A TypeScript source that is NOT published is
 *      resolved by the compiler before it ships, so it may reach a source
 *      file in the repository.
 *   5. A bare import that names a WORKSPACE package cannot resolve: the
 *      workspace packages ship inside this one tarball and are never
 *      installed as separate packages, so the name does not exist at
 *      runtime. Such an import must point at the built artifact instead.
 */

import { existsSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";

/** The quoting state of the scanner. */
type Quote = "" | '"' | "'" | "`";

/** A source with its comments removed and its string content marked. */
export interface ScannedSource {
	/** The source without its comments. */
	code: string;
	/**
	 * Whether the character at the given index of {@link code} is code.
	 *
	 * The content of a string or a template literal is not code, so an
	 * import that only appears inside one is documentation, not an import.
	 */
	isCodeAt: (index: number) => boolean;
}

/**
 * Remove the comments from a source file and mark its string content.
 *
 * A string or a template literal may contain something that looks like a
 * comment, so the scanner tracks the quoting state instead of using a
 * regular expression.
 */
export function scanSource(source: string): ScannedSource {
	let code = "";
	const isCode: boolean[] = [];
	let i = 0;
	let quote: Quote = "";

	const emit = (char: string, isCodeChar: boolean) => {
		code += char;
		isCode.push(isCodeChar);
	};

	while (i < source.length) {
		const char = source[i];
		const next = source[i + 1];

		if (quote) {
			// The content of a literal is not code. The quotes are.
			emit(char, char === quote && source[i - 1] !== "\\");
			if (char === "\\") {
				// An escaped character cannot end the literal.
				emit(next ?? "", false);
				i += 2;
				continue;
			}
			if (char === quote) quote = "";
			i += 1;
			continue;
		}

		if (char === '"' || char === "'" || char === "`") {
			quote = char;
			emit(char, true);
			i += 1;
			continue;
		}

		if (char === "/" && next === "/") {
			// A line comment runs to the end of the line.
			while (i < source.length && source[i] !== "\n") i += 1;
			continue;
		}

		if (char === "/" && next === "*") {
			// A block comment runs to its closing marker.
			const end = source.indexOf("*/", i + 2);
			if (end === -1) {
				i = source.length;
				break;
			}
			// Keep the newlines, so a line number stays meaningful.
			for (let k = i; k < end; k += 1) {
				if (source[k] === "\n") emit("\n", false);
			}
			i = end + 2;
			continue;
		}

		emit(char, true);
		i += 1;
	}

	return { code, isCodeAt: (index: number) => isCode[index] === true };
}

/**
 * Remove the comments from a source file.
 */
export function stripComments(source: string): string {
	return scanSource(source).code;
}

/**
 * The keyword of a static import or of a re-export.
 *
 * The keyword starts a statement: it stands at the beginning of the
 * code, or after a newline or a semicolon. The clause of the statement
 * is read by the scanner, so the keyword is only the place to start.
 */
const STATIC_KEYWORD = /(?:^|[\n;])[ \t]*(import|export)\b/g;

/** The DYNAMIC import form that carries a specifier. */
const DYNAMIC_IMPORT_PATTERNS: RegExp[] = [
	// import("...") (dynamic)
	/import\s*\(\s*["']([^"']+)["']\s*\)/g,
];

/**
 * Every VALUE import of a source file.
 *
 * A type-only import is skipped: `import type { X } from "..."` is erased
 * by the compiler and never reaches the runtime. An import that only
 * appears inside a string or a template literal is skipped as well: that
 * is documentation, not an import.
 */
export function extractValueImports(source: string): string[] {
	return [
		...collectStaticSpecifiers(source),
		...collectSpecifiers(source, DYNAMIC_IMPORT_PATTERNS),
	];
}

/**
 * Every STATIC value import of a source file.
 *
 * A dynamic import is a different thing: it is resolved when the code
 * reaches it, so a module that loads one at run time may be an optional
 * dependency. A static import is resolved when the module is loaded, so
 * the package must carry it.
 */
export function extractStaticValueImports(source: string): string[] {
	return collectStaticSpecifiers(source);
}

/** The clause of a static import. */
interface ImportClause {
	/** The specifier that the clause names. */
	specifier: string;
	/** The clause is a type-only clause, which the compiler erases. */
	typeOnly: boolean;
}

/**
 * Every static value import of a source file.
 *
 * The clause of an import is read as the grammar of the language reads
 * it:
 *
 *   - a block of named bindings may hold newlines and quoted names, and
 *     a quoted name may hold a brace,
 *   - a literal in the clause is a literal: the clause never reaches
 *     into it, so a template literal that shows an import is not one,
 *   - a newline outside the braces ends the clause, unless the bindings
 *     of the import or its `from` continue on the next line, so the
 *     clause never reaches into the statement that follows it.
 */
function collectStaticSpecifiers(source: string): string[] {
	const { code, isCodeAt } = scanSource(source);
	const specifiers: string[] = [];
	for (const match of code.matchAll(STATIC_KEYWORD)) {
		const keyword = match[1];
		const at = match.index + match[0].length - keyword.length;
		// The keyword has to stand in the code: an import that only
		// appears inside a literal is documentation.
		if (!isCodeAt(at)) continue;
		const clause = readImportClause(code, at + keyword.length);
		if (clause === undefined) continue;
		// `type` marks an import that the compiler erases.
		if (clause.typeOnly) continue;
		if (clause.specifier.length === 0) continue;
		specifiers.push(clause.specifier);
	}
	return [...new Set(specifiers)];
}

/**
 * The place where a clause of an import continues after a newline.
 *
 * The bindings of an import and the `from` of its statement may stand on
 * two lines. Only a comma, a block of named bindings or the `from` itself
 * continues the clause, so a newline before anything else ends the clause
 * and the reader never reaches into the statement that follows the import.
 *
 * @param code The source of the file.
 * @param at The place of the newline.
 * @returns The place of the token that continues the clause, or undefined
 *   when the clause ends at that newline.
 */
function continuesClause(code: string, at: number): number | undefined {
	let i = at;
	while (i < code.length && isSpace(code[i])) i += 1;
	if (i >= code.length) return undefined;
	const char = code[i];
	if (char === "," || char === "{") return i;
	if (isWordChar(char)) {
		const word = readWord(code, i);
		if (word.text === "from") return i;
	}
	return undefined;
}

/**
 * Read the clause of a static import and the specifier that it names.
 *
 * The clause is the part between the keyword and the `from` of the
 * statement, and the specifier is the quoted name that follows it.
 */
function readImportClause(
	code: string,
	start: number,
): ImportClause | undefined {
	let i = start;
	while (i < code.length && isSpace(code[i])) i += 1;
	if (i >= code.length) return undefined;
	// The type marker: `import type X from "..."` is erased by the
	// compiler. The marker is the first word of the clause, and a word
	// named type later in the clause is a name and not a marker.
	let typeOnly = false;
	if (code.startsWith("type", i)) {
		const after = code[i + 4];
		if (after === undefined || isSpace(after)) {
			typeOnly = true;
			i += 4;
			while (i < code.length && isSpace(code[i])) i += 1;
		}
	}
	// A side effect import: import "..."
	if (code[i] === '"' || code[i] === "'") {
		const literal = readLiteral(code, i);
		if (literal === undefined) return undefined;
		return { specifier: literal.text, typeOnly };
	}
	while (i < code.length) {
		const char = code[i];
		if (char === "{") {
			// A block of named bindings: it may hold newlines and quoted
			// names, and a quoted name may hold a brace.
			const end = skipBraceBlock(code, i);
			if (end === undefined) return undefined;
			i = end;
			continue;
		}
		if (char === '"' || char === "'" || char === "`") {
			// A literal in the clause is a literal: the clause never
			// reaches into it.
			const literal = readLiteral(code, i);
			if (literal === undefined) return undefined;
			i = literal.end;
			continue;
		}
		if (char === "\n") {
			// A newline outside the braces ends the clause, unless the
			// bindings of the import or its `from` continue on the next
			// line. The clause of an import may stand on two lines, and a
			// reader that ends it at every newline never sees such an
			// import.
			const next = continuesClause(code, i);
			if (next === undefined) return undefined;
			i = next;
			continue;
		}
		if (char === ";" || char === "}") {
			return undefined;
		}
		if (isWordChar(char)) {
			const word = readWord(code, i);
			if (word.text === "from") {
				return readSpecifier(code, word.end, typeOnly);
			}
			i = word.end;
			continue;
		}
		i += 1;
	}
	return undefined;
}

/**
 * Read the specifier that follows the `from` of an import.
 */
function readSpecifier(
	code: string,
	start: number,
	typeOnly: boolean,
): ImportClause | undefined {
	let i = start;
	while (i < code.length && isSpace(code[i])) i += 1;
	if (i >= code.length) return undefined;
	if (code[i] !== '"' && code[i] !== "'") return undefined;
	const literal = readLiteral(code, i);
	if (literal === undefined) return undefined;
	return { specifier: literal.text, typeOnly };
}

/**
 * The index after the block of named bindings that starts at the given
 * position.
 *
 * The literals inside the block are read as literals, so a quoted name
 * that holds a brace does not end the block.
 */
function skipBraceBlock(code: string, start: number): number | undefined {
	let i = start + 1;
	while (i < code.length) {
		const char = code[i];
		if (char === '"' || char === "'" || char === "`") {
			const literal = readLiteral(code, i);
			if (literal === undefined) return undefined;
			i = literal.end;
			continue;
		}
		if (char === "}") return i + 1;
		i += 1;
	}
	return undefined;
}

/** A literal of a source file. */
interface Literal {
	/** The content of the literal. */
	text: string;
	/** The index after the literal. */
	end: number;
}

/**
 * Read the literal that starts at the given position.
 *
 * An escaped character cannot end the literal, so a literal that holds
 * a quote is read as one literal.
 */
function readLiteral(code: string, start: number): Literal | undefined {
	const quote = code[start];
	let i = start + 1;
	let text = "";
	while (i < code.length) {
		const char = code[i];
		if (char === "\\") {
			text += code[i + 1] ?? "";
			i += 2;
			continue;
		}
		if (char === quote) return { text, end: i + 1 };
		text += char;
		i += 1;
	}
	return undefined;
}

/** The word that starts at the given position. */
function readWord(
	code: string,
	start: number,
): { text: string; end: number } {
	let i = start;
	while (i < code.length && isWordChar(code[i])) i += 1;
	return { text: code.slice(start, i), end: i };
}

/** Is the character whitespace? */
function isSpace(char: string): boolean {
	return char === " " || char === "\t" || char === "\n" || char === "\r";
}

/** The specifiers of the given import forms. */
function collectSpecifiers(source: string, patterns: RegExp[]): string[] {
	const { code, isCodeAt } = scanSource(source);
	const specifiers: string[] = [];

	for (const pattern of patterns) {
		for (const match of code.matchAll(pattern)) {
			// The match must start in code, not inside a literal.
			if (match.index === undefined || !isCodeAt(match.index)) continue;
			// `type` marks an import that the compiler erases.
			if (match[2] && match[2].trim() === "type") continue;
			const specifier = match[3] ?? match[1];
			if (!specifier) continue;
			specifiers.push(specifier);
		}
	}

	return [...new Set(specifiers)];
}

/**
 * Every RELATIVE value import of a source file.
 */
export function extractRelativeValueImports(source: string): string[] {
	return extractValueImports(source).filter((specifier) => specifier.startsWith("."));
}

/**
 * Every BARE value import of a source file.
 *
 * A bare import names a package, not a file in this repository.
 */
export function extractBareImports(source: string): string[] {
	return extractValueImports(source).filter((specifier) => !specifier.startsWith("."));
}

/**
 * Every STATIC bare value import of a source file.
 *
 * A static bare import is a package the module needs when it is loaded.
 * The published package must declare it, or the consumer cannot import
 * the module at all.
 */
export function extractStaticBareImports(source: string): string[] {
	return extractStaticValueImports(source).filter(
		(specifier) => !specifier.startsWith("."),
	);
}

/**
 * The package a specifier names.
 *
 * `@scope/name/sub/path` and `name/sub/path` both name `@scope/name` and
 * `name`.
 */
export function packageNameOf(specifier: string): string {
	if (specifier.startsWith("@")) return specifier.split("/").slice(0, 2).join("/");
	return specifier.split("/")[0];
}

/** Is the character part of an identifier? */
function isWordChar(char: string | undefined): boolean {
	return char !== undefined && /[A-Za-z0-9_$]/.test(char);
}

/**
 * Every `require(...)` call that runs when the module is loaded.
 *
 * The published package is an ES module (`"type": "module"`), and Node has
 * no `require` in an ES module. A `require` in the body of a function is
 * harmless as long as nobody calls that function - but a `require` at the
 * top level of the module throws the moment the module is imported.
 *
 * The scanner walks the code and counts the braces, so it knows whether a
 * call sits inside a function body. The content of a string or a template
 * literal is not code and is skipped.
 */
/**
 * The blocks that are not a function body.
 *
 * A `require` inside one of them still runs when the module is loaded:
 * `if (cond) { require("x") }` is a load time call, not a call that waits
 * for a function to run.
 */
const LOAD_TIME_BLOCK_KEYWORDS =
	/^(?:if|for|while|switch|try|catch|finally|do|else|class|enum)\b/;

/**
 * A `require` call in a source file.
 */
export interface RequireCall {
	/** The module the call names. */
	specifier: string;
	/** Whether the call runs when the module is loaded. */
	moduleScope: boolean;
}

/**
 * Every `require` call of a source file.
 *
 * The scope analysis is textual: a block opens a function scope unless it
 * belongs to a statement that runs at load time, and an arrow function
 * with an expression body ends with its statement.
 */
export function findRequireCalls(source: string): RequireCall[] {
	const { code, isCodeAt } = scanSource(source);
	const calls: RequireCall[] = [];
	let functionDepth = 0;
	let arrowDepth = 0;

	for (let i = 0; i < code.length; i += 1) {
		if (!isCodeAt(i)) continue;
		const char = code[i];
		if (char === "{") {
			if (!opensLoadTimeBlock(code, i)) functionDepth += 1;
			continue;
		}
		if (char === "}") {
			functionDepth -= 1;
			continue;
		}
		if (char === ";" && functionDepth === 0) {
			// The end of a statement ends an arrow function whose body is
			// an expression: `const load = () => require("x");`.
			arrowDepth = 0;
			continue;
		}
		if (char === "=" && code[i + 1] === ">") {
			if (functionDepth === 0) arrowDepth += 1;
			i += 1;
			continue;
		}
		if (!code.startsWith("require", i)) continue;
		if (isWordChar(code[i - 1]) || isWordChar(code[i + 7])) continue;
		let j = i + 7;
		while (j < code.length && /\s/.test(code[j])) j += 1;
		if (code[j] !== "(") continue;
		const end = code.indexOf(")", j);
		const argument = code.slice(j + 1, end === -1 ? j + 1 : end).trim();
		// A call inside a call at the top level still runs at load time.
		const moduleScope = functionDepth === 0 && arrowDepth === 0;
		calls.push({ specifier: unquoteSpecifier(argument), moduleScope });
		i = j;
	}

	return calls;
}

/**
 * Every `require` that runs when the module is loaded.
 *
 * The published package is an ES module and Node has no `require` there:
 * a call at the top level of a module throws the moment the module is
 * imported. A `require` inside a function body only runs when that
 * function runs, so it is not a problem for the import itself.
 */
export function findModuleScopeRequires(source: string): string[] {
	return findRequireCalls(source)
		.filter((call) => call.moduleScope)
		.map((call) => call.specifier);
}

/**
 * Whether the file creates its own `require`.
 *
 * An ES module has no `require`, but a module that builds one with
 * `createRequire` owns a working `require`. Such a file is not broken by
 * a `require` call.
 */
export function hasLocalRequire(source: string): boolean {
	return /(?:const|let|var)\s+require\s*=\s*createRequire\s*\(/.test(source);
}

/**
 * Whether the block that starts at the given position runs at load time.
 *
 * The text between the block and the statement before it names the kind of
 * the block: `try {` is a load time block, `function read() {` is a
 * function scope.
 */
function opensLoadTimeBlock(code: string, braceIndex: number): boolean {
	let start = braceIndex - 1;
	while (start >= 0) {
		const char = code[start];
		if (char === ";" || char === "{" || char === "}") {
			start += 1;
			break;
		}
		start -= 1;
	}
	if (start < 0) start = 0;
	const statement = code.slice(start, braceIndex).trim();
	return LOAD_TIME_BLOCK_KEYWORDS.test(statement);
}

/** Remove the quotes of a module specifier. */
function unquoteSpecifier(specifier: string): string {
	if (specifier.length < 2) return specifier;
	const first = specifier[0];
	const last = specifier[specifier.length - 1];
	if ((first === '"' || first === "'") && first === last) {
		return specifier.slice(1, -1);
	}
	return specifier;
}

/**
 * The files a relative specifier may point at.
 *
 * The candidates are absolute paths, most specific first.
 */
export function importTargetCandidates(
	importer: string,
	specifier: string,
): string[] {
	const base = resolve(dirname(importer), specifier);
	const candidates = [base];
	if (base.endsWith(".js")) candidates.push(`${base.slice(0, -3)}.ts`);
	candidates.push(`${base}.js`, `${base}.ts`);
	candidates.push(`${base}/index.js`, `${base}/index.ts`);
	return [...new Set(candidates)];
}

/** The result of resolving one relative import. */
export interface ResolvedImport {
	ok: boolean;
	/** The file the import points at, when one was found. */
	target?: string;
	/** Why the import does not resolve. */
	reason?: string;
}

/** The options of {@link resolveRelativeImport}. */
export interface ResolveOptions {
	/** Absolute path of the importing file. */
	importer: string;
	/** The relative specifier. */
	specifier: string;
	/** Existence test, overridable for a test. */
	exists?: (path: string) => boolean;
	/** Publication test, overridable for a test. */
	isPublished?: (path: string) => boolean;
}

/**
 * Resolve one relative import.
 */
export function resolveRelativeImport({
	importer,
	specifier,
	exists = existsSync,
	isPublished = () => true,
}: ResolveOptions): ResolvedImport {
	const candidates = importTargetCandidates(importer, specifier);
	const found = candidates.find((candidate) => {
		try {
			return exists(candidate) && statSync(candidate).isFile();
		} catch {
			return false;
		}
	});
	if (!found) {
		return { ok: false, reason: "the target does not exist" };
	}
	// A compiled file has to reach a published file: a consumer never sees
	// the repository. A published TypeScript source is a runtime artifact
	// too - the harness tree ships as TypeScript source - so it has to
	// reach a published file as well. A TypeScript source that is not
	// published is resolved by the compiler before it ships, so it may
	// point at a source file in the repository.
	const isCompiled = /\.(js|mjs|cjs)$/.test(importer);
	const isRuntimeArtifact = isCompiled || isPublished(importer);
	if (isRuntimeArtifact && !isPublished(found)) {
		return { ok: false, target: found, reason: "the target is not published" };
	}
	return { ok: true, target: found };
}
