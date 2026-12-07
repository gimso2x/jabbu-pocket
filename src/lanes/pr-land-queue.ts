/**
 * PR landings of one repository run one after the other: two lanes, or a lane and a [TASK] sharing the
 * daemon's one process, never race for the local base sync (`syncLocalBase`'s ff-merge / `update-ref`
 * old-value guard, and `fetchBase`'s ref lock). The direct landing already serializes per repository
 * (`createLaneLander` in `./land`); the PR path never used it — the lane tick spawns each landing in the
 * background and the task poll holds only a per-task lock. One tail per repo, in this process: a queued run
 * starts when the previous run of the same repo settles, whatever it came to. A `waiting` poll returns
 * promptly, so the queue never holds a CI wait.
 */
const tails = new Map<string, Promise<void>>();

/** Runs `work` after the previous PR landing of `repo` in this process settles. */
export function runPrLandSerialized<T>(repo: string, work: () => Promise<T>): Promise<T> {
	const run = (tails.get(repo) ?? Promise.resolve()).then(work);
	const tail = run.then(
		() => undefined,
		() => undefined,
	);
	tails.set(repo, tail);
	void tail.then(() => {
		if (tails.get(repo) === tail) tails.delete(repo);
	});
	return run;
}
