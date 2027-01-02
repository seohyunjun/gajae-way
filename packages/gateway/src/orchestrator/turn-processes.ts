/**
 * Finds and ends every process of one CLI turn. Ending the CLI alone is not
 * enough: a command it ran can have left its process group or session, or have
 * been reparented, and would go on changing the workspace.
 *
 * Each turn's CLI is started with `TURN_PROCESS_ENV`, which its children inherit
 * through fork, exec, `setsid` and reparenting, so a later gateway can find them
 * too. Descendants of a marked process also count, and stay known once seen,
 * which covers a child that dropped its environment. Only a process whose mark is
 * unreadable and that lost its parent before it was first seen is missed. macOS
 * hides the environment of its own system binaries, so there that includes those.
 */

import { readdir, readFile } from "node:fs/promises";
import { openProcessOwnershipHandle } from "@gajae-gateway/home";
import { TURN_PROCESS_ENV } from "@gajae-gateway/protocol";

export interface ProcessEntry {
	readonly pid: number;
	readonly ppid: number;
	/** Start time, so a reused pid is not taken for the process seen before. */
	readonly startedAt: string;
	readonly marked: boolean;
	/** The command line, read only for marked processes. */
	readonly command?: string;
}

/** Every live process, or undefined when the table could not be read. `marker` is a `NAME=value` pair. */
export type ProcessLister = (marker: string) => Promise<readonly ProcessEntry[] | undefined>;

const POLL_MS = 50;
/** Polls that wait for SIGTERM before SIGKILL is used. */
const TERM_POLLS = 20;
const MAX_POLLS = 60;
const PS_TIMEOUT_MS = 5_000;

export class TurnProcesses {
	readonly #known = new Map<number, string>();

	constructor(
		private readonly value: string,
		private readonly options: {
			/**
			 * Recognises an engine's server that all its turns share. The turn that happened
			 * to start it left its mark on it, but ending it would end everyone's work.
			 */
			readonly isShared?: (command: string) => boolean;
			readonly list?: ProcessLister;
			readonly sleep?: (ms: number) => Promise<void>;
		} = {},
	) {}

