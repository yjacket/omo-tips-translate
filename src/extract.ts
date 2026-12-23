import { createHash } from "node:crypto";
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, readdirSync } from "node:fs";
import { resolve } from "node:path";

export type TipTemplate = { id: string; en: string; slots: number };

export const POINTER_EN =
	"↳ Want the full story on any tip? Ask about it: the give-me-tips skill has the tour.";
// omo before 5.1.45 printed an em dash where the current pointer has a colon.
export const POINTER_EN_LEGACY =
	"↳ Want the full story on any tip? Ask about it — the give-me-tips skill has the tour.";
export const POINTER_FORMS: readonly string[] = [POINTER_EN, POINTER_EN_LEGACY];
export const PREFIX_EN = "Tip: ";

const NORMALIZE = /\s*\n\s*/g;
const EXPLICIT_SLOT = /\{\d+\}/;

type ParsedLiteral = {
	value: string;
	slots: number;
	end: number;
	explicitSlot: boolean;
};

function decodeEscape(src: string, index: number): { text: string; next: number } {
	// index points at the backslash.
	const ch = src[index + 1];
	if (ch === undefined) return { text: "", next: index + 1 };
	switch (ch) {
		case "n":
			return { text: "\n", next: index + 2 };
		case "r":
			return { text: "\r", next: index + 2 };
		case "t":
			return { text: "\t", next: index + 2 };
		case "b":
			return { text: "\b", next: index + 2 };
		case "f":
			return { text: "\f", next: index + 2 };
		case "v":
			return { text: "\v", next: index + 2 };
		case "0":
			return { text: "\0", next: index + 2 };
		case "\n":
			return { text: "", next: index + 2 };
		case "\r":
			return { text: "", next: src[index + 2] === "\n" ? index + 3 : index + 2 };
		case "x": {
			const hex = src.slice(index + 2, index + 4);
			if (/^[0-9a-fA-F]{2}$/.test(hex)) {
				return { text: String.fromCharCode(Number.parseInt(hex, 16)), next: index + 4 };
			}
			return { text: "x", next: index + 2 };
		}
		case "u": {
			if (src[index + 2] === "{") {
				const close = src.indexOf("}", index + 3);
				if (close !== -1) {
					const hex = src.slice(index + 3, close);
					if (/^[0-9a-fA-F]+$/.test(hex)) {
						const code = Number.parseInt(hex, 16);
						if (code <= 0x10ffff) {
							return { text: String.fromCodePoint(code), next: close + 1 };
						}
					}
				}
				return { text: "u", next: index + 2 };
			}
			const hex = src.slice(index + 2, index + 6);
			if (/^[0-9a-fA-F]{4}$/.test(hex)) {
				return { text: String.fromCharCode(Number.parseInt(hex, 16)), next: index + 6 };
			}
			return { text: "u", next: index + 2 };
		}
		default:
			return { text: ch, next: index + 2 };
	}
}

function skipQuoted(src: string, start: number): number {
	const quote = src[start];
	let i = start + 1;
	while (i < src.length) {
		const ch = src[i];
		if (ch === "\\") {
			i += 2;
			continue;
		}
		if (ch === quote) return i + 1;
		i++;
	}
	return src.length;
}

function skipTemplate(src: string, start: number): number {
	let i = start + 1;
	while (i < src.length) {
		const ch = src[i];
		if (ch === "\\") {
			i += 2;
			continue;
		}
		if (ch === "`") return i + 1;
		if (ch === "$" && src[i + 1] === "{") {
			i = skipExpression(src, i + 2);
			continue;
		}
		i++;
	}
	return src.length;
}

function skipExpression(src: string, start: number): number {
	// start points just after "${".
	let depth = 1;
	let i = start;
	while (i < src.length) {
		const ch = src[i];
		if (ch === '"' || ch === "'") {
			i = skipQuoted(src, i);
			continue;
		}
		if (ch === "`") {
			i = skipTemplate(src, i);
			continue;
		}
		if (ch === "/" && src[i + 1] === "/") {
			const nl = src.indexOf("\n", i + 2);
			i = nl === -1 ? src.length : nl + 1;
			continue;
		}
		if (ch === "/" && src[i + 1] === "*") {
			const close = src.indexOf("*/", i + 2);
			i = close === -1 ? src.length : close + 2;
			continue;
		}
		if (ch === "{") {
			depth++;
		} else if (ch === "}") {
			depth--;
			if (depth === 0) return i + 1;
		}
		i++;
	}
	return src.length;
}

