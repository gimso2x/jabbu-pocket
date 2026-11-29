/**
 * Credential parts of a `*_URL` value: the userinfo password, path segments and query/fragment values. The scheme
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
	if (url.password !== "") index(url.password);
	for (const part of [...url.pathname.split("/"), ...url.searchParams.values(), ...url.hash.slice(1).split(/[/?&=]/)])
		index(part);
}
