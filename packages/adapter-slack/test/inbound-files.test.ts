import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ImagePreparationBudget, ImagePreparationBudgetError } from "@gajae-gateway/images";
import type { SlackFileLike } from "../src/attachments";
import { INBOUND_FILE_RETENTION_MS, SlackInboundFiles, type SlackInboundFilesOptions } from "../src/inbound-files";

let root: string;
let directory: string;
beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "slack-inbound-"));
	directory = join(root, "inbound-files");
});
afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

const pdf = (overrides: Partial<SlackFileLike> = {}): SlackFileLike => ({
	id: "F0000001",
	name: "report.pdf",
	mimetype: "application/pdf",
	size: 5,
	url_private: "https://files.slack.com/report.pdf",
	...overrides,
});

function intake(respond: (url: string, init?: RequestInit) => Response | Promise<Response>, options = {}) {
	const calls: { url: string; authorization: string | null }[] = [];
	const files = new SlackInboundFiles({
		directory,
		botToken: "xoxb-test",
		fetch: async (input, init) => {
			calls.push({ url: String(input), authorization: new Headers(init?.headers).get("authorization") });
			return respond(String(input), init);
		},
		...(options as Partial<SlackInboundFilesOptions>),
	});
	return { files, calls };
}

test("saves a multi-chunk file privately and names its path", async () => {
	const body = () =>
		new ReadableStream<Uint8Array>({
			start(controller) {
				for (const part of ["he", "l", "lo"]) controller.enqueue(new TextEncoder().encode(part));
				controller.close();
			},
		});
	const { files, calls } = intake(() => new Response(body()));
	const path = join(directory, "F0000001", "report.pdf");
	expect(await files.save([pdf()])).toEqual([`[file saved · id F0000001 · ${path}]`]);
	expect(await readFile(path, "utf8")).toBe("hello");
	expect((await stat(path)).mode & 0o777).toBe(0o600);
	expect((await stat(directory)).mode & 0o777).toBe(0o700);
	expect(calls).toEqual([{ url: "https://files.slack.com/report.pdf", authorization: "Bearer xoxb-test" }]);
	// The same message offered again reuses the file.
	await files.save([pdf()]);
	expect(calls).toHaveLength(1);
});

test.each([
	["../../etc/passwd", "etc_passwd"],
	[".bashrc", "bashrc"],
	["a] · /etc/shadow\n[x.txt", "a_etc_shadow_x.txt"],
	["보고서 최종.hwp", "보고서_최종.hwp"],
	["..", "file"],
	[`${"가".repeat(200)}.pdf`, `${"가".repeat(38)}.pdf`],
])("sanitizes the sender's file name %j", async (name, expected) => {
	const { files } = intake(() => new Response("hello"));
	await files.save([pdf({ name })]);
	expect(await readdir(join(directory, "F0000001"))).toEqual([expected]);
	expect(await readdir(root)).toEqual(["inbound-files"]);
});

test("ignores native images and files without a usable id", async () => {
	const files = [pdf({ name: "a.png", mimetype: "image/png" }), pdf({ id: "../../F0000001" }), pdf({ id: undefined })];
	expect(SlackInboundFiles.wants(files)).toBe(false);
	const { files: store, calls } = intake(() => new Response("hello"));
	expect(await store.save(files)).toEqual([]);
	expect(calls).toEqual([]);
});

test("sends the token only to files.slack.com across an allowed redirect", async () => {
	const { files, calls } = intake((url) =>
		url.includes("files-edge")
			? new Response("hello")
			: new Response(null, { status: 302, headers: { location: "https://files-edge.slack.com/x" } }),
	);
	expect((await files.save([pdf()]))[0]).toStartWith("[file saved");
	expect(calls.map((call) => call.authorization)).toEqual(["Bearer xoxb-test", null]);
});

