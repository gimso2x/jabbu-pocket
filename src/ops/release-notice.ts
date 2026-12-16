// The new-release notice's model-free parts: which stable release the remote offers, whether it is newer than the
// running checkout, where its release page is and the notice the owner gets (I27). The daemon side
// (`src/daemon/daemon-release-notice.ts`) runs git, keeps the announced tag and posts the line.

/** A release tag the notice follows: `vX.Y.Z` only, as `jb update` without `--tag` (no `-rc.1` and the like). */
const STABLE_TAG = /^v(\d+)\.(\d+)\.(\d+)$/;

/** First check after the daemon starts, then once a day; a failed post retries after an hour. */
export const RELEASE_CHECK_FIRST_MS = 10 * 60_000;
export const RELEASE_CHECK_EVERY_MS = 24 * 60 * 60_000;
export const RELEASE_CHECK_RETRY_MS = 60 * 60_000;

/** Action id of the notice's update button; its value is the notice text, so a click can redraw the notice without it. */
export const RELEASE_UPDATE_ACTION = "release:update";

/** `<home>/release-notice.json`: the newest tag already announced (`{"announced":"vX.Y.Z"}`). */
export const RELEASE_NOTICE_FILE = "release-notice.json";

export interface StableRelease {
	tag: string;
	/** The commit the tag names (an annotated tag's peeled `^{}` line, else the ref itself). */
	commit: string;
}

/** `[major, minor, patch]` of `vX.Y.Z` or `X.Y.Z`; undefined for anything else. */
function versionParts(version: string): [number, number, number] | undefined {
	const match = STABLE_TAG.exec(version.startsWith("v") ? version : `v${version}`);
	if (match === null) return undefined;
	return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/** Whether `candidate` is a strictly newer stable version than `base` (`v` prefix optional on both); false when either is not `X.Y.Z`. */
export function isNewerVersion(candidate: string, base: string): boolean {
	const a = versionParts(candidate);
	const b = versionParts(base);
	if (a === undefined || b === undefined) return false;
	for (let i = 0; i < 3; i += 1) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
	return false;
}

/** The newest stable release in `git ls-remote --tags` output; undefined when it lists none. */
export function newestStableRelease(lsRemote: string): StableRelease | undefined {
	const commits = new Map<string, string>();
	for (const line of lsRemote.split("\n")) {
		const [sha, ref] = line.trim().split(/\s+/);
		if (sha === undefined || ref === undefined || !ref.startsWith("refs/tags/")) continue;
		const name = ref.slice("refs/tags/".length);
		if (name.endsWith("^{}")) commits.set(name.slice(0, -3), sha);
		else if (!commits.has(name)) commits.set(name, sha);
	}
	let newest: StableRelease | undefined;
	for (const [tag, commit] of commits) {
		if (!STABLE_TAG.test(tag)) continue;
		if (newest === undefined || isNewerVersion(tag, newest.tag)) newest = { tag, commit };
	}
	return newest;
}

/** The GitHub release page of `tag` for an `origin` URL (https or ssh); undefined for any other host. */
export function releasePageUrl(remoteUrl: string, tag: string): string | undefined {
	const match =
		/^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(
			remoteUrl.trim(),
		);
	return match === null ? undefined : `https://github.com/${match[1]}/${match[2]}/releases/tag/${tag}`;
}

/** The notice text above the update button: running version → new tag, the release page when known, what the button does. */
export function releaseNoticeText(current: string, latest: string, url: string | undefined): string {
	return [
		`🆕 새 버전이 나왔습니다: v${current.replace(/^v/, "")} → ${latest}`,
		...(url === undefined ? [] : [url]),
		"버튼을 누르면 설치하고 재시작합니다.",
	].join("\n");
}
