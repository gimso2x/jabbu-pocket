import { isAbsolute } from "node:path";
import { asRecord, CONTROL_CHARS, invalid, recordAt, rejectUnknownKeys, SSH_TARGET } from "./config-validate";

const DASHBOARD_KEYS = new Set([
	"port",
	"bind",
	"allowedHosts",
	"opsStatus",
	"usageLimits",
	"peerHomes",
	"channelNames",
]);

/** Validates optional `dashboard` sub-blocks (`opsStatus`, `peerHomes`, `channelNames`) and rejects unknown keys. */
export function validateDashboardExtras(configPath: string, record: Record<string, unknown>): void {
	if (record.opsStatus !== undefined) {
		const ops = recordAt(configPath, record.opsStatus, "dashboard.opsStatus");
		if (
			!Array.isArray(ops.command) ||
			ops.command.length === 0 ||
			!ops.command.every((part) => typeof part === "string" && part !== "" && !CONTROL_CHARS.test(part))
		) {
			invalid(configPath, "dashboard.opsStatus.command");
		}
		if (ops.url !== undefined && (typeof ops.url !== "string" || !/^https?:\/\/\S+$/.test(ops.url))) {
			invalid(configPath, "dashboard.opsStatus.url");
		}
		rejectUnknownKeys(configPath, ops, "dashboard.opsStatus", ["command", "url"]);
	}
	if (record.peerHomes !== undefined) {
		if (!Array.isArray(record.peerHomes)) invalid(configPath, "dashboard.peerHomes");
		const names = new Set<string>();
		record.peerHomes.forEach((entry: unknown, i: number) => {
			const peer = recordAt(configPath, entry, `dashboard.peerHomes.${i}`);
			rejectUnknownKeys(configPath, peer, `dashboard.peerHomes.${i}`, ["name", "home", "ssh"]);
			const { name, home, ssh } = peer;
			if (typeof name !== "string" || name === "" || name.length > 20 || /[:\s]/.test(name) || names.has(name)) {
				invalid(configPath, `dashboard.peerHomes.${i}.name`);
			}
			names.add(name);
			if (typeof home !== "string" || (!isAbsolute(home) && !(ssh !== undefined && home.startsWith("~/")))) {
				invalid(configPath, `dashboard.peerHomes.${i}.home`);
			}
			if (ssh !== undefined && (typeof ssh !== "string" || !SSH_TARGET.test(ssh))) {
				invalid(configPath, `dashboard.peerHomes.${i}.ssh`);
			}
		});
	}
	if (record.channelNames !== undefined) {
		const ch = asRecord(record.channelNames);
		if (!ch || Object.entries(ch).some(([k, v]) => !k || typeof v !== "string" || !v.trim() || v.length > 40)) {
			invalid(configPath, "dashboard.channelNames");
		}
	}
	rejectUnknownKeys(configPath, record, "dashboard", DASHBOARD_KEYS);
}
