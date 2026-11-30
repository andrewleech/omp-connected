import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, posix } from "node:path";

/**
 * `transfer.json` for this host. `enabled` lets the host send sessions; `acceptIncoming`
 * lets it receive them. `allowedRoots` and `protectedPaths` bound where an incoming
 * project may be written.
 */
export interface TransferConfig {
	enabled: boolean;
	acceptIncoming: boolean;
	/**
	 * Absolute or `~`-prefixed roots under which a destination project path is accepted.
	 * Required when `acceptIncoming` is true; empty otherwise.
	 */
	allowedRoots: string[];
	/** Absolute or `~`-prefixed paths, always including `DEFAULT_PROTECTED_PATHS`. */
	protectedPaths: string[];
	/** Largest total an incoming transfer may declare, in bytes. */
	maxTransferBytes: number;
	/** Positive overrides for worker timing values, by name. */
	timing: Record<string, number>;
}

export type TransferConfigErrorCode = "invalid" | "disabled";

export class TransferConfigError extends Error {
	readonly code: TransferConfigErrorCode;
	constructor(code: TransferConfigErrorCode, message: string) {
		super(message);
		this.name = "TransferConfigError";
		this.code = code;
	}
}

/** What the helper allows when run by hand without a policy; a host's config never defaults to it. */
export const DEFAULT_ALLOWED_ROOTS: readonly string[] = ["~"];
/**
 * Always protected, whatever the config says. A project may not be placed on, above or below
 * these. The destination service also protects every file directly below the home directory
 * whose name starts with "."; the shell start-up files listed here cover ones not yet present.
 */
export const DEFAULT_PROTECTED_PATHS: readonly string[] = [
	"~/.ssh",
	"~/.omp",
	"~/.claude",
	"~/.config",
	"~/.local/state",
	"~/.local/bin",
	"~/.local/share",
	"~/.aws",
	"~/.gnupg",
	"~/.kube",
	"~/.docker",
	"~/.bashrc",
	"~/.bash_profile",
	"~/.bash_login",
	"~/.profile",
	"~/.zshrc",
	"~/.zshenv",
	"~/.zprofile",
	"~/.gitconfig",
	"~/.netrc",
	"~/.npmrc",
];
export const DEFAULT_MAX_TRANSFER_BYTES = 8 * 1024 ** 3;

const MAX_PATH_LENGTH = 4096;
const MAX_TIMING_KEYS = 64;
const MAX_TIMING_VALUE = 7 * 24 * 60 * 60 * 1000;
const TIMING_KEY_PATTERN = /^[A-Za-z][A-Za-z0-9]{0,63}$/;
const TOP_LEVEL_KEYS = ["enabled", "acceptIncoming", "allowedRoots", "protectedPaths", "maxTransferBytes", "timing"];
/** A key of an earlier schema; ignored with a warning. */
const LEGACY_KEYS = ["destinations"];

/** Paths that have already produced a legacy-key warning in this process. */
const warnedPaths = new Set<string>();

/** `${XDG_CONFIG_HOME:-~/.config}/omp-connected/transfer.json`. */
export function defaultTransferConfigPath(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
	const xdg = env.XDG_CONFIG_HOME;
	const base = xdg && isAbsolute(xdg) ? xdg : join(home, ".config");
	return join(base, "omp-connected", "transfer.json");
}

/** Expands a leading `~` or `~/` against `home`. Other values, including `~user/...`, are returned unchanged. */
export function expandHome(value: string, home: string = homedir()): string {
	if (value === "~") return home;
	if (value.startsWith("~/")) return posix.join(home, value.slice(2));
	return value;
}

function invalid(path: string, reason: string): TransferConfigError {
	return new TransferConfigError("invalid", `Invalid transfer config at ${path}: ${reason}`);
}

function asObject(value: unknown, path: string): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw invalid(path, "expected an object");
	return value as Record<string, unknown>;
}

function asBoolean(value: unknown, path: string): boolean {
	if (value === undefined) return false;
	if (typeof value !== "boolean") throw invalid(path, "expected a boolean");
	return value;
}

function asString(value: unknown, path: string, max = MAX_PATH_LENGTH): string {
	if (typeof value !== "string" || value === "") throw invalid(path, "expected a non-empty string");
	if (value.length > max) throw invalid(path, `longer than ${max} characters`);
	if (/[\u0000-\u001f\u007f]/.test(value)) throw invalid(path, "contains control characters");
	return value;
}

function asConfigPath(value: unknown, path: string): string {
	const text = asString(value, path);
	if (text !== "~" && !text.startsWith("~/") && !text.startsWith("/")) {
		throw invalid(path, "expected an absolute path or a path starting with ~/");
	}
	if (text.split("/").includes("..")) throw invalid(path, "must not contain '..' segments");
	const normal = posix.normalize(text);
	return normal.length > 1 && normal.endsWith("/") ? normal.slice(0, -1) : normal;
}

function asPathList(value: unknown, path: string): string[] {
	if (!Array.isArray(value)) throw invalid(path, "expected an array");
	return value.map((entry, index) => asConfigPath(entry, `${path}[${index}]`));
}

