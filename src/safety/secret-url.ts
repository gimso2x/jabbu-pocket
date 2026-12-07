/**
 * Credential parts of a URL value: the userinfo password, path segments and query/fragment values. The scheme
 * and host stay unindexed, so hostnames never mask. A value that is not a URL is indexed whole — over-masking a
 * path beats leaking a password.
 */
export function indexUrlValue(value: string, index: (candidate: string) => void): void {
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		index(value);
		return;
	}
	const decoded = (part: string): string => {
		try {
			return decodeURIComponent(part);
		} catch {
			return part;
		}
	};
	// The URL parser keeps userinfo, path and hash percent-encoded, but a leak shows the value as the service uses it:
	// decoded. Both forms are indexed.
	const parts = [
		url.password,
		...url.pathname.split("/"),
		...url.searchParams.values(),
		...url.hash.slice(1).split(/[/?&=]/),
	];
	for (const part of parts) {
		if (part === "") continue;
		index(part);
		const plain = decoded(part);
		if (plain !== part) index(plain);
	}
}
