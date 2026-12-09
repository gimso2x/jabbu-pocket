import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { profileExportLines, remoteShellQuote } from "../core/remote-shell";
import type { Logger } from "../log";
import { OmpDriverError } from "./driver";
import { type RpcChild, type RpcSpawnOptions, spawnProcessGroup } from "./rpc-child";

/**
 * 원격 ssh-omp 호스트의 작업 레인 omp(`--mode rpc-ui`)를 SSH stdio 파이프로 구동하는 `RpcOmpDriverOptions.spawn`
 * 어댑터. 로컬 argv를 원격 셸 명령 한 줄로 바꿔 `ssh -T`로 띄우고, 필요하면 `systemd-run --user --scope`로 감싼다.
 *
 * `src/omp/`는 계층 게이트 때문에 dispatch·ops를 import할 수 없으므로 셸 쿼팅·프로필 헬퍼는 `core/remote-shell`에서
 * 가져오고, 프로세스 그룹 스폰은 같은 디렉터리의 `spawnProcessGroup`을 그대로 쓴다.
 */

const SESSION_DIR_FLAG = "--session-dir";
const CONFIG_FLAG = "--config";

/** `laneSessionRoot`가 없을 때 overlay 캐시를 두는 원격 홈 아래 경로. */
export const DEFAULT_OVERLAY_DIR = "~/.jabbu-remote-lanes/overlays";

/** 원격 셸 경로 한 단어: `~`·`~/…`는 `$HOME`으로 풀고(따옴표 안에 두면 안 펼쳐진다), 나머지는 인용한다. */
export function remotePathArg(path: string): string {
	if (path === "~") return '"$HOME"';
	if (path.startsWith("~/")) return `"$HOME"/${remoteShellQuote(path.slice(2))}`;
	return remoteShellQuote(path);
}

/** 읽을 수 없는 overlay 파일의 오류: 원격 `--config`가 무의미한 로컬 경로로 조용히 떨어지지 않게 던진다. */
const overlayUnreadable = (file: string, error: unknown): Error =>
	new Error(`overlay_unreadable: ${file} (${(error as NodeJS.ErrnoException).code ?? String(error)})`);

/** 로컬 overlay 파일의 sha256(16진). 파일을 못 읽으면 `overlay_unreadable`을 던진다(원격 동기화 불가). */
export const overlaySha256 = (file: string): string => {
	try {
		return createHash("sha256").update(readFileSync(file)).digest("hex");
	} catch (error) {
		throw overlayUnreadable(file, error);
	}
};

/** 원격 overlay 경로: `<overlayDir>/<sha>.yml`. 같은 내용은 같은 경로라 캐시 히트다. */
export const remoteOverlayPath = (overlayDir: string, sha: string): string => `${overlayDir}/${sha}.yml`;

/** systemd 단위 이름으로 못 쓰는 글자를 `-`로 접는다(단위 이름은 `[A-Za-z0-9:_.-]`만). */
export const sanitizeUnitPart = (value: string): string =>
	value
		.replace(/[^A-Za-z0-9_.-]/g, "-")
		.replace(/-+/g, "-")
		.slice(0, 64);

/**
 * `jabbu-lane-<sanitized>-<hash8>` 형태의 단위 이름. 해시는 레인 식별자(seed)에서 뽑아 sanitize·절단 뒤에도 서로
 * 다른 레인이 다른 단위를 갖는다. 이름 부분은 접미사(`-<hash8>`, 9자) 자리를 남기고 먼저 자른다.
 */
export const laneUnitName = (raw: string, seed: string = raw): string => {
	const hash = createHash("sha256").update(seed).digest("hex").slice(0, 8);
	const name = sanitizeUnitPart(raw).slice(0, 55).replace(/-+$/, "") || "lane";
	return `jabbu-lane-${name}-${hash}`;
};

/** systemd 격리 설정: 단위 이름과 메모리 상한. */
export interface SystemdIsolation {
	unit: string;
	memoryHigh?: string;
	memoryMax?: string;
}

/** `systemd-run --user --scope --quiet --unit=<unit> [-p MemoryHigh=..] [-p MemoryMax=..] --`. The value-bearing
 * fragments are shell-quoted here: they join the remote one-liner in `buildRemoteScript`, so the join site — not
 * the validators — guarantees no injection, as for every other value there. The validators hold today (unit
 * sanitized via `sanitizeUnitPart`/`laneUnitName`, memory via `MEMORY_LIMIT`); this is defense-in-depth. */
