/**
 * 版本化结构化编辑结果，供 TUI renderer 消费。
 *
 * 只保存真实 before/after 计算出的 hunk（含双侧行号与上下文），
 * 不保存整份文件镜像；统计始终基于完整 diff，内容超预算时置 truncated。
 */
import { MismatchError } from "./mismatch";
import { PatcherAbortedError, PatcherPartialWriteError, type PatchSectionResult } from "./patcher";

export const HASHLINE_DETAILS_VERSION = 1 as const;

export type HashlineDetailsStatus = "success" | "partial" | "error" | "cancelled";
export type HashlineFileOperation = "create" | "update" | "delete" | "move" | "noop" | "unknown";
export type HashlineFileStatus = "success" | "error" | "not_written";
export type HashlineDiffKind = "context" | "added" | "removed" | "gap";

export interface HashlineDiffLine {
	kind: HashlineDiffKind;
	oldLine?: number;
	newLine?: number;
	content: string;
}

export interface HashlineDiffHunk {
	oldStart: number;
	oldLines: number;
	newStart: number;
	newLines: number;
	lines: HashlineDiffLine[];
}

export interface HashlineFileDetails {
	path: string;
	sourcePath?: string;
	operation: HashlineFileOperation;
	status: HashlineFileStatus;
	hunks: HashlineDiffHunk[];
	additions: number;
	deletions: number;
	truncated?: boolean;
	warnings?: string[];
	error?: string;
}

export interface HashlineDetails {
	version: typeof HASHLINE_DETAILS_VERSION;
	status: HashlineDetailsStatus;
	files: HashlineFileDetails[];
	truncated?: boolean;
	error?: string;
}

export interface HashlineDetailsOptions {
	/** 上下文行数，默认 2。 */
	contextLines?: number;
	/** 每个文件最多保留的 hunk 数，默认 50。 */
	maxHunks?: number;
	/** 每个文件最多保留的 diff 行数，默认 600。 */
	maxLines?: number;
	/** 每个文件最多保留的文本字符数，默认 64 KiB。 */
	maxChars?: number;
	/** 单行最多保留的字符数，默认 4000。 */
	maxLineChars?: number;
}

const DEFAULTS = {
	contextLines: 2,
	maxHunks: 50,
	maxLines: 600,
	maxChars: 64_000,
	maxLineChars: 4_000,
} as const;

const LCS_CELL_BUDGET = 1_000_000;

type RawOpKind = "equal" | "added" | "removed";

interface RawOp {
	kind: RawOpKind;
	text: string;
}

interface ResolvedOptions {
	contextLines: number;
	maxHunks: number;
	maxLines: number;
	maxChars: number;
	maxLineChars: number;
}

function resolveOptions(options: HashlineDetailsOptions | undefined): ResolvedOptions {
	return {
		contextLines: normalizeNonNegative(options?.contextLines, DEFAULTS.contextLines),
		maxHunks: normalizePositive(options?.maxHunks, DEFAULTS.maxHunks),
		maxLines: normalizePositive(options?.maxLines, DEFAULTS.maxLines),
		maxChars: normalizePositive(options?.maxChars, DEFAULTS.maxChars),
		maxLineChars: normalizePositive(options?.maxLineChars, DEFAULTS.maxLineChars),
	};
}

function normalizeNonNegative(value: number | undefined, fallback: number): number {
	if (value === undefined || !Number.isFinite(value) || value < 0) return fallback;
	return Math.floor(value);
}

function normalizePositive(value: number | undefined, fallback: number): number {
	if (value === undefined || !Number.isFinite(value) || value <= 0) return fallback;
	return Math.floor(value);
}

/** 按行切分；末尾换行代表终止符，不额外产生一行。 */
function splitLines(text: string): string[] {
	if (text.length === 0) return [];
	const lines = text.split("\n");
	if (lines[lines.length - 1] === "") lines.pop();
	return lines;
}

function pushOp(ops: RawOp[], kind: RawOpKind, text: string): void {
	ops.push({ kind, text });
}

/** 完整行级 diff：公共前后缀剥离 + LCS；超大中间段退化为整体替换。 */
function diffLines(before: string, after: string): RawOp[] {
	const a = splitLines(before);
	const b = splitLines(after);

	let prefix = 0;
	while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;

	let suffix = 0;
	while (
		suffix < a.length - prefix &&
		suffix < b.length - prefix &&
		a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
	) {
		suffix++;
	}

	const ops: RawOp[] = [];
	for (let i = 0; i < prefix; i++) pushOp(ops, "equal", a[i]);
	diffMiddle(a.slice(prefix, a.length - suffix), b.slice(prefix, b.length - suffix), ops);
	for (let i = a.length - suffix; i < a.length; i++) pushOp(ops, "equal", a[i]);
	return ops;
}

