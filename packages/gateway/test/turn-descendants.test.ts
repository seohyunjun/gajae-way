import { expect, test } from "bun:test";
import { systemDescendantControl } from "../src/orchestrator/turn-descendants";

function processAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

test("a descendant signal fails closed when no pid-bound ownership handle exists", async () => {
	const child = Bun.spawn(["sleep", "30"], {
		stdin: "ignore",
		stdout: "ignore",
		stderr: "ignore",
	});
	try {
		const ps = Bun.spawn(["ps", "-o", "lstart=", "-p", String(child.pid)], {
			stdin: "ignore",
			stdout: "pipe",
			stderr: "ignore",
		});
		const started = (await new Response(ps.stdout).text()).trim();
		expect(started).not.toBe("");
		// Simulate a platform without a kernel-held process handle (macOS).
		const platform = process.platform;
		Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
		try {
			await systemDescendantControl.signal(child.pid, started, "SIGTERM");
		} finally {
			Object.defineProperty(process, "platform", { value: platform, configurable: true });
		}
		await Bun.sleep(50);
		expect(processAlive(child.pid)).toBe(true);
	} finally {
		child.kill();
		await child.exited;
	}
});