export function systemdRunArgv(isolation: SystemdIsolation): string[] {
	const out = ["systemd-run", "--user", "--scope", "--quiet", remoteShellQuote(`--unit=${isolation.unit}`)];
	if (isolation.memoryHigh !== undefined) out.push("-p", remoteShellQuote(`MemoryHigh=${isolation.memoryHigh}`));
	if (isolation.memoryMax !== undefined) out.push("-p", remoteShellQuote(`MemoryMax=${isolation.memoryMax}`));
	return [...out, "--"];
}

/** 원격 overlay 하나: 원격 경로와 그 내용(base64). */
export interface OverlayUpload {
	remotePath: string;
	base64: string;
}

export interface SshRpcSpawnInput {
	/** `dispatchHosts.<h>.ssh`의 ssh 대상(`user@host`). */
	sshTarget: string;
	/** 원격 omp 실행 경로(`dispatchHosts.<h>.ompBin`); 생략하면 `omp`. */
	ompBin?: string;
	/** 원격 작업 디렉터리(원격 스크립트가 `cd`하는 곳). */
	remoteCwd: string;
	/** 원격 세션 디렉터리(절대경로): 로컬 `--session-dir` 값을 이 값으로 바꾼다. */
	remoteSessionDir: string;
	/** overlay 원격 캐시 디렉터리; 기본 `DEFAULT_OVERLAY_DIR`. */
	overlayDir?: string;
	/** config `ompProfile`: 원격 셸에 `OMP_PROFILE`을 세운다. */
	ompProfile?: string;
	/** systemd 격리(없으면 일반 exec 경로). */
	systemd?: SystemdIsolation;
	/**
	 * 테스트 seam: overlay 로컬 파일 → 업로드(base64). 기본은 파일을 읽어 base64로 만든다. `undefined`면 치환 없이
	 * 로컬 `--config` 값을 그대로 둔다.
	 */
	overlayUpload?: (localFile: string, remotePath: string) => OverlayUpload | undefined;
	/** 테스트 seam: 프로세스 그룹 스폰; 기본 `spawnProcessGroup`. */
	spawnChild?: (argv: string[], options: RpcSpawnOptions) => RpcChild;
	/** 테스트 seam: systemd 단위 정리(`systemctl --user stop <unit>`). */
	stopUnit?: (unit: string) => Promise<void>;
	/** 테스트 seam: 단위 정지 ssh 자식 스폰; 기본 `Bun.spawn`. */
	spawnStopUnit?: (argv: string[]) => { exited: Promise<unknown>; kill(): void };
	/** 단위 정지의 상한(ms); 기본 `STOP_UNIT_TIMEOUT_MS`. */
	stopTimeoutMs?: number;
	log?: Logger;
}

/** `RpcChild` + 정리 훅: 드라이버 stop 뒤 원격 systemd 단위를 멈춘다. */
export interface SshRpcChild extends RpcChild {
	/** 이 child가 띄운 systemd 단위를 멈춘다(단위가 없으면 no-op). 반복 호출은 안전하다. */
	cleanup(): Promise<void>;
}

/** 설정된 ssh 옵션: `-T`(tty 없음), BatchMode(비밀번호 프롬프트 금지), ServerAlive(끊김 감지), ConnectTimeout(블랙홀 호스트가 ready 30초를 통째로 태우지 않게). */
export const SSH_OPTIONS: readonly string[] = [
	"-T",
	"-o",
	"BatchMode=yes",
	"-o",
	"ServerAliveInterval=10",
	"-o",
	"ServerAliveCountMax=2",
	"-o",
	"ConnectTimeout=10",
];

/** `ssh <옵션> -- <target> <remote-command>`: `--`는 호스트 앞에 둔다(호스트 뒤 단어는 원격 명령 일부가 된다). */
export function sshArgv(sshTarget: string, remoteCommand: string): string[] {
	return ["ssh", ...SSH_OPTIONS, "--", sshTarget, remoteCommand];
}