function parseLiteral(src: string, start: number): ParsedLiteral | undefined {
	const quote = src[start];
	if (quote !== '"' && quote !== "'" && quote !== "`") return undefined;
	const template = quote === "`";
	let i = start + 1;
	let value = "";
	let plain = "";
	let slots = 0;

	while (i < src.length) {
		const ch = src[i];
		if (template && ch === "`") {
			return { value, slots, end: i + 1, explicitSlot: EXPLICIT_SLOT.test(plain) };
		}
		if (!template && ch === quote) {
			return { value, slots, end: i + 1, explicitSlot: EXPLICIT_SLOT.test(plain) };
		}
		if (!template && (ch === "\n" || ch === "\r")) return undefined;
		if (ch === "\\") {
			const decoded = decodeEscape(src, i);
			value += decoded.text;
			plain += decoded.text;
			i = decoded.next;
			continue;
		}
		if (template && ch === "$" && src[i + 1] === "{") {
			value += `{${slots}}`;
			slots++;
			i = skipExpression(src, i + 2);
			continue;
		}
		value += ch;
		plain += ch;
		i++;
	}
	return undefined;
}

function readString(src: string, start: number): { value: string; end: number } | undefined {
	const parsed = parseLiteral(src, start);
	if (!parsed) return undefined;
	return { value: parsed.value, end: parsed.end };
}

function hasIdBoundaryBefore(src: string, index: number): boolean {
	if (index === 0) return true;
	return !/[$\w]/.test(src[index - 1]);
}

/**
 * Parses tip definitions from a bundle chunk or a catalog module.
 * Dedupes by id; the first occurrence wins.
 */
export function extractTemplates(source: string): TipTemplate[] {
	const templates: TipTemplate[] = [];
	const seen = new Set<string>();
	let searchFrom = 0;

	while (searchFrom < source.length) {
		const idMatch = /\bid\s*:\s*/g;
		idMatch.lastIndex = searchFrom;
		const match = idMatch.exec(source);
		if (!match) break;
		const idIndex = match.index;
		const afterColon = idIndex + match[0].length;
		searchFrom = afterColon;
		if (!hasIdBoundaryBefore(source, idIndex)) continue;

		const idLiteral = readString(source, afterColon);
		if (!idLiteral || idLiteral.value.length === 0) continue;

		// The render must live in the same object, so bound the search to its
		// closing brace. This keeps huge bundles from being rescanned per id.
		const objectEnd = source.indexOf("}", idLiteral.end);
		if (objectEnd === -1) continue;
		const withinObject = source.slice(idLiteral.end, objectEnd).indexOf("render:");
		if (withinObject === -1) {
			searchFrom = idLiteral.end;
			continue;
		}
		const renderIndex = idLiteral.end + withinObject;

		const arrow = source.indexOf("=>", renderIndex);
		if (arrow === -1) continue;
		let literalStart = arrow + 2;
		while (literalStart < source.length && /\s/.test(source[literalStart])) literalStart++;

		const literal = parseLiteral(source, literalStart);
		if (!literal) {
			searchFrom = arrow + 2;
			continue;
		}

		let after = literal.end;
		while (after < source.length && (source[after] === " " || source[after] === "\t" || source[after] === "\r")) {
			after++;
		}
		const terminator = source[after];
		if (after < source.length && terminator !== "," && terminator !== "}" && terminator !== "\n") {
			searchFrom = literal.end;
			continue;
		}
		if (literal.explicitSlot) {
			searchFrom = literal.end;
			continue;
		}

		const en = literal.value.replace(NORMALIZE, " ").trim();
		if (!en || seen.has(idLiteral.value)) {
			searchFrom = literal.end;
			continue;
		}
		seen.add(idLiteral.value);
		templates.push({ id: idLiteral.value, en, slots: literal.slots });
		searchFrom = literal.end;
	}
	return templates;
}

function listJsFiles(dir: string): string[] {
	if (!existsSync(dir)) return [];
	try {
		return readdirSync(dir)
			.filter((name) => name.endsWith(".js"))
			.sort()
			.map((name) => resolve(dir, name));
	} catch {
		return [];
	}
}

export function findCatalogFiles(runtimeRoot: string): string[] {
	const chunkDir = resolve(runtimeRoot, "dist", "bundle", "chunks");
	const chunks = listJsFiles(chunkDir).filter((file) => {
		try {
			return readFileSync(file, "utf8").includes("_TIPS=[");
		} catch {
			return false;
		}
	});
	if (chunks.length > 0) return chunks;

	const catalogDir = resolve(runtimeRoot, "dist", "modes", "interactive", "tips", "catalog");
	return listJsFiles(catalogDir).filter((file) => /-tips\.js$/.test(file));
}

const REASONING_LEVEL_ID = "reasoning-level-key";

function extractReasoningLevelTemplate(source: string): TipTemplate | undefined {
	const marker = source.indexOf(REASONING_LEVEL_ID);
	if (marker === -1) return undefined;
	const literalStart = source.indexOf("`Tip: ", marker);
	if (literalStart === -1) return undefined;
	const literal = parseLiteral(source, literalStart);
	if (!literal || literal.explicitSlot) return undefined;
	if (!literal.value.startsWith(PREFIX_EN)) return undefined;
	const en = literal.value.slice(PREFIX_EN.length).replace(NORMALIZE, " ").trim();
	if (!en) return undefined;
	return { id: REASONING_LEVEL_ID, en, slots: literal.slots };
}

