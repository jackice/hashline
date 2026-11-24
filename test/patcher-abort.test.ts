/**
 * 取消语义：apply 在 prepare/commit 边界检查 AbortSignal；
 * 已落盘区段保留，未写入区段进入 notWritten。
 */
import { describe, expect, test } from "bun:test";

import {
	buildHashlineErrorDetails,
	InMemoryFilesystem,
	InMemorySnapshotStore,
	Patch,
	Patcher,
	PatcherAbortedError,
} from "../src/index.ts";

class AbortAfterFirstWriteFs extends InMemoryFilesystem {
	writes = 0;
	onWrite?: () => void;

	override async writeText(path: string, content: string) {
		const result = await super.writeText(path, content);
		this.writes++;
		this.onWrite?.();
		return result;
	}
}

describe("Patcher apply cancellation", () => {
	test("pre-aborted signal writes nothing", async () => {
		const fs = new InMemoryFilesystem([["a.ts", "one\ntwo\n"]]);
		const snapshots = new InMemorySnapshotStore();
		const tag = snapshots.record("a.ts", "one\ntwo\n");
		const controller = new AbortController();
		controller.abort();

		const patcher = new Patcher({ fs, snapshots });
		await expect(
			patcher.apply(Patch.parse(`[a.ts#${tag}]\nPUT 1-1:\n+ONE`), { signal: controller.signal }),
		).rejects.toBeInstanceOf(PatcherAbortedError);
		expect(fs.get("a.ts")).toBe("one\ntwo\n");
	});

	test("abort between sections preserves landed prefix", async () => {
		const fs = new AbortAfterFirstWriteFs([
			["a.ts", "a1\n"],
			["b.ts", "b1\n"],
		]);
		const snapshots = new InMemorySnapshotStore();
		const tagA = snapshots.record("a.ts", "a1\n");
		const tagB = snapshots.record("b.ts", "b1\n");
		const controller = new AbortController();
		fs.onWrite = () => controller.abort();

		const patch = Patch.parse(
			[`[a.ts#${tagA}]`, "PUT 1-1:", "+A2", "", `[b.ts#${tagB}]`, "PUT 1-1:", "+B2"].join("\n"),
		);
		const patcher = new Patcher({ fs, snapshots });
		let error: unknown;
		try {
			await patcher.apply(patch, { signal: controller.signal });
		} catch (caught) {
			error = caught;
		}

		expect(error).toBeInstanceOf(PatcherAbortedError);
		if (error instanceof PatcherAbortedError) {
			expect(error.landed.map((section) => section.path)).toEqual(["a.ts"]);
			expect(error.notWritten).toEqual(["b.ts"]);
		}
		expect(fs.get("a.ts")).toBe("A2\n");
		expect(fs.get("b.ts")).toBe("b1\n");
	});

	test("cancelled error details distinguish landed and not written", async () => {
		const error = new PatcherAbortedError(
			[
				{
					path: "a.ts",
					canonicalPath: "/a.ts",
					op: "update",
					before: "a\n",
					after: "b\n",
					persisted: "b\n",
					written: "b\n",
					fileHash: "ABCD",
					header: "[a.ts#ABCD]",
					warnings: [],
				},
			],
			["b.ts"],
		);
		const details = buildHashlineErrorDetails(error);
		expect(details.status).toBe("cancelled");
		expect(details.files.map((file) => [file.path, file.status])).toEqual([
			["a.ts", "success"],
			["b.ts", "not_written"],
		]);
	});
});