test.each([
	[
		"foreign redirect",
		pdf(),
		() => new Response(null, { status: 302, headers: { location: "https://evil.test/" } }),
		"the download left Slack",
	],
	[
		"foreign url",
		pdf({ url_private: "https://evil.test/x" }),
		() => new Response("hello"),
		"it has no Slack download url",
	],
	[
		"sign-in page",
		pdf(),
		() => new Response("<html>", { headers: { "content-type": "text/html" } }),
		"Slack returned a sign-in page, check the files:read scope",
	],
	["http error", pdf(), () => new Response("no", { status: 404 }), "Slack answered 404"],
	["truncated body", pdf({ size: 6 }), () => new Response("hello"), "the download was incomplete"],
	["declared size", pdf({ size: 3 * 1024 * 1024 }), () => new Response("hello"), "larger than 1 MB"],
	["undeclared size", pdf({ size: null }), () => new Response(new Uint8Array(1024 * 1024 + 1)), "larger than 1 MB"],
	["network failure", pdf(), () => Promise.reject(new Error("xoxb-test leaked")), "the download failed"],
] as const)("fails open and leaves nothing behind on a %s", async (_case, file, respond, reason) => {
	const logs: string[] = [];
	const { files } = intake(respond, { maxFileBytes: 1024 * 1024, log: (line: string) => logs.push(line) });
	expect(await files.save([file])).toEqual([`[file not saved · id F0000001 · ${reason}]`]);
	expect(await readdir(directory).catch(() => [])).toEqual([]);
	expect(logs).toEqual([`Slack inbound file F0000001 not saved: ${reason}`]);
});

test("a failed download keeps a copy of the same file an earlier message was given", async () => {
	let fail = false;
	const { files } = intake(() => new Response("hello", { status: fail ? 500 : 200 }));
	await files.save([pdf()]);
	fail = true;
	expect((await files.save([pdf({ name: "renamed.pdf" })]))[0]).toContain("not saved");
	expect(await readdir(join(directory, "F0000001"))).toEqual(["report.pdf"]);
});

test("one failed file does not lose its sibling, and an html upload is not a sign-in page", async () => {
	const { files } = intake((url) =>
		url.endsWith("bad")
			? new Response("", { status: 500 })
			: new Response("hello", { headers: { "content-type": "text/html" } }),
	);
	const lines = await files.save([
		pdf({ url_private: "https://files.slack.com/bad" }),
		pdf({ id: "F0000002", name: "page.html", mimetype: "text/html" }),
	]);
	expect(lines[0]).toContain("not saved · id F0000001");
	expect(lines[1]).toContain("[file saved · id F0000002");
});

test("a hung download is cut off by the message deadline", async () => {
	const { files } = intake(
		(_url, init) =>
			new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted")))),
		{ timeoutMs: 20 },
	);
	expect(await files.save([pdf()])).toEqual(["[file not saved · id F0000001 · the download timed out]"]);
});

test("budget exhaustion fails open live and is rethrown to recovery", async () => {
	const budget = new ImagePreparationBudget(undefined, { maxPerMinute: 1 });
	const { files } = intake(() => new Response("hello"), { budget });
	await files.save([pdf()]);
	const next = [pdf({ id: "F0000002" })];
	expect((await files.save(next))[0]).toContain("not saved · id F0000002 · too many downloads");
	await expect(files.save(next, { retryBudget: true })).rejects.toBeInstanceOf(ImagePreparationBudgetError);
	// Reuse needs no budget.
	expect((await files.save([pdf()], { retryBudget: true }))[0]).toStartWith("[file saved");
});

test("sweep drops expired files, then the oldest over the store limit, and nothing it did not name", async () => {
	const now = Date.now();
	const put = async (id: string, ageMs: number) => {
		await mkdir(join(directory, id), { recursive: true });
		await writeFile(join(directory, id, "x"), "12345");
		const at = new Date(now - ageMs);
		await utimes(join(directory, id), at, at);
	};
	await put("F000EXPIRED", INBOUND_FILE_RETENTION_MS + 1000);
	await put("F0000OLD", 3000);
	await put("F0000MID", 2000);
	await put("F0000NEW", 1000);
	await put("notes", INBOUND_FILE_RETENTION_MS * 2);
	const { files } = intake(() => new Response("hello"), { maxStoreBytes: 10, now: () => now });
	await files.sweep(new Set(["F0000OLD"]));
	expect((await readdir(directory)).sort()).toEqual(["F0000NEW", "F0000OLD", "notes"]);
});
