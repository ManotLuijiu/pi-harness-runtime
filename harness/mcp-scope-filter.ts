/**
 * The filter of the REA surface of the prompt of Pi.
 *
 * The exclusion of REA has two layers. The connector of the harness refuses
 * the server before it creates a transport, and this filter removes the
 * surface of REA that another owner registered: the declarations of the
 * tools of REA and the text of the sections that name the server.
 *
 * The filter works on the transcript of the session, at the boundary where
 * the provider reads it: the leading system message carries the prompt of
 * the model, the declarations of the tools and the sections of the prompt,
 * and the provider reads the prompt and the initial tools from it. A server
 * that another extension registered cannot be unregistered through the
 * ownership-scoped API of Pi, so the transcript is the place where the
 * exclusion is certain.
 *
 * The filter keeps everything that is not REA: the other tools, the other
 * namespaces, the other sections and the text of the sections that remain.
 */

/** The name of the section that names the namespaces of the tools. */
export const CODEMODE_SECTION = "codemode";

/** The name of the section that names the servers of the session. */
export const MCP_SERVERS_SECTION = "mcp_servers";

/**
 * The text that names the namespace of REA or one of its tools.
 *
 * The namespace is "mcp__rea" and the tools of the namespace carry it as a
 * prefix with two underscores. A different server whose name begins with
 * "mcp__rea" (a server "mcp__reader") is not REA, so the name must not be
 * followed by a letter or a digit.
 */
const REA_MENTION = /mcp__rea(?![A-Za-z0-9_])|mcp__rea__/i;