function asMaxBytes(value: unknown, path: string): number {
	if (value === undefined) return DEFAULT_MAX_TRANSFER_BYTES;
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
		throw invalid(path, "expected a positive integer number of bytes");
	}
	return value;
}

function asTiming(value: unknown, path: string): Record<string, number> {
	if (value === undefined) return {};
	const timing = asObject(value, path);
	const keys = Object.keys(timing);
	if (keys.length > MAX_TIMING_KEYS) throw invalid(path, `more than ${MAX_TIMING_KEYS} entries`);
	const result: Record<string, number> = {};
	for (const key of keys) {
		if (!TIMING_KEY_PATTERN.test(key)) throw invalid(`${path}.${key}`, "invalid name");
		const entry = timing[key];
		if (typeof entry !== "number" || !Number.isFinite(entry) || entry <= 0 || entry > MAX_TIMING_VALUE) {
			throw invalid(`${path}.${key}`, `expected a positive number of at most ${MAX_TIMING_VALUE}`);
		}
		result[key] = entry;
	}
	return result;
}

/**
 * Validates parsed JSON. A legacy `destinations` key is ignored; `warn` is told so. Any other
 * unknown key or invalid value throws `TransferConfigError` with code "invalid". A host that
 * accepts incoming transfers must say where: `allowedRoots` has no default.
 */
export function parseTransferConfig(raw: unknown, warn?: (message: string) => void): TransferConfig {
	const root = asObject(raw, "config");
	for (const key of Object.keys(root)) {
		if (LEGACY_KEYS.includes(key)) {
			warn?.(`transfer config key '${key}' is ignored; destinations are the hub's connected hosts`);
		} else if (!TOP_LEVEL_KEYS.includes(key)) {
			throw invalid(`config.${key}`, "unknown field");
		}
	}
	const acceptIncoming = asBoolean(root.acceptIncoming, "config.acceptIncoming");
	let allowedRoots: string[] = [];
	if (root.allowedRoots !== undefined) {
		allowedRoots = asPathList(root.allowedRoots, "config.allowedRoots");
		if (allowedRoots.length === 0) throw invalid("config.allowedRoots", "must not be empty");
		if (allowedRoots.includes("/")) throw invalid("config.allowedRoots", "must not contain the filesystem root");
	} else if (acceptIncoming) {
		throw invalid(
			"config.allowedRoots",
			'required when acceptIncoming is true; list the directories incoming projects may be written under, for example ["~/work"]',
		);
	}
	const protectedPaths = [
		...new Set([
			...(root.protectedPaths === undefined ? [] : asPathList(root.protectedPaths, "config.protectedPaths")),
			...DEFAULT_PROTECTED_PATHS,
		]),
	];
	return {
		enabled: asBoolean(root.enabled, "config.enabled"),
		acceptIncoming,
		allowedRoots,
		protectedPaths,
		maxTransferBytes: asMaxBytes(root.maxTransferBytes, "config.maxTransferBytes"),
		timing: asTiming(root.timing, "config.timing"),
	};
}

function defaultConfig(): TransferConfig {
	return {
		enabled: false,
		acceptIncoming: false,
		allowedRoots: [],
		protectedPaths: [...DEFAULT_PROTECTED_PATHS],
		maxTransferBytes: DEFAULT_MAX_TRANSFER_BYTES,
		timing: {},
	};
}

/**
 * Loads and validates the transfer config. A missing file yields the default (both directions
 * off); unreadable JSON or any invalid field throws `TransferConfigError` with code "invalid".
 * A legacy `destinations` key is reported once per file and process through `options.warn`
 * (default `console.warn`).
 */
export async function loadTransferConfig(
	path?: string,
	options: { home?: string; env?: NodeJS.ProcessEnv; warn?: (message: string) => void } = {},
): Promise<TransferConfig> {
	const home = options.home ?? homedir();
	const file = path ?? defaultTransferConfigPath(options.env ?? process.env, home);
	let text: string;
	try {
		text = await readFile(file, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return defaultConfig();
		throw error;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (error) {
		throw invalid(file, `not valid JSON: ${(error as Error).message}`);
	}
	const warn = options.warn ?? ((message: string) => console.warn(`omp-connected: ${message}`));
	return parseTransferConfig(parsed, (message) => {
		if (warnedPaths.has(file)) return;
		warnedPaths.add(file);
		warn(`${message} (${file})`);
	});
}

/** Throws `disabled` when this host may not send. */
export function assertEnabled(config: TransferConfig): void {
	if (!config.enabled) throw new TransferConfigError("disabled", "Transfer is not enabled");
}

/** Resolves this host's policy paths against `home`. */
export function resolvePolicy(
	config: Pick<TransferConfig, "allowedRoots" | "protectedPaths">,
	home: string = homedir(),
): { home: string; allowedRoots: string[]; protectedPaths: string[] } {
	return {
		home,
		allowedRoots: config.allowedRoots.map((root) => expandHome(root, home)),
		protectedPaths: config.protectedPaths.map((path) => expandHome(path, home)),
	};
}