/** 기본 overlay 업로드: 로컬 파일을 읽어 base64로. 파일을 못 읽으면 `overlay_unreadable`을 던진다. */
export function readOverlayUpload(localFile: string, remotePath: string): OverlayUpload {
	try {
		return { remotePath, base64: readFileSync(localFile).toString("base64") };
	} catch (error) {
		throw overlayUnreadable(localFile, error);
	}
}

/**
 * 원격 셸 스크립트 한 줄: `mkdir -p <sessionDir> && cd <cwd> && <PATH·프로필> && <overlay 동기화> && exec <omp> …`.
 * 로컬 argv의 `--session-dir`·`--config`(overlay) 값은 원격 경로로 치환되고, systemd 격리가 있으면 `exec` 자리에
 * `systemd-run … --`가 끼운다(원격에 systemd-run이 없으면 같은 줄의 `else`가 일반 exec 경로로 간다).
 */
export function buildRemoteScript(input: SshRpcSpawnInput, argv: readonly string[]): string {
	const uploads: OverlayUpload[] = [];
	const words: string[] = [];
	for (let i = 1; i < argv.length; i += 1) {
		const arg = argv[i] as string;
		const next = argv[i + 1];
		if (arg === SESSION_DIR_FLAG && next !== undefined) {
			words.push(remoteShellQuote(arg), remotePathArg(input.remoteSessionDir));
			i += 1;
			continue;
		}
		if (arg === CONFIG_FLAG && next !== undefined && next !== "") {
			words.push(remoteShellQuote(arg), remotePathArg(configTargetPath(input, next, uploads)));
			i += 1;
			continue;
		}
		if (arg.startsWith(`${CONFIG_FLAG}=`) && arg.length > CONFIG_FLAG.length + 1) {
			words.push(
				remoteShellQuote(`${CONFIG_FLAG}=${configTargetPath(input, arg.slice(CONFIG_FLAG.length + 1), uploads)}`),
			);
			continue;
		}
		words.push(remoteShellQuote(arg));
	}
	const ompBin = remoteShellQuote(input.ompBin ?? "omp");
	const plainExec = ["exec", ompBin, ...words].join(" ");
	const execLine =
		input.systemd === undefined
			? plainExec
			: `if command -v systemd-run >/dev/null 2>&1; then exec ${[
					...systemdRunArgv(input.systemd),
					ompBin,
					...words,
				].join(" ")}; else ${plainExec}; fi`;
	return [
		`mkdir -p ${remotePathArg(input.remoteSessionDir)}`,
		`cd ${remotePathArg(input.remoteCwd)}`,
		'export PATH="$HOME/.bun/bin:$HOME/.local/bin:$PATH"',
		...profileExportLines(input.ompProfile),
		...uploads.map(overlaySyncLine),
		execLine,
	].join(" && ");
}

/** 로컬 `--config` 값의 원격 목적지: sha256 경로(업로드 준비). 파일을 못 읽으면 던진다; seam이 `undefined`를 돌려줄 때만 로컬 값을 그대로 둔다. */
function configTargetPath(input: SshRpcSpawnInput, local: string, uploads: OverlayUpload[]): string {
	const sha = overlaySha256(local);
	const remotePath = remoteOverlayPath(input.overlayDir ?? DEFAULT_OVERLAY_DIR, sha);
	const upload = (input.overlayUpload ?? readOverlayUpload)(local, remotePath);
	if (upload === undefined) return local;
	uploads.push(upload);
	return remotePath;
}

/** overlay 업로드 한 줄: 캐시가 없거나 내용이 깨졌으면 임시 파일에 쓰고 sha256 확인 뒤 원자적으로 바꾼다. */
export function overlaySyncLine(upload: OverlayUpload): string {
	const path = remotePathArg(upload.remotePath);
	const sha = createHash("sha256").update(Buffer.from(upload.base64, "base64")).digest("hex");
	const sum = (target: string): string => `sha256sum ${target} | cut -d' ' -f1`;
	const tmp = `${path}.tmp.$$`;
	return [
		`if [ ! -s ${path} ] || [ "$(${sum(path)})" != "${sha}" ]; then`,
		`mkdir -p $(dirname ${path}) &&`,
		`printf '%s' ${remoteShellQuote(upload.base64)} | base64 -d > ${tmp} && chmod 600 ${tmp} &&`,
		`[ "$(${sum(tmp)})" = "${sha}" ] && mv ${tmp} ${path};`,
		"fi",
	].join(" ");
}