function diffMiddle(a: string[], b: string[], ops: RawOp[]): void {
	if (a.length === 0) {
		for (const line of b) pushOp(ops, "added", line);
		return;
	}
	if (b.length === 0) {
		for (const line of a) pushOp(ops, "removed", line);
		return;
	}
	if (a.length * b.length > LCS_CELL_BUDGET) {
		for (const line of a) pushOp(ops, "removed", line);
		for (const line of b) pushOp(ops, "added", line);
		return;
	}

	const n = a.length;
	const m = b.length;
	const ids = new Map<string, number>();
	const idOf = (line: string): number => {
		const existing = ids.get(line);
		if (existing !== undefined) return existing;
		const id = ids.size + 1;
		ids.set(line, id);
		return id;
	};
	const ai = new Int32Array(n);
	const bi = new Int32Array(m);
	for (let i = 0; i < n; i++) ai[i] = idOf(a[i]);
	for (let j = 0; j < m; j++) bi[j] = idOf(b[j]);

	const dp: Int32Array[] = new Array(n + 1);
	dp[0] = new Int32Array(m + 1);
	for (let i = 1; i <= n; i++) {
		const row = new Int32Array(m + 1);
		const previous = dp[i - 1];
		const current = ai[i - 1];
		for (let j = 1; j <= m; j++) {
			row[j] = current === bi[j - 1] ? previous[j - 1] + 1 : Math.max(previous[j], row[j - 1]);
		}
		dp[i] = row;
	}

	const reversed: RawOp[] = [];
	let i = n;
	let j = m;
	while (i > 0 || j > 0) {
		if (i > 0 && j > 0 && ai[i - 1] === bi[j - 1]) {
			reversed.push({ kind: "equal", text: a[i - 1] });
			i--;
			j--;
		} else if (j > 0 && (i === 0 || dp[i][j - 1] >= dp[i - 1][j])) {
			reversed.push({ kind: "added", text: b[j - 1] });
			j--;
		} else {
			reversed.push({ kind: "removed", text: a[i - 1] });
			i--;
		}
	}
	for (let index = reversed.length - 1; index >= 0; index--) ops.push(reversed[index]);
}

function annotate(ops: readonly RawOp[]): HashlineDiffLine[] {
	let oldLine = 1;
	let newLine = 1;
	const lines: HashlineDiffLine[] = [];
	for (const op of ops) {
		if (op.kind === "equal") {
			lines.push({ kind: "context", oldLine, newLine, content: op.text });
			oldLine++;
			newLine++;
		} else if (op.kind === "removed") {
			lines.push({ kind: "removed", oldLine, content: op.text });
			oldLine++;
		} else {
			lines.push({ kind: "added", newLine, content: op.text });
			newLine++;
		}
	}
	return lines;
}

interface HunkRange {
	start: number;
	end: number;
}

function changeRanges(lines: readonly HashlineDiffLine[], contextLines: number): HunkRange[] {
	const ranges: HunkRange[] = [];
	for (let index = 0; index < lines.length; index++) {
		if (lines[index].kind === "context") continue;
		const start = Math.max(0, index - contextLines);
		const end = Math.min(lines.length, index + contextLines + 1);
		const last = ranges[ranges.length - 1];
		if (last !== undefined && start <= last.end) {
			last.end = Math.max(last.end, end);
		} else {
			ranges.push({ start, end });
		}
	}
	return ranges;
}

function makeHunk(lines: HashlineDiffLine[]): HashlineDiffHunk {
	const oldNumbers = lines.flatMap((line) => (line.oldLine === undefined ? [] : [line.oldLine]));
	const newNumbers = lines.flatMap((line) => (line.newLine === undefined ? [] : [line.newLine]));
	return {
		oldStart: oldNumbers[0] ?? 0,
		oldLines: oldNumbers.length,
		newStart: newNumbers[0] ?? 0,
		newLines: newNumbers.length,
		lines,
	};
}

interface HunkResult {
	hunks: HashlineDiffHunk[];
	additions: number;
	deletions: number;
	truncated: boolean;
}

function buildHunks(before: string, after: string, options: ResolvedOptions): HunkResult {
	const ops = diffLines(before, after);
	let additions = 0;
	let deletions = 0;
	for (const op of ops) {
		if (op.kind === "added") additions++;
		else if (op.kind === "removed") deletions++;
	}

	const annotated = annotate(ops);
	let ranges = changeRanges(annotated, options.contextLines);
	let truncated = false;
	if (ranges.length > options.maxHunks) {
		ranges = ranges.slice(0, options.maxHunks);
		truncated = true;
	}

	const hunks: HashlineDiffHunk[] = [];
	let lineBudget = options.maxLines;
	let charBudget = options.maxChars;
	let previousEnd = -1;

	for (const range of ranges) {
		if (lineBudget <= 0 || charBudget <= 0) {
			truncated = true;
			break;
		}

		const slice = annotated.slice(range.start, range.end);
		const limited = slice.slice(0, lineBudget);
		if (limited.length < slice.length) truncated = true;

		const hunkLines: HashlineDiffLine[] = [];
		for (const line of limited) {
			if (charBudget <= 0) {
				truncated = true;
				break;
			}
			let content = line.content;
			if (content.length > options.maxLineChars) {
				content = `${content.slice(0, options.maxLineChars)}…`;
				truncated = true;
			}
			if (content.length > charBudget) {
				content = `${content.slice(0, Math.max(0, charBudget - 1))}…`;
				truncated = true;
				charBudget = 0;
			}
			charBudget -= content.length;
			lineBudget--;
			hunkLines.push(line.kind === "gap" ? { kind: "gap", content } : { ...line, content });
		}

		if (hunkLines.length === 0) break;
		if (hunks.length > 0 && range.start > previousEnd) {
			hunkLines.unshift({ kind: "gap", content: "" });
		}
		hunks.push(makeHunk(hunkLines));
		previousEnd = range.start + limited.length;
	}

	return { hunks, additions, deletions, truncated };
}

