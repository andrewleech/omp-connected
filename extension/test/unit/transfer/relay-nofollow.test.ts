import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { HubTransferClient } from "../../../src/transfer/hub-client.js";
import { RelayError, createRelay } from "../../../src/transfer/relay.js";

let root: string;
let requests: { path: string; query?: Record<string, string> }[];

beforeEach(async () => {
	root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-relay-nofollow-"));
	requests = [];
});

afterEach(async () => {
	await fs.rm(root, { recursive: true, force: true });
});

/** A hub client whose relay confirms every chunk with the size the file really has. */
function client(size: number): HubTransferClient {
	return {
		relay: async (_method: string, requestPath: string, init: { query?: Record<string, string> }) => {
			requests.push({ path: requestPath, query: init.query });
			return { status: 200, body: { ok: true, size } };
		},
	} as unknown as HubTransferClient;
}

test("a regular file is sent", async () => {
	const file = path.join(root, "plain");
	await fs.writeFile(file, "hello");
	const result = await createRelay(client(5)).putFile({ file, stagePath: "project/plain" });
	expect(result.bytes).toBe(5);
	expect(requests).toHaveLength(1);
});

test("a symlink is refused, never followed, and the refusal is not retried", async () => {
	const secret = path.join(root, "secret");
	await fs.writeFile(secret, "do not send");
	const link = path.join(root, "link");
	await fs.symlink(secret, link);

	const error = await createRelay(client(11)).putFile({ file: link, stagePath: "project/link", retries: 3, backoffMs: 1 }).then(
		() => undefined,
		(caught) => caught as RelayError,
	);
	expect(error).toBeInstanceOf(RelayError);
	expect(error?.code).toBe("rejected");
	expect(error?.retryable).toBe(false);
	expect(error?.message).toContain("project/link");
	expect(error?.message).not.toContain(root);
	expect(requests).toHaveLength(0);
});

test("a symlink to a directory is refused too", async () => {
	const dir = path.join(root, "dir");
	await fs.mkdir(dir);
	const link = path.join(root, "dirlink");
	await fs.symlink(dir, link);
	const error = await createRelay(client(0)).putFile({ file: link, stagePath: "project/dirlink", retries: 0 }).then(
		() => undefined,
		(caught) => caught as RelayError,
	);
	expect(error?.code).toBe("rejected");
	expect(requests).toHaveLength(0);
});