/** `ssh <옵션> -- <target> systemctl --user stop <unit>`: the unit lives on the remote host, not here. */
export function sshStopUnitArgv(sshTarget: string, unit: string): string[] {
	return sshArgv(sshTarget, `systemctl --user stop ${remoteShellQuote(unit)}`);
}

/**
 * One `ssh <target> <ompBin> --version` before the spawn: a missing or broken remote omp fails fast with a named
 * error instead of burning the 30s ready timeout on a child that can never become ready. The ssh `ConnectTimeout`
 * bounds the probe; the exit code is the verdict (a missing `omp` exits 127, a broken one non-zero).
 */
export async function probeRemoteOmpRuntime(
	sshTarget: string,
	ompBin?: string,
	spawn: (argv: string[]) => { exited: Promise<number | null> } = (argv) =>
		Bun.spawn(argv, { stdio: ["ignore", "ignore", "ignore"] }),
): Promise<void> {
	let code: number | null;
	try {
		code = await spawn(sshArgv(sshTarget, `${remoteShellQuote(ompBin ?? "omp")} --version`)).exited;
	} catch (error) {
		throw new OmpDriverError(
			"omp_executable_missing",
			`remote omp check failed on ${sshTarget}: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	if (code !== 0)
		throw new OmpDriverError(
			"omp_executable_missing",
			`remote omp not runnable on ${sshTarget}: \`${ompBin ?? "omp"} --version\` exited ${code ?? "killed"}`,
		);
}

/** A remote unit stop that runs past this is killed instead of hanging `driver.stop()` forever (a healthy `systemctl stop` takes seconds; a stuck one never returns). */
const STOP_UNIT_TIMEOUT_MS = 30_000;

/** Stops a remote unit over ssh; a non-zero exit rejects so the failure is observable (the unit may already be gone, but a failed stop must not look like a success). A stop past the timeout is killed, so the wait always ends. */
async function stopSystemdUnit(
	sshTarget: string,
	unit: string,
	spawn: (argv: string[]) => { exited: Promise<unknown>; kill(): void },
	timeoutMs: number,
): Promise<void> {
	const child = spawn(sshStopUnitArgv(sshTarget, unit));
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const code = await Promise.race([
			child.exited,
			new Promise<number>((resolve) => {
				timer = setTimeout(() => resolve(-1), timeoutMs);
			}),
		]);
		if (code === -1) child.kill();
		else if (code !== 0)
			throw new Error(`systemctl --user stop ${unit} failed (ssh exit ${typeof code === "number" ? code : "killed"})`);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

/**
 * `RpcOmpDriverOptions.spawn`으로 넘길 동기 팩토리. 돌려주는 함수는 로컬 argv를 ssh 명령으로 바꿔 프로세스 그룹을
 * 띄우고, `RpcChild`에 systemd 정리 훅(`cleanup`)을 붙인다. child가 스스로 끝나도(정지 포함) 그 훅이 한 번 돈다.
 */
export function createSshRpcSpawn(input: SshRpcSpawnInput): (argv: string[], options?: RpcSpawnOptions) => SshRpcChild {
	const spawnChild = input.spawnChild ?? spawnProcessGroup;
	const spawnStop =
		input.spawnStopUnit ?? ((argv: string[]) => Bun.spawn(argv, { stdio: ["ignore", "ignore", "ignore"] }));
	const stopTimeoutMs = input.stopTimeoutMs ?? STOP_UNIT_TIMEOUT_MS;
	return (argv, options) => {
		const child = spawnChild(
			sshArgv(input.sshTarget, buildRemoteScript(input, argv)),
			options ?? { cwd: process.cwd(), env: {} },
		);
		const unit = input.systemd?.unit;
		let stopped = false;
		const cleanup = async (): Promise<void> => {
			if (stopped || unit === undefined) {
				stopped = true;
				return;
			}
			stopped = true;
			try {
				await (input.stopUnit ?? ((u: string) => stopSystemdUnit(input.sshTarget, u, spawnStop, stopTimeoutMs)))(unit);
			} catch (error) {
				input.log?.warn("ssh_rpc_unit_stop_failed", { unit, error: String(error) });
			}
		};
		if (unit !== undefined)
			void child.exited.then(
				() => cleanup(),
				() => cleanup(),
			);
		return { ...child, cleanup };
	};
}
