import { AsyncLocalStorage } from "node:async_hooks";
import { createLaneLander, type LanderDeps, type LandHooks, type LandRequest, type LandResult } from "./land";
import { defaultGit, type GitRunner } from "./verify";

export interface GatedLandHooks extends LandHooks {
	/**
	 * Asked once, right before the landing's first change (the base branch moves or, merged already, the push and the
	 * cleanup follow); `false` ends the run with nothing changed (`LandHeldError`). No `await` separates the answer
	 * from the change, so what the owner is told in between stays true.
	 */
	begin?(): boolean;
}

export type GatedLand = (request: LandRequest, hooks?: GatedLandHooks) => Promise<LandResult>;

/** The landing was taken back before it changed anything. */
class LandHeldError extends Error {
	constructor() {
		super("the landing was held before it began");
	}
}

/** `createLaneLander` whose git asks the run's `hooks.begin` before the first call that changes something. */
export function createGatedLander(deps: LanderDeps): GatedLand {
	const git = deps.git ?? defaultGit;
	const runs = new AsyncLocalStorage<{ sha: string; begin: () => void }>();
	const gated: GitRunner = (args) => {
		const run = runs.getStore();
		if (run === undefined) return git(args);
		if (args.includes("--ff-only") || args.includes("update-ref")) {
			run.begin();
			return git(args);
		}
		// The claim is in the base branch already: only the push and the cleanup are left, and nothing else announces them.
		if (args[3] === "--is-ancestor" && args[4] === run.sha)
			return git(args).then((result) => {
				if (result.code === 0) run.begin();
				return result;
			});
		return git(args);
	};
	const land = createLaneLander({ ...deps, git: gated });
	return (request, hooks = {}) => {
		let begun = false;
		const begin = (): void => {
			if (begun) return;
			if (hooks.begin?.() === false) throw new LandHeldError();
			begun = true;
		};
		return runs.run({ sha: request.sha, begin }, () => land(request, hooks));
	};
}
