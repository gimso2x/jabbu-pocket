/** A minimal Discord config that loads; `overrides` replaces top-level fields and `discord` replaces fields inside channels.discord. */
export function discordConfig(
	overrides: Record<string, unknown> = {},
	discord: Record<string, unknown> = {},
): Record<string, unknown> {
	return {
		schemaVersion: 1,
		channels: {
			discord: {
				ownerUserId: "100000000000000001",
				applicationId: "600000000000000000",
				botTokenFile: "secrets/bot.token",
				...discord,
			},
		},
		ompExecutable: "/usr/local/bin/omp",
		workspaceDir: "workspace",
		...overrides,
	};
}
