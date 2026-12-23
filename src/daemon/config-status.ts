// 적용 config 본문·리로드 오류·재시작 필요 키를 모아 `status`가 보고한다; `reloadConfig` 본문도 여기 있다
// (daemon.ts의 LOC 래칫을 지키려고 옮겼다).

import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import type { ChannelAdapter } from "../channel/adapter";
import { configuredDiscordChannelIds } from "../channel/backfill";
import { ConfigError, type JabbuConfig, loadConfig } from "../config";
import type { ChatPlatform } from "../core/origin-key";
import type { Logger } from "../log";
import { readConfigText, recordLastGoodConfig } from "../ops/apply";
import { redactThenClip } from "../redact";
import type { ApprovalBroker } from "../safety/approval";
import type { Store } from "../store/db";
import { peerCallPolicyOf } from "./daemon-store";
import { discordPolicyOf } from "./discord-policy";
import { workspaceProblem } from "./doctor-checks";
import { currentReloadStep, planReload, type ReloadPlan, type ReloadResult, runStep as step } from "./reload";

/** 리로드를 부른 경로 (IPC `reload`, SIGHUP, config.json 감시). */
export type ReloadTrigger = "ipc" | "sighup" | "watch";

/** `status`가 보고하는 config 상태; 값이 없으면 키를 생략한다. */
export interface ConfigStatusFields {
	/** 적용 중인 config.json 본문의 SHA-256 64자 hex. */
	configDigest?: string;
	/** 마지막 리로드 실패 (redact·200자). */
	configError?: string;
	/** 마지막 성공 리로드가 보고한 재시작 필요 키. */
	restartRequired?: string[];
}

export const CONFIG_ERROR_MAX_CHARS = 200;

