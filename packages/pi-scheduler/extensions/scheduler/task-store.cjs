"use strict";

const { mkdir, readFile, rename, rm, stat, writeFile } = require("node:fs/promises");
const { dirname } = require("node:path");
const { randomUUID } = require("node:crypto");
const lockfile = require("proper-lockfile");

function createTaskStore(options) {
	const stateFile = options.stateFile;
	const sanitize = options.sanitize ?? ((tasks) => tasks);
	const prune = options.prune;
	let cachedStat = null;
	let cachedSnapshot = null;

	function statMatches(a, b) {
		return Boolean(a && b && a.mtimeMs === b.mtimeMs && a.size === b.size && a.ino === b.ino && a.ctimeMs === b.ctimeMs);
	}

	async function readUnlocked(useCache = false) {
		try {
			let info = null;
			if (useCache) {
				info = await stat(stateFile);
				if (cachedSnapshot && statMatches(cachedStat, info)) {
					return cachedSnapshot;
				}
			}
			const raw = await readFile(stateFile, "utf8");
			const parsed = JSON.parse(raw);
			const snapshot = {
				tasks: sanitize(parsed.tasks ?? parsed),
				revision: Number.isSafeInteger(parsed.revision) && parsed.revision >= 0 ? parsed.revision : 0,
			};
			if (useCache) {
				cachedStat = info ?? (await stat(stateFile).catch(() => null));
				cachedSnapshot = snapshot;
			}
			return snapshot;
		} catch (error) {
			if (error?.code === "ENOENT") {
				cachedStat = null;
				cachedSnapshot = null;
				return { tasks: [], revision: 0 };
			}
			throw error;
		}
	}

	async function writeUnlocked(tasks, revision, assertLock) {
		await mkdir(dirname(stateFile), { recursive: true });
		const payload = JSON.stringify({ version: 2, revision, updatedAt: new Date().toISOString(), tasks }, null, 2) + "\n";
		const tmp = `${stateFile}.${process.pid}.${randomUUID()}.tmp`;
		try {
			assertLock();
			await writeFile(tmp, payload, "utf8");
			assertLock();
			await rename(tmp, stateFile);
			cachedStat = null;
			cachedSnapshot = null;
			assertLock();
		} catch (error) {
			// Best-effort cleanup must not hide the transaction's original failure.
			await rm(tmp, { force: true }).catch(() => {});
			throw error;
		}
	}

	async function acquireLock(onCompromised) {
		await mkdir(dirname(stateFile), { recursive: true });
		return lockfile.lock(stateFile, {
			realpath: false,
			onCompromised,
			stale: 10_000,
			update: 2_000,
			retries: { retries: 100, minTimeout: 10, maxTimeout: 100, randomize: true },
		});
	}

	async function read() {
		return readUnlocked(true);
	}

	async function transact(mutator) {
		let compromised;
		const release = await acquireLock((error) => {
			// This callback runs on the library's heartbeat, outside our promise chain.
			// Record ownership loss instead of throwing out of the timer into Pi.
			compromised = error;
		});
		const assertLock = () => {
			if (compromised) throw compromised;
		};
		try {
			assertLock();
			const snapshot = await readUnlocked(false);
			assertLock();
			const result = await mutator(snapshot.tasks);
			assertLock();
			if (typeof prune === "function") prune(snapshot.tasks);
			const revision = snapshot.revision + 1;
			await writeUnlocked(snapshot.tasks, revision, assertLock);
			return { tasks: snapshot.tasks, revision, result };
		} finally {
			// proper-lockfile already invalidates compromised leases. Releasing one
			// would raise ERELEASED and hide the original compromise error.
			if (!compromised) await release();
		}
	}

	return { read, transact };
}

module.exports = { createTaskStore };