	/** The turn's live processes. Call it before the CLI is signalled, while the tree is still intact. */
	async observe(): Promise<readonly ProcessEntry[] | undefined> {
		// This gateway was started by that very turn: its mark proves nothing about who is who.
		if (process.env[TURN_PROCESS_ENV] === this.value) return [];
		const table = await (this.options.list ?? listProcesses)(`${TURN_PROCESS_ENV}=${this.value}`);
		if (!table) return undefined;
		const byPid = new Map(table.map((entry) => [entry.pid, entry]));
		const children = new Map<number, ProcessEntry[]>();
		for (const entry of table) {
			const siblings = children.get(entry.ppid);
			if (siblings) siblings.push(entry);
			else children.set(entry.ppid, [entry]);
		}
		const seen = new Set<number>();
		for (let pid: number | undefined = process.pid; pid !== undefined && !seen.has(pid); pid = byPid.get(pid)?.ppid)
			seen.add(pid);
		const visit = (roots: readonly ProcessEntry[]): ProcessEntry[] => {
			const found: ProcessEntry[] = [];
			const queue = [...roots];
			for (let entry = queue.shift(); entry; entry = queue.shift()) {
				if (seen.has(entry.pid)) continue;
				seen.add(entry.pid);
				found.push(entry);
				queue.push(...(children.get(entry.pid) ?? []));
			}
			return found;
		};
		visit(table.filter((entry) => entry.command !== undefined && this.options.isShared?.(entry.command)));
		const live = visit(table.filter((entry) => entry.marked || this.#known.get(entry.pid) === entry.startedAt));
		for (const entry of live) this.#known.set(entry.pid, entry.startedAt);
		return live;
	}

	/** Ends what is left of the turn. True only once two scans in a row found nothing. */
	async end(): Promise<boolean> {
		const sleep = this.options.sleep ?? ((ms: number) => Bun.sleep(ms));
		const asked = new Set<string>();
		let clean = 0;
		for (let poll = 0; poll < MAX_POLLS; poll++) {
			const live = await this.observe();
			if (live?.length === 0) {
				// One scan is not a snapshot: a process can fork and exit while it is read.
				if (++clean === 2) return true;
				continue;
			}
			clean = 0;
			for (const entry of live ?? []) {
				const key = `${entry.pid}:${entry.startedAt}`;
				if (poll >= TERM_POLLS) await signal(entry, "SIGKILL");
				else if (!asked.has(key)) await signal(entry, "SIGTERM");
				asked.add(key);
			}
			await sleep(POLL_MS);
		}
		return false;
	}
}

/** Signals the process only while the pid is still the one that was listed. */
async function signal(entry: ProcessEntry, name: "SIGTERM" | "SIGKILL"): Promise<void> {
	// Opened first, so on Linux the check below is about the process the signal reaches.
	const handle = openProcessOwnershipHandle(entry.pid);
	try {
		if ((await startedAt(entry.pid)) !== entry.startedAt) return;
		if (handle) handle.signal(name);
		else process.kill(entry.pid, name);
	} catch {
		// Gone, or not ours to signal: the next scan tells which.
	} finally {
		handle?.close();
	}
}

async function startedAt(pid: number): Promise<string | undefined> {
	if (process.platform === "linux") return (await linuxStat(pid))?.startedAt;
	return (await ps(["-p", String(pid), "-o", "lstart="]))?.trim();
}

const listProcesses: ProcessLister = async (marker) =>
	process.platform === "linux" ? await listLinux(marker) : await listUnix(marker);

async function listLinux(marker: string): Promise<readonly ProcessEntry[] | undefined> {
	let names: string[];
	try {
		names = await readdir("/proc");
	} catch {
		return undefined;
	}
	const entries = await Promise.all(
		names
			.filter((name) => /^\d+$/.test(name))
			.map(async (name): Promise<ProcessEntry | undefined> => {
				const pid = Number(name);
				const stat = await linuxStat(pid);
				if (!stat) return undefined;
				// Another user's environment is unreadable; such a process only counts as a descendant.
				const environment = await readFile(`/proc/${pid}/environ`, "utf8").catch(() => "");
				const marked = environment.split("\0").includes(marker);
				const command = marked ? await readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => "") : undefined;
				return {
					pid,
					ppid: stat.ppid,
					startedAt: stat.startedAt,
					marked,
					...(command === undefined ? {} : { command: command.replaceAll("\0", " ").trim() }),
				};
			}),
	);
	return entries.filter((entry) => entry !== undefined);
}

/** Undefined once the process is gone. A zombie is gone unless other threads of it still run. */
async function linuxStat(pid: number): Promise<{ ppid: number; startedAt: string } | undefined> {
	const text = await readFile(`/proc/${pid}/stat`, "utf8").catch(() => undefined);
	// The command name is in parentheses and may contain anything, including parentheses.
	const fields = text?.slice(text.lastIndexOf(")") + 2).split(" ");
	const startedAt = fields?.[19];
	if (!fields || !startedAt || fields[0] === "X") return undefined;
	if (fields[0] === "Z" && (await readdir(`/proc/${pid}/task`).catch(() => [])).length <= 1) return undefined;
	return { ppid: Number(fields[1]), startedAt };
}

async function listUnix(marker: string): Promise<readonly ProcessEntry[] | undefined> {
	// -E appends each process's environment to its command.
	const output = await ps(["-A", "-ww", "-E", "-o", "pid=,ppid=,stat=,lstart=,command="]);
	if (!output) return undefined;
	return parseUnixProcesses(output, marker);
}

export function parseUnixProcesses(output: string, marker: string): readonly ProcessEntry[] {
	return output.split("\n").flatMap((line) => {
		const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d+)(?:\s+(.*))?$/.exec(line);
		if (!match || match[3]?.startsWith("Z")) return [];
		const command = match[5] ?? "";
		const marked = command.split(" ").includes(marker);
		return [
			{
				pid: Number(match[1]),
				ppid: Number(match[2]),
				startedAt: match[4] ?? "",
				marked,
				...(marked ? { command } : {}),
			},
		];
	});
}

async function ps(args: readonly string[]): Promise<string | undefined> {
	try {
		const child = Bun.spawn(["ps", ...args], {
			env: { ...process.env, LC_ALL: "C" },
			stdin: "ignore",
			stdout: "pipe",
			stderr: "ignore",
			timeout: PS_TIMEOUT_MS,
			killSignal: "SIGKILL",
		});
		const [output, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited]);
		return exitCode === 0 ? output : undefined;
	} catch {
		return undefined;
	}
}