function findReasoningLevelSource(runtimeRoot: string): string | undefined {
	const chunkDir = resolve(runtimeRoot, "dist", "bundle", "chunks");
	for (const file of listJsFiles(chunkDir)) {
		try {
			const source = readFileSync(file, "utf8");
			if (source.includes(REASONING_LEVEL_ID)) return source;
		} catch {
			// Try the next candidate.
		}
	}
	const noticeFile = resolve(
		runtimeRoot,
		"dist",
		"modes",
		"interactive",
		"tips",
		"reasoning-level-notice.js",
	);
	try {
		return readFileSync(noticeFile, "utf8");
	} catch {
		return undefined;
	}
}

const BINARY_TIP_MARK = ",bindings:[";
const BINARY_WINDOW_PAD = 4096;
const BINARY_MAX_SPAN = 4 * 1024 * 1024;
const BINARY_READ_CHUNK = 8 * 1024 * 1024;

/**
 * The standalone omo binary (`~/.omo/binary-runtime/<version>/omo.exe` beside `package.json`) ships no
 * `dist/`: its engine is embedded in the executable as plain JS. The executable is scanned in chunks for
 * the tip objects (`{id:"...",bindings:[...],render:...}`) and the reasoning notice, and only the text
 * around them is decoded.
 */
function binarySources(runtimeRoot: string): { file: string; catalog?: string; notices: string[] } | undefined {
	const file = resolve(runtimeRoot, process.platform === "win32" ? "omo.exe" : "omo");
	if (!existsSync(file)) return undefined;
	let fd: number;
	try {
		fd = openSync(file, "r");
	} catch {
		return undefined;
	}
	try {
		const size = fstatSync(fd).size;
		const needles = [Buffer.from(BINARY_TIP_MARK), Buffer.from(REASONING_LEVEL_ID)];
		const overlap = Math.max(...needles.map((needle) => needle.length)) - 1;
		const first = needles.map(() => -1);
		const last = needles.map(() => -1);
		// The id also sits in compiled symbol tables; every hit is kept so the one beside the notice code is found.
		const noticeHits: number[] = [];
		const buffer = Buffer.alloc(BINARY_READ_CHUNK + overlap);
		let offset = 0;
		let carry = 0;
		while (offset < size) {
			const read = readSync(fd, buffer, carry, BINARY_READ_CHUNK, offset);
			if (read <= 0) break;
			const length = carry + read;
			needles.forEach((needle, k) => {
				for (let at = buffer.indexOf(needle); at !== -1 && at + needle.length <= length; at = buffer.indexOf(needle, at + 1)) {
					const position = offset - carry + at;
					if (first[k] === -1) first[k] = position;
					last[k] = Math.max(last[k], position);
					if (k === 1 && noticeHits.length < 32 && !noticeHits.includes(position)) noticeHits.push(position);
				}
			});
			offset += read;
			carry = Math.min(overlap, length);
			buffer.copy(buffer, 0, length - carry, length);
		}
		const text = (start: number, end: number): string => {
			const from = Math.max(0, start);
			const window = Buffer.alloc(Math.min(size, end) - from);
			readSync(fd, window, 0, window.length, from);
			return window.toString("utf8");
		};
		const tipFirst = first[0];
		const catalog = tipFirst !== -1 && last[0] - tipFirst <= BINARY_MAX_SPAN
			? text(tipFirst - BINARY_WINDOW_PAD, last[0] + BINARY_WINDOW_PAD)
			: undefined;
		return { file, catalog, notices: noticeHits.map((hit) => text(hit, hit + BINARY_WINDOW_PAD)) };
	} catch {
		return undefined;
	} finally {
		closeSync(fd);
	}
}

export function loadTemplates(runtimeRoot: string): { templates: TipTemplate[]; files: string[] } {
	const files = findCatalogFiles(runtimeRoot);
	const binary = files.length === 0 ? binarySources(runtimeRoot) : undefined;
	const seen = new Set<string>();
	const templates: TipTemplate[] = [];
	for (const file of files) {
		let source: string;
		try {
			source = readFileSync(file, "utf8");
		} catch {
			continue;
		}
		for (const template of extractTemplates(source)) {
			if (seen.has(template.id)) continue;
			seen.add(template.id);
			templates.push(template);
		}
	}
	if (binary?.catalog !== undefined) {
		files.push(binary.file);
		for (const template of extractTemplates(binary.catalog)) {
			if (seen.has(template.id)) continue;
			seen.add(template.id);
			templates.push(template);
		}
	}

	if (!seen.has(REASONING_LEVEL_ID)) {
		const noticeSource = findReasoningLevelSource(runtimeRoot);
		const notice = (noticeSource && extractReasoningLevelTemplate(noticeSource))
			|| binary?.notices.map(extractReasoningLevelTemplate).find((found) => found !== undefined);
		if (notice) {
			seen.add(notice.id);
			templates.push(notice);
		}
	}
	return { templates, files };
}

export function sourceHash(templates: TipTemplate[]): string {
	const lines = templates
		.map((template) => `${template.id}\u0000${template.en}`)
		.sort();
	return createHash("sha256").update(lines.join("\n")).digest("hex");
}