/** A line that names a namespace of the section. */
const NAMESPACE_LINE = /^- [A-Za-z0-9_]+(?:: |$| \()/;

/** The line that ends the description of a tool and starts its declaration. */
const DECLARATION_MARKER = "codemode tool declaration:";

/**
 * Whether the text names the namespace of REA or one of its tools.
 *
 * @param text The text to read
 * @returns Whether the text names REA
 */
export function mentionsRea(text: string): boolean {
	return typeof text === "string" && REA_MENTION.test(text);
}

/**
 * Whether the entry of a tool belongs to REA.
 *
 * @param entry The entry of the declaration of a tool
 * @returns Whether the tool belongs to REA
 */
function isReaToolEntry(entry: unknown): boolean {
	if (typeof entry === "string") {
		return mentionsRea(entry);
	}
	if (!entry || typeof entry !== "object") {
		return false;
	}
	const name = (entry as { name?: unknown }).name;
	return typeof name === "string" && mentionsRea(name);
}

/**
 * The end of the block of a declaration.
 *
 * A block begins with the heading of a tool and carries its description and
 * its declaration. The description may hold a list of its own, so the end of
 * the block is not the next line that begins with a dash: the block ends
 * after the fence of the declaration that the sample of the tool closes.
 *
 * @param lines The lines of the section
 * @param start The line of the heading of the block
 * @returns The line after the block
 */
function declarationBlockEnd(lines: string[], start: number): number {
	let index = start + 1;
	let sawMarker = false;
	let inFence = false;
	for (; index < lines.length; index++) {
		const line = lines[index];
		if (line.startsWith("### ")) {
			return index;
		}
		if (!sawMarker) {
			if (line.trim() === DECLARATION_MARKER) {
				sawMarker = true;
			}
			continue;
		}
		const trimmed = line.trim();
		if (!inFence) {
			if (trimmed.startsWith("```")) {
				inFence = true;
			}
			continue;
		}
		if (trimmed.startsWith("```")) {
			return index + 1;
		}
	}
	return lines.length;
}

/**
 * The names of the tools that the line of the unlisted tools names.
 *
 * @param line The line
 * @returns The names
 */
function toolListOf(line: string): string[] {
	const prefix = "Tools scripts can call:";
	const rest = line.slice(prefix.length).trim();
	if (rest.length === 0) {
		return [];
	}
	return rest.split(",").map((name) => name.trim());
}

/**
 * The codemode section without REA.
 *
 * The section names the namespaces of the tools that scripts can call, with
 * the declaration of the tools that fit the budget of the section. The
 * namespace of REA and the blocks of the tools of REA are removed; the other
 * namespaces, the other declarations and the text of the section stay.
 *
 * @param text The section
 * @returns The section without REA
 */
export function stripReaFromCodemodeSection(text: string): string {
	if (!mentionsRea(text)) {
		return text;
	}
	const lines = text.split("\n");
	const kept: string[] = [];
	let index = 0;
	while (index < lines.length) {
		const line = lines[index];
		if (line.startsWith("### ")) {
			const end = declarationBlockEnd(lines, index);
			if (!mentionsRea(line)) {
				kept.push(...lines.slice(index, end));
			}
			index = end;
			continue;
		}
		if (NAMESPACE_LINE.test(line)) {
			if (!mentionsRea(line)) {
				kept.push(line);
			}
			index++;
			continue;
		}
		if (line.startsWith("Tools scripts can call:")) {
			const names = toolListOf(line).filter((name) => !mentionsRea(name));
			kept.push(
				names.length > 0
					? `Tools scripts can call: ${names.join(", ")}`
					: "",
			);
			index++;
			continue;
		}
		kept.push(line);
		index++;
	}
	return kept.join("\n");
}

/**
 * The servers section without REA.
 *
 * The section names every server that the codemode section does not name,
 * with how its tools are reached. The line of REA is removed; the other
 * servers and the count of the servers that the section left out stay.
 *
 * @param text The section
 * @returns The section without REA
 */
export function stripReaFromServersSection(text: string): string {
	if (!mentionsRea(text)) {
		return text;
	}
	const lines = text.split("\n");
	const kept = lines.filter(
		(line) => !(NAMESPACE_LINE.test(line) && mentionsRea(line)),
	);
	return kept.join("\n");
}

/**
 * The section without REA, by the name of the section.
 *
 * @param name The name of the section
 * @param text The section
 * @returns The section without REA
 */
export function stripReaFromSection(name: string, text: string): string {
	if (name === CODEMODE_SECTION) {
		return stripReaFromCodemodeSection(text);
	}
	if (name === MCP_SERVERS_SECTION) {
		return stripReaFromServersSection(text);
	}
	return text;
}

/** The system message of the transcript, as the filter reads it. */
export interface ProviderSystemMessageLike {
	role?: unknown;
	content?: unknown;
	sections?: Record<string, unknown>;
	toolsAdded?: unknown[];
	toolsRemoved?: unknown[];
	[key: string]: unknown;
}

/**
 * The system message without the surface of REA.
 *
 * The message keeps its shape: the same object when it carries no REA, and a
 * copy with the declarations of the tools of REA and the text of the sections
 * that name REA removed.
 *
 * @param message The message of the transcript
 * @returns The message without REA
 */
export function filterReaSystemMessage(
	message: ProviderSystemMessageLike,
): ProviderSystemMessageLike {
	if (!message || typeof message !== "object") {
		return message;
	}
	const result: ProviderSystemMessageLike = { ...message };
	let changed = false;
	if (Array.isArray(result.toolsAdded)) {
		const kept = result.toolsAdded.filter((tool) => !isReaToolEntry(tool));
		if (kept.length !== result.toolsAdded.length) {
			result.toolsAdded = kept;
			changed = true;
		}
	}
	if (Array.isArray(result.toolsRemoved)) {
		const kept = result.toolsRemoved.filter(
			(tool) => !isReaToolEntry(tool),
		);
		if (kept.length !== result.toolsRemoved.length) {
			result.toolsRemoved = kept;
			changed = true;
		}
	}
	if (result.sections && typeof result.sections === "object") {
		const sections: Record<string, unknown> = { ...result.sections };
		let sectionsChanged = false;
		for (const [name, value] of Object.entries(sections)) {
			if (typeof value !== "string") {
				continue;
			}
			const stripped = stripReaFromSection(name, value);
			if (stripped !== value) {
				sections[name] = stripped;
				sectionsChanged = true;
			}
		}
		if (sectionsChanged) {
			result.sections = sections;
			changed = true;
		}
	}
	return changed ? result : message;
}

/**
 * The transcript without the surface of REA.
 *
 * @param messages The messages of the transcript
 * @returns The messages without REA
 */
export function filterReaMessages(messages: unknown[]): unknown[] {
	if (!Array.isArray(messages)) {
		return messages;
	}
	let changed = false;
	const filtered = messages.map((message) => {
		const next = filterReaSystemMessage(
			message as ProviderSystemMessageLike,
		);
		if (next !== message) {
			changed = true;
		}
		return next;
	});
	return changed ? filtered : messages;
}