function buildFileDetails(section: PatchSectionResult, options: ResolvedOptions): HashlineFileDetails {
	const operation: HashlineFileOperation =
		section.moveDest !== undefined ? "move" : section.op;
	const after = operation === "delete" ? "" : section.after;
	const built = buildHunks(section.before, after, options);
	const path = operation === "move" ? (section.moveDest ?? section.path) : section.path;

	const file: HashlineFileDetails = {
		path,
		operation,
		status: "success",
		hunks: built.hunks,
		additions: built.additions,
		deletions: built.deletions,
	};
	if (operation === "move") file.sourcePath = section.sourcePath ?? section.path;
	if (built.truncated) file.truncated = true;
	if (section.warnings.length > 0) file.warnings = [...section.warnings];
	return file;
}

/** 从真实执行结果构建版本化 details。 */
export function buildHashlineDetails(
	sections: readonly PatchSectionResult[],
	options?: HashlineDetailsOptions,
): HashlineDetails {
	const resolved = resolveOptions(options);
	const files = sections.map((section) => buildFileDetails(section, resolved));
	const details: HashlineDetails = {
		version: HASHLINE_DETAILS_VERSION,
		status: "success",
		files,
	};
	if (files.some((file) => file.truncated === true)) details.truncated = true;
	return details;
}

/** 从真实执行结果构建版本化 details；展示层异常时降级为空 details。 */
export function buildHashlineDetailsSafe(
	sections: readonly PatchSectionResult[],
	options?: HashlineDetailsOptions,
): HashlineDetails {
	try {
		return buildHashlineDetails(sections, options);
	} catch {
		return { version: HASHLINE_DETAILS_VERSION, status: "success", files: [], truncated: true };
	}
}

/** 从执行异常构建可读 details；展示层异常时仅保留错误文本。 */
export function buildHashlineErrorDetailsSafe(
	error: unknown,
	options?: HashlineDetailsOptions,
): HashlineDetails {
	try {
		return buildHashlineErrorDetails(error, options);
	} catch {
		return {
			version: HASHLINE_DETAILS_VERSION,
			status: "error",
			files: [],
			error: error instanceof Error ? error.message : String(error),
		};
	}
}

function emptyErrorFile(path: string, status: HashlineFileStatus, error?: string): HashlineFileDetails {
	const file: HashlineFileDetails = {
		path,
		operation: "unknown",
		status,
		hunks: [],
		additions: 0,
		deletions: 0,
	};
	if (error !== undefined) file.error = error;
	return file;
}

/** 从执行异常构建可读 details；部分写入按已提交/失败/未尝试区分。 */
export function buildHashlineErrorDetails(
	error: unknown,
	options?: HashlineDetailsOptions,
): HashlineDetails {
	const resolved = resolveOptions(options);

	if (error instanceof PatcherAbortedError) {
		const files = error.landed.map((section) => buildFileDetails(section, resolved));
		for (const path of error.notWritten) files.push(emptyErrorFile(path, "not_written"));
		return {
			version: HASHLINE_DETAILS_VERSION,
			status: "cancelled",
			files,
			error: error.message,
		};
	}

	if (error instanceof PatcherPartialWriteError) {
		const files = error.landed.map((section) => buildFileDetails(section, resolved));
		files.push(emptyErrorFile(error.failedPath, "error", error.message));
		for (const path of error.notWritten) files.push(emptyErrorFile(path, "not_written"));
		return {
			version: HASHLINE_DETAILS_VERSION,
			status: error.landed.length > 0 ? "partial" : "error",
			files,
			error: error.message,
		};
	}

	if (error instanceof MismatchError) {
		const files =
			error.path === undefined
				? []
				: [emptyErrorFile(error.path, "error", error.displayMessage)];
		return {
			version: HASHLINE_DETAILS_VERSION,
			status: "error",
			files,
			error: error.displayMessage,
		};
	}

	const message = error instanceof Error ? error.message : String(error);
	return {
		version: HASHLINE_DETAILS_VERSION,
		status: "error",
		files: [],
		error: message,
	};
}
