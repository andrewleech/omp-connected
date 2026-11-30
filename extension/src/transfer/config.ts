import { homedir } from "node:os";
import { posix } from "node:path";

/**
 * Fixed limits for transfers on this host. There is no config file: every host can send and
 * receive. `allowedRoots` and `protectedPaths` bound where an incoming project may be written.
 */
export interface TransferLimits {
	/** Absolute or `~`-prefixed roots under which a destination project path is accepted. */
	allowedRoots: string[];
	/** Absolute or `~`-prefixed paths, always including `DEFAULT_PROTECTED_PATHS`. */
	protectedPaths: string[];
	/** Largest total an incoming transfer may declare, in bytes. */
	maxTransferBytes: number;
}

/** A project must be strictly beneath one of these; `~` is the host's home directory. */
export const DEFAULT_ALLOWED_ROOTS: readonly string[] = ["~"];
/**
 * A project may not be placed on, above or below these. The destination service also protects
 * every file directly below the home directory whose name starts with "."; the shell start-up
 * files listed here cover ones not yet present.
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

export const DEFAULT_TRANSFER_LIMITS: Readonly<TransferLimits> = {
	allowedRoots: [...DEFAULT_ALLOWED_ROOTS],
	protectedPaths: [...DEFAULT_PROTECTED_PATHS],
	maxTransferBytes: DEFAULT_MAX_TRANSFER_BYTES,
};

/** Expands a leading `~` or `~/` against `home`. Other values, including `~user/...`, are returned unchanged. */
export function expandHome(value: string, home: string = homedir()): string {
	if (value === "~") return home;
	if (value.startsWith("~/")) return posix.join(home, value.slice(2));
	return value;
}

/** Resolves policy paths against `home`. */
export function resolvePolicy(
	limits: Pick<TransferLimits, "allowedRoots" | "protectedPaths">,
	home: string = homedir(),
): { home: string; allowedRoots: string[]; protectedPaths: string[] } {
	return {
		home,
		allowedRoots: limits.allowedRoots.map((root) => expandHome(root, home)),
		protectedPaths: limits.protectedPaths.map((path) => expandHome(path, home)),
	};
}