export function configDigestOf(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

/** config 상태의 최신 값: 부팅 본문 digest, 마지막 리로드의 성공·실패와 보류 키를 들고 있다. */
export class ConfigStatusTracker {
	#digest: string | undefined;
	#error: string | undefined;
	#restartRequired: readonly string[] = [];

	/** 부팅: 이 프로세스가 읽은 config.json 본문의 digest. 본문을 못 읽었으면 digest 없음. */
	applyBoot(text: string | undefined): void {
		this.#digest = text === undefined ? undefined : configDigestOf(text);
	}

	/** 성공한 리로드: 오류를 지우고 보류 키를 교체한다; 파일이 그대로일 때만(`!stale`) digest를 새로 잡는다. */
	applySuccess(text: string | undefined, restartRequired: readonly string[], stale: boolean): void {
		this.#error = undefined;
		this.#restartRequired = [...restartRequired];
		if (text !== undefined && !stale) this.#digest = configDigestOf(text);
	}

	/** 실패한 리로드: digest와 보류 키는 그대로 두고 redact한 오류만 남긴다. */
	applyFailure(error: unknown, partial: boolean): void {
		const message = error instanceof Error ? error.message : String(error);
		this.#error = redactThenClip(`${partial ? "부분 적용: " : ""}${message}`, CONFIG_ERROR_MAX_CHARS);
	}

	fields(): ConfigStatusFields {
		return {
			...(this.#digest === undefined ? {} : { configDigest: this.#digest }),
			...(this.#error === undefined ? {} : { configError: this.#error }),
			...(this.#restartRequired.length === 0 ? {} : { restartRequired: [...this.#restartRequired] }),
		};
	}
}

export interface ConfigReloadDeps {
	current(): JabbuConfig;
	apply(next: JabbuConfig): void;
	log: Logger;
	store: Pick<Store, "setLogChannel" | "setAlertChannel" | "setPeerCallPolicy"> | undefined;
	quota: { maybePoll(): void } | undefined;
	broker: Pick<ApprovalBroker, "setEscalationChannel"> | undefined;
	adapters: Pick<Map<ChatPlatform, ChannelAdapter>, "get">;
	status: ConfigStatusTracker;
}

function isFile(path: string): boolean {
	try {
		return statSync(path).isFile();
	} catch {
		return false;
	}
}

/**
 * The files the next boot cannot start without: the top-level `ompConfigOverlay` and the bot token file. Only their
 * existence is checked here; preset overlays, repositories and token contents stay boot-time checks.
 */
function requireBootFiles(fresh: JabbuConfig): void {
	const overlay = fresh.ompConfigOverlay;
	if (overlay !== undefined && !isFile(overlay))
		throw new ConfigError("config_invalid", overlay, "field=ompConfigOverlay not a file");
	const tokenFile = fresh.channels.discord?.botTokenFile;
	if (tokenFile !== undefined && !isFile(tokenFile)) throw new ConfigError("secret_missing", tokenFile);
}

/** Why a daemon start would refuse the config on disk; undefined when it would not. */
function bootCheckError(homeDir: string): string | undefined {
	try {
		return workspaceProblem(loadConfig(homeDir).workspaceDir);
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

/**
 * `jabbu-pocket reload` / SIGHUP 본문: 새 config.json을 읽어 live 필드를 적용하고 restart-bound 필드는 보고만 한다
 * (실패한 파일은 실행 중인 config를 건드리지 않는다).
 */
export function runConfigReload(deps: ConfigReloadDeps, trigger: ReloadTrigger): ReloadResult {
	const current = deps.current();
	const text = readConfigText(current.homeDir);
	let plan: ReloadPlan;
	try {
		const fresh = loadConfig(current.homeDir, { checkTokens: false, bootChecks: false });
		requireBootFiles(fresh);
		plan = planReload(current, fresh);
		// `warnings` is no reload field: carry the new file's own, so a typo'd key is flagged on reload as at boot.
		if (fresh.warnings === undefined) delete plan.next.warnings;
		else plan.next.warnings = fresh.warnings;
		for (const w of fresh.warnings ?? []) deps.log.warn("config_warning", { ...w, trigger });
		deps.apply(plan.next);
		const discord = plan.next.channels.discord;
		// `channels` stays restart-bound apart from Discord's live policy keys, so these still carry the started values.
		step("logChannelId", () => deps.store?.setLogChannel({ discord: discord?.logChannelId }));
		step("alertChannelId", () => deps.store?.setAlertChannel({ discord: discord?.alertChannelId }));
		if (plan.changed.includes("peerSilenceAlert"))
			step("peerSilenceAlert", () => deps.store?.setPeerCallPolicy(peerCallPolicyOf(plan.next)));
		if (plan.changed.includes("quotaGate")) step("quotaGate", () => deps.quota?.maybePoll());
		step("escalationChannelId", () => deps.broker?.setEscalationChannel({ discord: discord?.escalationChannelId }));
		// The reload-carried Discord policy: `channels.discord`'s connection keys plus the top-level peer hop cap.
		step("channels.discord", () => deps.adapters.get("discord")?.setChannelPolicy(discordPolicyOf(plan.next)));
		const channelIds = configuredDiscordChannelIds(discord);
		if (channelIds.length > 0) {
			step("channels.discord.quarantine", () => {
				const cleared = deps.adapters.get("discord")?.recheckUnreadableChannels?.(channelIds) ?? 0;
				if (cleared > 0) deps.log.info("discord_quarantine_recheck", { trigger, cleared, channels: channelIds.length });
			});
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		const partial = deps.current() !== current;
		deps.status.applyFailure(error, partial);
		if (partial) deps.log.warn("config_reload_partial", { trigger, field: currentReloadStep.field, error: message });
		else deps.log.warn("config_reload_failed", { trigger, error: message });
		return partial ? { ok: false, error: message, partial: true } : { ok: false, error: message };
	}
	const changed = plan.changed.join(",") || "-";
	const restartFields = plan.restartRequired.join(",");
	const cli = plan.cli.join(",") || "-";
	deps.log.info("config_reloaded", { trigger, changed, restart_required: restartFields || "-", cli });
	// Only a file the running daemon fully applies and would boot on is a rollback target: a reload skips the boot
	// checks (token files, repositories, preset overlays, the workspace), and apply's rollback restarts on this very file.
	const bootError = restartFields === "" ? bootCheckError(current.homeDir) : undefined;
	const stale = text === undefined || readConfigText(current.homeDir) !== text;
	if (restartFields !== "")
		deps.log.info("last_good_config_skipped", { reason: "restart_required", fields: restartFields });
	else if (stale) deps.log.warn("last_good_config_skipped", { reason: "config_changed_during_reload" });
	else if (bootError !== undefined)
		deps.log.warn("last_good_config_skipped", { reason: "boot_check_failed", error: bootError });
	else if (text !== undefined)
		recordLastGoodConfig(current.homeDir, (error) => deps.log.warn("last_good_config_failed", { error }), text);
	const warnings = plan.next.warnings ?? [];
	deps.status.applySuccess(text, plan.restartRequired, stale);
	return { ok: true, changed: plan.changed, restartRequired: plan.restartRequired, cli: plan.cli, warnings };
}
