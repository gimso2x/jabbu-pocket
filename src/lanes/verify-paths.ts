// 원격 작업 레인(3단계)의 경로 읽기: 검증이 로컬 fs를 직접 읽는 두 지점(realpath·stat)을 `PathOps`로 주입해
// 원격 레인은 원격 경로를 그대로 쓰고, 로컬 레인은 기본값으로 지금과 같은 fs 읽기를 유지한다.
import { realpathSync, statSync } from "node:fs";
import { type DiskStat, localDiskStat } from "./hidden-changes";

/** The path reads a claim verification needs of the lane's host: local fs by default, the lane's paths on a host. */
export interface PathOps {
	/** `path` when it names an existing directory there (realpath'd locally), else `undefined`. */
	realDir(path: string): string | undefined;
	/** `lstat` of a path on that host, for the paths git's index flags hide. */
	diskStat: DiskStat;
}

/** The bot's own fs: a real directory path, `undefined` when missing or not a directory. */
export const localPathOps: PathOps = {
	diskStat: localDiskStat,
	realDir(path) {
		try {
			const real = realpathSync(path);
			return statSync(real).isDirectory() ? real : undefined;
		} catch {
			return undefined;
		}
	},
};

/** A remote host's paths: the lane always names canonical absolute remote paths, and no local fs read may touch them. */
export const remotePathOps: PathOps = { realDir: (path) => path, diskStat: async () => "unavailable" };

/** Path ops of a lane host: `undefined` (a local lane) keeps each reader's local default. */
export const lanePathOpsOf = (host: string | undefined): PathOps | undefined =>
	host === undefined ? undefined : remotePathOps;
