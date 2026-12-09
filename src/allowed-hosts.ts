/** A config `allowedHosts` value: an array of bare host names (no scheme, port, path or spaces). */
export function validAllowedHosts(value: unknown): value is string[] {
	return (
		Array.isArray(value) &&
		value.every((host) => typeof host === "string" && /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/i.test(host))
	);
}
