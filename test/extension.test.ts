/**
 * pi 扩展入口的契约测试：read 改写 + hashline 工具执行。
 *
 * mock 最小化的 ExtensionAPI（on/registerTool），不依赖真实 TUI/会话。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import hashlineExtension from "../index.ts";
import { InMemorySnapshotStore, normalizeToLF } from "../src/index.ts";

type Handler = (event: any, ctx: any) => unknown;

interface MockPi {
	handlers: Map<string, Handler[]>;
	tools: any[];
}

function createMockPi(): MockPi {
	const mock: MockPi = { handlers: new Map(), tools: [] };
	const pi = {
		on: (name: string, handler: Handler) => {
			const list = mock.handlers.get(name) ?? [];
			list.push(handler);
			mock.handlers.set(name, list);
		},
		registerTool: (def: any) => {
			mock.tools.push(def);
		},
	};
	hashlineExtension(pi as any);
	return mock;
}

describe("hashline pi 扩展", () => {
	let tmpDir: string;
	let mock: MockPi;

	beforeEach(async () => {
		tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "hashline-ext-"));
		mock = createMockPi();
	});

	afterEach(async () => {
		await fs.rm(tmpDir, { recursive: true, force: true });
	});

	async function fireRead(fileName: string, content: string, input: Record<string, unknown> = {}) {
		const abs = path.join(tmpDir, fileName);
		await fs.writeFile(abs, content);
		const event = {
			toolName: "read",
			input: { path: fileName, ...input },
			content: [{ type: "text", text: content }],
			isError: false,
		};
		const ctx = { cwd: tmpDir };
		const handlers = mock.handlers.get("tool_result") ?? [];
		let result: unknown;
		for (const h of handlers) result = await h(event, ctx);
		return { result, abs };
	}

	test("注册 hashline 工具与 read 拦截", () => {
		expect(mock.tools.map((t) => t.name)).toContain("hashline");
		expect(mock.handlers.has("tool_result")).toBe(true);
	});

	test("read 输出改写为 [PATH#TAG] + 全局行号", async () => {
		const content = "line one\nline two\nline three\n";
		const { result } = await fireRead("a.txt", content);

		const text = (result as any).content[0].text as string;
		expect(text).toMatch(/^\[a\.txt#[0-9a-fA-F]{4}\]\n/);
		expect(text).toContain("1:line one");
		expect(text).toContain("2:line two");
		expect(text).toContain("3:line three");
		// 未展示行提示
		expect(text).toContain("未展示的行不可被补丁引用");
	});

	test("offset 分页时行号仍为全局编号", async () => {
		const lines = Array.from({ length: 5 }, (_, i) => `row ${i + 1}`);
		const content = lines.join("\n") + "\n";
		// offset=3 时从第 3 行开始
		const { result } = await fireRead("b.txt", content, { offset: 3 });

		const text = (result as any).content[0].text as string;
		expect(text).toContain("3:row 3");
		expect(text).toContain("4:row 4");
		expect(text).not.toContain("1:row 1");
	});

	test("hashline 工具应用 PUT 补丁", async () => {
		const content = "const greeting = \"hi\";\nexport { greeting };\n";
		const { result: readResult, abs } = await fireRead("greet.ts", content);
		const readText = (readResult as any).content[0].text as string;
		const header = readText.split("\n")[0]; // [greet.ts#TAG]

		const tool = mock.tools.find((t) => t.name === "hashline");
		const patch = `${header}\nPUT 1.=1:\n+const greeting = "hello";`;
		const exec = await tool.execute("call-1", { input: patch }, undefined, undefined, { cwd: tmpDir });

		expect(exec.isError).toBeUndefined();
		expect(exec.content[0].text).toContain("已更新");
		expect(exec.details.version).toBe(1);
		expect(exec.details.status).toBe("success");
		expect(exec.details.files[0].path).toBe("greet.ts");
		expect(exec.details.files[0].operation).toBe("update");
		expect(exec.details.files[0].additions).toBe(1);
		expect(exec.details.files[0].deletions).toBe(1);
		expect(exec.details.files[0].hunks[0].lines).toContainEqual({
			kind: "removed",
			oldLine: 1,
			content: 'const greeting = "hi";',
		});
		expect(exec.details.files[0].hunks[0].lines).toContainEqual({
			kind: "added",
			newLine: 1,
			content: 'const greeting = "hello";',
		});
		const onDisk = await fs.readFile(abs, "utf-8");
		expect(normalizeToLF(onDisk)).toContain('const greeting = "hello";');
		expect(normalizeToLF(onDisk)).toContain("export { greeting };");
	});

	test("stale tag 被拒绝且文件不被破坏", async () => {
		const content = "keep me\noriginal line\n";
		const { result: readResult, abs } = await fireRead("stale.txt", content);
		const readText = (readResult as any).content[0].text as string;
		const header = readText.split("\n")[0]; // [stale.txt#TAG]

		// 外部修改文件，使 read 时的 tag 过期
		await fs.writeFile(abs, "keep me\nchanged line\n");

		const tool = mock.tools.find((t) => t.name === "hashline");
		const patch = `${header}\nPUT 2.=2:\n+patched`;
		const exec = await tool.execute("call-2", { input: patch }, undefined, undefined, { cwd: tmpDir });

		expect(exec.isError).toBe(true);
		expect(exec.details.version).toBe(1);
		expect(exec.details.status).toBe("error");
		expect(exec.details.files[0].path).toBe("stale.txt");
		expect(exec.details.files[0].status).toBe("error");
		expect(exec.details.files[0].error).toContain("Edit rejected");
		const onDisk = await fs.readFile(abs, "utf-8");
		expect(normalizeToLF(onDisk)).toBe("keep me\nchanged line\n");
	});

	test("parse 错误返回 isError 且消息可读", async () => {
		const tool = mock.tools.find((t) => t.name === "hashline");
		const exec = await tool.execute("call-3", { input: "[x#1234]\nNOTANOP" }, undefined, undefined, { cwd: tmpDir });
		expect(exec.isError).toBe(true);
		expect(typeof exec.content[0].text).toBe("string");
	});

	test("abort signal 取消时返回 cancelled 且不写盘", async () => {
		const content = "one\ntwo\n";
		const { result: readResult, abs } = await fireRead("cancel.txt", content);
		const readText = (readResult as any).content[0].text as string;
		const header = readText.split("\n")[0];
		const controller = new AbortController();
		controller.abort();

		const tool = mock.tools.find((t) => t.name === "hashline");
		const exec = await tool.execute(
			"call-cancel",
			{ input: `${header}\nPUT 1.=1:\n+ONE` },
			controller.signal,
			undefined,
			{ cwd: tmpDir },
		);

		expect(exec.isError).toBe(true);
		expect(exec.content[0].text).toContain("已取消");
		expect(exec.details.status).toBe("cancelled");
		const onDisk = await fs.readFile(abs, "utf-8");
		expect(normalizeToLF(onDisk)).toBe(content);
	});
});
