"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { mkdtemp, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { createTaskStore } = require("../extensions/scheduler/task-store.cjs");
const core = require("../extensions/scheduler/scheduler-core.cjs");
const { harness } = require("./helpers/runtime-harness.cjs");

test("task-store read() skips re-reading and sanitizing when tasks.json stat is unchanged", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "pi-scheduler-stat-cache-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const stateFile = join(dir, "tasks.json");

	let sanitizeCalls = 0;
	const store = createTaskStore({
		stateFile,
		sanitize: (tasks) => {
			sanitizeCalls += 1;
			return tasks;
		},
	});

	await store.transact((tasks) => {
		tasks.push({ id: "t1", status: "pending", enabled: true });
	});
	// transact() reads fresh once (ENOENT -> no sanitize call), then writes
	assert.equal(sanitizeCalls, 0);

	// First read() parses + sanitizes and caches stat
	const snap1 = await store.read();
	assert.equal(snap1.tasks.length, 1);
	assert.equal(sanitizeCalls, 1);

	// Repeated read() calls on unchanged file hit stat() cache: 0 additional parses/sanitizes
	for (let i = 0; i < 10; i += 1) {
		const snap = await store.read();
		assert.equal(snap.revision, snap1.revision);
		assert.equal(snap.tasks.length, 1);
	}
	assert.equal(sanitizeCalls, 1, "unchanged file must not re-parse or re-sanitize");

	// External update changes file -> cache misses and reloads fresh state
	await writeFile(
		stateFile,
		JSON.stringify({ version: 2, revision: 2, tasks: [{ id: "t1" }, { id: "t2" }] }) + "\n",
		"utf8",
	);
	const snap2 = await store.read();
	assert.equal(snap2.revision, 2);
	assert.equal(snap2.tasks.length, 2);
	assert.equal(sanitizeCalls, 2);
});

test("pruneTerminalTasks keeps all active/pendingWake/readinessNotice tasks and caps settled terminal tasks", () => {
	const tasks = [
		{ id: "pending-1", status: "pending", enabled: true, createdAt: "2025-01-01T00:00:00Z" },
		{ id: "running-1", status: "running", enabled: true, createdAt: "2025-01-01T00:00:00Z" },
		{ id: "enabled-fired", status: "fired", enabled: true, createdAt: "2025-01-01T00:00:00Z" },
		{ id: "wake-terminal", status: "fired", enabled: false, pendingWake: { id: "w1", state: "queued" }, createdAt: "2025-01-01T00:00:00Z" },
		{ id: "notice-terminal", status: "fired", enabled: false, readinessNotice: { reason: "ready" }, createdAt: "2025-01-01T00:00:00Z" },
	];
	for (let i = 0; i < 70; i += 1) {
		const day = String(Math.floor(i / 24) + 1).padStart(2, "0");
		const hour = String(i % 24).padStart(2, "0");
		tasks.push({
			id: `done-${i}`,
			status: i % 3 === 0 ? "cancelled" : i % 3 === 1 ? "failed" : "fired",
			enabled: false,
			completedAt: `2026-01-${day}T${hour}:00:00.000Z`,
		});
	}

	const removed = core.pruneTerminalTasks(tasks);
	assert.equal(removed, 20, "pruned oldest 20 of 70 settled terminal tasks");
	assert.equal(tasks.length, 5 + core.DEFAULT_MAX_RETAINED_TERMINAL_TASKS);
	const ids = new Set(tasks.map((task) => task.id));
	for (const protectedId of ["pending-1", "running-1", "enabled-fired", "wake-terminal", "notice-terminal"]) {
		assert.ok(ids.has(protectedId), `protected task ${protectedId} must be retained`);
	}
	assert.ok(!ids.has("done-0"), "oldest terminal task dropped");
	assert.ok(!ids.has("done-19"), "20th oldest terminal task dropped");
	assert.ok(ids.has("done-20"), "50th newest terminal task retained");
	assert.ok(ids.has("done-69"), "newest terminal task retained");
});

test("idle session with 0 active tasks does not churn setStatus/setWidget on 250ms ticks", async (t) => {
	const root = join(__dirname, "..");
	const runtime = await harness(root, async () => ({ code: 0, stdout: "", stderr: "" }));
	t.after(() => runtime.close());
	let statusCalls = 0;
	let widgetCalls = 0;
	runtime.context.hasUI = true;
	runtime.context.ui = {
		notify: () => {},
		setStatus: () => {
			statusCalls += 1;
		},
		setWidget: () => {
			widgetCalls += 1;
		},
	};

	await runtime.start();
	await runtime.settle();
	const statusAfterStart = statusCalls;
	const widgetAfterStart = widgetCalls;

	// Wait through several 250ms foregroundTimer intervals while completely idle with 0 tasks
	await new Promise((resolve) => setTimeout(resolve, 900));
	assert.equal(statusCalls, statusAfterStart, "idle session must not re-call setStatus on 250ms timer ticks");
	assert.equal(widgetCalls, widgetAfterStart, "idle session must not re-call setWidget on 250ms timer ticks");
});
