import { expect, test } from "bun:test";
import { TURN_PROCESS_ENV } from "@gajae-gateway/protocol";
import { agyTurnAdapter } from "../src/orchestrator/agy-session-port";
import { type ProcessEntry, parseUnixProcesses, TurnProcesses } from "../src/orchestrator/turn-processes";

// Above any real pid, so nothing on this machine is ever signalled.
const PID = 2 ** 30;
const entry = (offset: number, parent: number, extra: Partial<ProcessEntry> = {}): ProcessEntry => ({
	pid: PID + offset,
	ppid: parent === 0 ? 1 : PID + parent,
	startedAt: "1",
	marked: false,
	...extra,
});
const offsets = (found: readonly ProcessEntry[] | undefined) => found?.map(({ pid }) => pid - PID).sort();

test("marked processes, their descendants and those seen before belong to the turn", async () => {
	let table = [entry(1, 0, { marked: true }), entry(2, 1), entry(3, 2), entry(4, 0)];
	const processes = new TurnProcesses("t", { list: async () => table });
	expect(offsets(await processes.observe())).toEqual([1, 2, 3]);
	// The marked parent is gone. Pid 3 was reused by another program.
	table = [entry(2, 0), entry(3, 0, { startedAt: "9" }), entry(4, 0)];
	expect(offsets(await processes.observe())).toEqual([2]);
});

test("a server the engine shares is left alone with everything under it", async () => {
	const table = [
		entry(1, 0, { marked: true, command: "agy -p" }),
		entry(2, 1, { marked: true, command: "agy server" }),
		entry(3, 2, { marked: true, command: "sh" }),
	];
	const processes = new TurnProcesses("t", {
		list: async () => table,
		isShared: (command) => command === "agy server",
	});
	expect(offsets(await processes.observe())).toEqual([1]);
});

test("this gateway is never part of a turn, even below a marked process", async () => {
	const table = [entry(1, 0, { marked: true }), { ...entry(0, 1, { marked: true }), pid: process.pid }];
	expect(await new TurnProcesses("t", { list: async () => table }).observe()).toEqual([]);
	process.env[TURN_PROCESS_ENV] = "t";
	try {
		const list = async () => [entry(1, 0, { marked: true })];
		expect(await new TurnProcesses("t", { list }).observe()).toEqual([]);
	} finally {
		delete process.env[TURN_PROCESS_ENV];
	}
});

test("the end is confirmed by two clean scans, and by none that failed", async () => {
	const scans: (ProcessEntry[] | undefined)[] = [[], [entry(1, 0, { marked: true })], [], undefined, [], []];
	let read = 0;
	const sleep = async () => {};
	expect(await new TurnProcesses("t", { sleep, list: async () => scans[read++] }).end()).toBe(true);
	expect(read).toBe(scans.length);
	expect(await new TurnProcesses("t", { sleep, list: async () => undefined }).end()).toBe(false);
	expect(await new TurnProcesses("t", { sleep, list: async () => [entry(1, 0, { marked: true })] }).end()).toBe(false);
});

test("reads the BSD process table", () => {
	const at = "Sat Jan  2 17:45:11 2027";
	const output = ` 12   1 Ss   ${at} /bin/claude -p A=1 M=t\n 13  12 Z    ${at} (sh)\n 14  12 S+   ${at} sleep 30 M=tt\n`;
	expect(parseUnixProcesses(output, "M=t")).toEqual([
		{ pid: 12, ppid: 1, startedAt: at, marked: true, command: "/bin/claude -p A=1 M=t" },
		{ pid: 14, ppid: 12, startedAt: at, marked: false },
	]);
});

test("only the agy server itself counts as shared, not a command that mentions it", () => {
	const isShared = agyTurnAdapter({}, "attached").isSharedServer;
	for (const command of ["agy server", "/opt/agy server start", "node /opt/agy server"])
		expect(isShared?.(command)).toBe(true);
	for (const command of ["bash -c agy server status; ./deploy.sh", "agy server status", "agy -p server", "agy servers"])
		expect(isShared?.(command)).toBe(false);
});
