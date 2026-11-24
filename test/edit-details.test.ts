/**
 * edit-details 契约测试：结构化 details 必须来自真实 before/after，
 * 统计精确、双侧行号正确、超预算时标记 truncated 但不伪造统计。
 */
import { describe, expect, test } from "bun:test";

import {
	buildHashlineDetails,
	buildHashlineDetailsSafe,
	buildHashlineErrorDetails,
	HASHLINE_DETAILS_VERSION,
	PatcherPartialWriteError,
	type PatchSectionResult,
} from "../src/index.ts";
import { MismatchError } from "../src/mismatch.ts";

function section(overrides: Partial<PatchSectionResult>): PatchSectionResult {
	return {
		path: "a.ts",
		canonicalPath: "/a.ts",
		op: "update",
		before: "",
		after: "",
		persisted: "",
		written: "",
		fileHash: "abcd",
		header: "[a.ts#abcd]",
		warnings: [],
		...overrides,
	};
}

function lines(from: number, to: number, edit?: (line: number) => string): string {
	const out: string[] = [];
	for (let line = from; line <= to; line++) out.push(edit ? edit(line) : `line ${line}`);
	return out.join("\n");
}

describe("buildHashlineDetails", () => {
	test("两处不相邻修改生成两个 hunk 与双侧行号", () => {
		const before = lines(1, 10);
		const after = lines(1, 10, (line) => (line === 2 || line === 9 ? `changed ${line}` : `line ${line}`));
		const details = buildHashlineDetails([section({ before, after })]);

		expect(details.version).toBe(HASHLINE_DETAILS_VERSION);
		expect(details.status).toBe("success");
		expect(details.files).toHaveLength(1);

		const file = details.files[0];
		expect(file?.operation).toBe("update");
		expect(file?.status).toBe("success");
		expect(file?.additions).toBe(2);
		expect(file?.deletions).toBe(2);
		expect(file?.hunks).toHaveLength(2);
		expect(file?.truncated).toBeUndefined();

		const first = file?.hunks[0];
		expect(first?.oldStart).toBe(1);
		expect(first?.oldLines).toBe(4);
		expect(first?.newStart).toBe(1);
		expect(first?.newLines).toBe(4);

		const removed = first?.lines.find((line) => line.kind === "removed");
		const added = first?.lines.find((line) => line.kind === "added");
		expect(removed?.oldLine).toBe(2);
		expect(removed?.newLine).toBeUndefined();
		expect(added?.newLine).toBe(2);
		expect(added?.oldLine).toBeUndefined();

		const context = first?.lines.find((line) => line.kind === "context");
		expect(context?.oldLine).toBe(1);
		expect(context?.newLine).toBe(1);

		const second = file?.hunks[1];
		expect(second?.oldStart).toBe(7);
		expect(second?.newStart).toBe(7);
	});

	test("纯插入使用 oldStart=0 且统计不含上下文", () => {
		const details = buildHashlineDetails([section({ before: "a\nb", after: "x\na\nb" })]);
		const file = details.files[0];
		expect(file?.additions).toBe(1);
		expect(file?.deletions).toBe(0);

		const hunk = file?.hunks[0];
		expect(hunk?.oldStart).toBe(1);
		expect(hunk?.oldLines).toBe(2);
		expect(hunk?.newStart).toBe(1);
		expect(hunk?.newLines).toBe(3);
		expect(hunk?.lines[0]).toEqual({ kind: "added", newLine: 1, content: "x" });
	});

	test("纯删除与文件删除使用源文件全量统计", () => {
		const removal = buildHashlineDetails([section({ before: "a\nb\nc", after: "a\nc" })]);
		expect(removal.files[0]?.additions).toBe(0);
		expect(removal.files[0]?.deletions).toBe(1);

		const deleted = buildHashlineDetails([
			section({ op: "delete", before: "a\nb", after: "a\nb" }),
		]);
		const file = deleted.files[0];
		expect(file?.operation).toBe("delete");
		expect(file?.additions).toBe(0);
		expect(file?.deletions).toBe(2);
	});

	test("创建文件全部计为新增", () => {
		const details = buildHashlineDetails([
			section({ op: "create", before: "", after: "a\nb" }),
		]);
		const file = details.files[0];
		expect(file?.operation).toBe("create");
		expect(file?.additions).toBe(2);
		expect(file?.deletions).toBe(0);
	});

	test("移动保留源路径与目标路径", () => {
		const details = buildHashlineDetails([
			section({ op: "update", path: "b.ts", sourcePath: "a.ts", moveDest: "b.ts", before: "a", after: "b" }),
		]);
		const file = details.files[0];
		expect(file?.operation).toBe("move");
		expect(file?.path).toBe("b.ts");
		expect(file?.sourcePath).toBe("a.ts");
	});

	test("无变化时不生成 hunk 与统计", () => {
		const details = buildHashlineDetails([section({ op: "noop", before: "a\nb", after: "a\nb" })]);
		const file = details.files[0];
		expect(file?.operation).toBe("noop");
		expect(file?.hunks).toHaveLength(0);
		expect(file?.additions).toBe(0);
		expect(file?.deletions).toBe(0);
	});

	test("超出行预算时标记 truncated 但统计仍精确", () => {
		const before = lines(1, 200);
		const after = lines(1, 200, (line) => `changed ${line}`);
		const details = buildHashlineDetails([section({ before, after })], { maxLines: 10 });
		const file = details.files[0];

		expect(file?.additions).toBe(200);
		expect(file?.deletions).toBe(200);
		expect(file?.truncated).toBe(true);
		expect(details.truncated).toBe(true);
		const rendered = file?.hunks.flatMap((hunk) => hunk.lines.filter((line) => line.kind !== "gap")) ?? [];
		expect(rendered.length).toBeLessThanOrEqual(10);
	});

	test("移除 hunk 之间的未变行使用独立 gap", () => {
		const before = lines(1, 30);
		const after = lines(1, 30, (line) => (line === 2 || line === 28 ? `changed ${line}` : `line ${line}`));
		const details = buildHashlineDetails([section({ before, after })]);
		const hunks = details.files[0]?.hunks ?? [];
		expect(hunks).toHaveLength(2);
		expect(hunks[1]?.lines[0]?.kind).toBe("gap");
	});
	test("展示元数据生成失败时安全降级", () => {
		const bad = section({ before: "a", after: "b" });
		Object.defineProperty(bad, "before", {
			get() {
				throw new Error("metadata boom");
			},
		});
		expect(() => buildHashlineDetails([bad])).toThrow("metadata boom");
		const safe = buildHashlineDetailsSafe([bad]);
		expect(safe.version).toBe(HASHLINE_DETAILS_VERSION);
		expect(safe.files).toHaveLength(0);
		expect(safe.truncated).toBe(true);
	});
});

describe("buildHashlineErrorDetails", () => {
	test("stale tag 错误包含可读错误与路径", () => {
		const error = new MismatchError({
			path: "a.ts",
			expectedFileHash: "aaaa",
			actualFileHash: "bbbb",
			fileLines: ["a"],
		});
		const details = buildHashlineErrorDetails(error);
		expect(details.version).toBe(HASHLINE_DETAILS_VERSION);
		expect(details.status).toBe("error");
		expect(details.files[0]?.path).toBe("a.ts");
		expect(details.files[0]?.status).toBe("error");
		expect(details.files[0]?.error).toContain("Edit rejected");
	});

	test("部分写入区分已提交、失败与未尝试", () => {
		const landed = section({ path: "a.ts", before: "a", after: "b" });
		const error = new PatcherPartialWriteError("Failed to write b.ts: disk full", {
			landed: [landed],
			failedPath: "b.ts",
			notWritten: ["c.ts"],
		});
		const details = buildHashlineErrorDetails(error);

		expect(details.status).toBe("partial");
		expect(details.files.map((file) => [file.path, file.status])).toEqual([
			["a.ts", "success"],
			["b.ts", "error"],
			["c.ts", "not_written"],
		]);
		expect(details.error).toContain("disk full");
	});
});
