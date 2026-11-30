# Send to host: hub transport and hub-derived destinations

Supersedes the ssh/rsync transport and the configured `destinations` list in `20261120_send_to_host_design.md` and `20261121_send_to_host_contracts.md`, and (see "No omp fork" below) the OMP runtime contract of those documents. Everything else in them (state machine, journal, stop handshake, helper op semantics, project plan/apply/undo, conflict box choices) is unchanged unless stated here; reservations, the input fence, departure markers and the `source-departed` state no longer exist. This document describes the implementation.

## Why

`transfer.json` destinations with ssh targets and allowed roots meant the dashboard had nothing to offer until each host was hand configured, and the ompc host id (`user@hostname`) is not the name in a user's ssh config. The hub already knows every host with a connected ompc session and already moves file bytes between the dashboard and a host over its per-host websocket. The transfer uses that channel, so no ssh, rsync, host names or keys are involved.

## Model

- **Destinations** are the hub's live hosts (a hostId with at least one connected agent), excluding the source host. The hub lists all of them. A host is available when one of its connected agents advertises `transfer.dest.v1` and answers `transfer.dest.info` with `acceptIncoming: true` and `hasHelper: true`. Any other host is listed with `available: false` and a reason (no connected session advertises the feature, no answer, incoming transfers disabled, helper not installed). The dashboard shows them in a dropdown and disables the unavailable ones.
- **Destination path** is pre-filled with the source project path mapped to the destination home (same home-relative path; the destination home comes from the helper `hello`). The plan result returns it as `destinationPath` with `destinationHome`. The user can edit it; editing re-plans 500 ms after the last keystroke. A custom path is absolute or `~/...`. The destination host accepts it only when the project is strictly beneath one of its `allowedRoots` (default: its home) and outside every protected path.
- **Control and data both go through the hub.** The source worker (detached process) talks only to the hub with its per-operation Bearer token. The hub relays to an agent connection on the destination host via `callOnHost`, so the destination needs at least one connected ompc session until its own session has launched. After the launch there is no further dependency.
- **Policy lives at the destination.** `acceptIncoming`, `allowedRoots` and `protectedPaths` are read from the destination host's `transfer.json`. The source host config needs only `enabled`. The destination extension replaces any policy in a relayed helper request with its own. `destinations` and all ssh options are removed from the config schema (an old `destinations` key is ignored with a logged warning).
- **No ssh, no rsync.** Project and archive bytes move as raw chunks from the worker to the hub (`/worker/put` body) and as base64 from the hub to the destination extension (`transfer.put`), 256 KiB per chunk, the same limit as `files.write`. Deduplication is file level: the existing project plan (manifest diff of source vs destination, `add`/`replace`/`unchanged`) decides which files are sent, and unchanged files are not sent. If the destination path exists the conflict box still offers: Update project (send changed files only), Leave untouched (session only, default), Cancel. Block-level delta is out of scope.
- **One operation is capped at 256 MiB** (`MAX_UPLOAD_BYTES`) at the hub, counted as the archive plus every sent project file. The destination also refuses a chunk that takes the bytes under the stage directory above the total declared by `stage-dir`.
- **Regular files only.** Uploads carry regular files, so the plan reports a blocker for any symlink entry it would send in `create` or `update` mode, and for any empty directory in `create` mode. `session-only` plans send no project.
- **`ompc send-to-host` no longer transfers.** A command-line send has no hub credentials. The command prints that the transfer runs through the hub and points at Send to host in the dashboard, then exits 69. `ompc-send status` and `recover` still work.

## Extension destination service (`transfer.dest.v1`)

Code: `extension/src/transfer/dest-service.ts`. The extension on the destination host serves these methods on any live session of that host, registered next to `transfer.plan`/`transfer.commit`. They are host-level: the session's share level does not gate them. The feature is advertised at session start when `acceptIncoming` is true and `ompc-transfer-helper` exists. Every call re-reads `transfer.json` and refuses with a forbidden error unless `acceptIncoming` is true.

| Method | Params | Result |
|---|---|---|
| `transfer.helper` | `{ request: <helper request object> }` | the helper reply object (exactly what `ompc-transfer-helper` prints). The extension runs the fixed helper executable with the JSON on stdin, one request per call, 10 minute timeout, stdout limit 4 MiB, request limit 1 MiB, argv fixed (no user values). `request.policy` is discarded and replaced by the host's own `allowedRoots` and `protectedPaths`. |
| `transfer.put` | `{ operationId, stagePath, offset, data(base64), final, sha256?, mode? }` | `{ ok: true, size }`, the bytes held for that part file (the whole file after `final`). |
| `transfer.dest.info` | `{}` | `{ home, hostId, acceptIncoming, allowedRoots, hasHelper }` for the dropdown and the default path. `allowedRoots` has `~` resolved against `home`. |

`transfer.put` rules:

- `operationId` is a valid operation id. `stagePath` is relative, has plain segments (no `..`, `.`, empty segments or control characters), is at most 4096 characters, and names a file below `archive/` or `project/`. It is relative to the operation's stage directory `<journalDir>/<operationId>/stage/` (created by helper `stage-dir`). Directories are created one level at a time with `lstat` checks; a symlink or file on the way is refused.
- `data` is base64 of at most 256 KiB. `mode` is an integer from 0 to 0o777, the source file's permission bits; on the final chunk the file gets `(mode & 0o777) | 0o600`, or `0o600` when `mode` is absent.
- The destination journal must hold the operation with role `destination` and state `prepared` or `staged`, else forbidden.
- In-flight data is written to `stage/.parts/<hash>.part` (opened with `O_NOFOLLOW`), outside `archive/` and `project/`. A chunk at offset 0 starts the file over; a later offset must not be beyond what is written. The final chunk truncates to its end, checks `sha256` when given (a mismatch discards the part file and answers invalid), syncs, sets the mode and renames the part file onto the stage path. A repeated final chunk for a file already in place with the same size (and hash, when given) is answered without rewriting it.
- Byte cap: `stage-dir` writes `{ totalBytes }` to `<journalDir>/<operationId>/stage.json`. `put` refuses a chunk that would take the bytes under the stage directory (finished files plus `.parts`) above that total, and fails with not-found when `stage.json` is missing. The ledger is kept in memory per operation and rebuilt from disk after a restart.
- Calls for one operation are serialised.

## Hub

- `POST /api/hosts/:host/sessions/:instance/transfer/destinations` (dashboard): the hub computes the list itself from the registry (it is not forwarded to the source extension): `[{ hostId, label, available, reason?, home?, acceptIncoming }]`, calling `transfer.dest.info` on each candidate host (10 s timeout, cached 30 s, failures included, a failure marks the host unavailable). The source host is excluded. The source session must be live and advertise `session.transfer.v1`.
- `plan` and `commit` request bodies: `destination` is a hostId; `destinationPath` is optional (absolute, or home-relative `~/...`). Both routes answer 400 when the destination is the source host and 503 `destination-offline` when no connected agent of the destination advertises `transfer.dest.v1`. The hub passes `destination` and `destinationPath` to the source extension unchanged. The `plan` result includes `destinationPath` (the default or the validated custom one) and `destinationHome`.
- **Plan credential.** `plan` issues a credential for the request and passes it to `transfer.plan` as `planCredential: { id, token, expiresAt, hubUrl }`. The id is `plan-<uuid>`, the token is a random secret held in hub memory as a SHA-256 verifier, and the credential lives 5 minutes (`TRANSFER_PLAN_TOKEN_TTL_MS`). It is bound to the source host, source instance and destination host. It is used in place of an operation id in the helper relay path, relays only `hello` and `inspect`, cannot renew, and cannot put (403 `plan-credential`). The extension writes it into the private plan request file for `ompc-send plan`.
- **Worker routes** (Bearer operation token, same renewal rules): `POST /api/transfers/:id/worker/helper` body `{ request, destination? }` -> `{ reply }`; `POST /api/transfers/:id/worker/put` raw body chunk with query `stagePath, offset, final, sha256?, mode?, destination?`. The operation must exist and be unfinished (409 `finished`). A `destination` in the request must equal the operation's bound destination (403 `destination-mismatch`). The hub picks the longest-connected live agent on that host that advertises `transfer.dest.v1` and forwards.
- **Relay op allowlist.** `request.op` must be one of `hello`, `inspect`, `prepare`, `stage-dir`, `stage-status`, `import-session`, `publish-project`, `rollback`, `launch`, `cancel-launch`, `verify-arrival`, `status`, `restore-project`, `complete`, `cleanup`, else 400. A plan credential relays only `hello` and `inspect`; another op answers 403 `op-not-allowed`. `rollback` is in the list so the `rollback` recovery action and automatic aborts can undo a destination record and imported session. A relayed request is limited to 4 MiB of JSON (413). Deadline for `helper` is 11 minutes.
- **Put limits.** `stagePath` is relative, at most 1024 characters, without `..`, empty segments, backslashes or control characters. `offset` is a non-negative integer, `final` is `0` or `1`, `sha256` is 64 hex characters, `mode` is an integer 0 to 511. The body is read under a 256 KiB limit (413 `chunk-too-large`). One put per operation may be in flight; another answers 429 `put-in-flight` with `Retry-After: 1`. Staged bytes are counted per operation as the furthest offset written per file, so a file sent again from offset 0 is not counted twice; a chunk that takes the total above `MAX_UPLOAD_BYTES` (256 MiB, `maxOperationBytes` for tests) answers 413 `operation-byte-cap`. The counts are dropped when the operation finishes or is terminal. Deadline for `put` is 60 s.
- **Errors.** No live agent on the destination host that advertises `transfer.dest.v1`, or a disconnect during the call, answers 503 `destination-offline`. No reply in time answers 504 `destination-timeout`. An error from the destination extension keeps its mapped status with `code: "destination-error"`. Tokens are redacted from messages. Worker relay routes are not rate limited.
- `types.ts`: `SESSION_TRANSFER_FEATURE` unchanged (source side); `TRANSFER_DEST_FEATURE = "transfer.dest.v1"`; `TransferDestinationsResult` is `TransferDestination[]`; `TransferDestInfo`, `TransferHelperParams`, `TransferPutParams` and `TransferPlanParams` carry the shapes above.

## Worker (source)

- `ssh.ts` is replaced by `relay.ts`. `callHelper(request)` posts `{ request: { ...request, protocol: 1 } }` to `/worker/helper` and returns the helper's reply (an `ok: false` reply is returned, not thrown). `putFile({ file, stagePath, expectedSha256?, mode?, retries?, ... })` posts 256 KiB chunks to `/worker/put` with `stagePath`, `offset`, `final`, `mode` in the query, and sends the file's SHA-256 with the final chunk. The hash is computed while reading; if the plan recorded one and the result differs, or the file changes size while it is read, the upload fails as `changed`. The destination's reported size must equal the local size after `final`. Both use `hub-client.relay`, which renews the token on `token-expired` or `token-invalid` and does not retry; the relay decides what is retried.
- Retries: a retryable failure (503 offline, 504 timeout, network, 429 or 5xx) restarts the whole file at offset 0, `putRetries` extra times (default 3) with `putBackoffMs` (default 1 s) times the attempt number between them. Other 4xx answers are not retried. A partial file is never resumed; the helper's `stage-status` op exists but the worker does not call it.
- The plan uses the plan credential through a client that cannot renew (`planTarget`). `run` uses the operation token.
- `plan` blockers include: symlinks the plan would send in `create` and `update`, empty directories in `create`, a destination without OMP or `ompc`, a destination helper protocol mismatch. rsync presence is not checked.
- The archive (the output of `packSession`) and each planned project file are sent with `putFile` after `stage-dir` (called at `source-stopped` with `totalBytes` = archive bytes plus bytes of the files to send) into `stage/archive/session.tar` and `stage/project/<rel>`. The rest of the protocol (helper `prepare`, `import-session`, `publish-project`, `launch`, ...) follows the "No omp fork" section.
- `worker` no longer uses `OMPC_TRANSFER_SSH`; `buildRsyncArgv`, rsync retries and the ssh option allowlist are deleted. The worker needs no direct network path to the destination, only to the hub (already required).

## Helper

- `stage-dir` gains optional `totalBytes`, written to `stage.json` and returned; a call without it keeps the recorded total. `stage-status` (read only) returns `{ files: [{ path, size }], totalBytes }` for the stage directory, skipping `.parts`, and fails with `too-many-files` above 100,000 files. `hello` still reports `rsync` but nothing uses it.
- Helper policy is supplied by the destination extension (`transfer.helper` replaces `request.policy` with the host's own config). The helper stays executable by an operator as before, and always applies built-in protected paths and the journal directory.

## Dashboard

- The dialog replaces the destination picker with a dropdown of hub hosts (unavailable ones disabled with the reason) and a destination path input. Choosing a host plans with the default path; the input is then pre-filled from the plan result and shows the destination home as a hint. Changing either re-plans (debounced). With no available host the dialog says that a host needs a connected ompc session with incoming transfers enabled. The conflict box labels are **Update project**, **Leave project untouched; transfer session only** and **Cancel**. Everything after plan (preview, commit, progress, recovery) is unchanged.

## Config (`transfer.json`)

```json
{
  "enabled": true,
  "acceptIncoming": true,
  "allowedRoots": ["~"],
  "protectedPaths": ["~/.ssh", "~/.omp", "~/.config", "~/.local/state"],
  "timing": {}
}
```

- `enabled`: this host may send. `acceptIncoming`: this host may receive. Both default to false. A missing file means both are off.
- `allowedRoots`: roots (absolute or `~`-prefixed) under which this host accepts a destination project path; default `["~"]`; never empty; `/` is refused. Replaces per-destination roots.
- `protectedPaths`: always includes `~/.ssh`, `~/.omp`, `~/.config` and `~/.local/state`.
- `timing`: optional positive millisecond values by name.
- A `destinations` key is ignored with a warning (once per file and process). Any other unknown field or invalid value is an error and leaves the feature off.
- `enabled` is read on the source host and `acceptIncoming` on the destination host. A host that does both sets both.

## No omp fork

Supersedes the OMP runtime contract of `20261121_send_to_host_contracts.md` (the fork's `omp session pack|unpack|moved|reserve|release|reservation|locate|lease`, ownership reservations, the input fence and departure markers). The transfer works with stock OMP on both hosts and calls no `omp session` subcommand. The OMP binary is only asked for `--version`, and `ompc` starts the destination.

- **Files.** `extension/src/transfer/session-archive.ts` and `tar.ts` archive and place the files stock OMP keeps on disk: `<sessions root>/<encoded project dir>/<timestamp>_<id>.jsonl` (first line a title record, the session header among the first two lines), the artifacts directory of the same name without `.jsonl`, and image blobs `blobs/<sha256>` referenced as `blob:sha256:<hash>`. The sessions root follows `PI_CONFIG_DIR`, `OMP_PROFILE`/`PI_PROFILE`, `PI_CODING_AGENT_DIR` and `XDG_DATA_HOME` as OMP's `dirs.ts` does. The project directory name is `-<home-relative path>`, `-tmp-<relative path>` under the temp root, or `--<absolute path>--`, with `/`, `\` and `:` as `-`, computed from the canonical working directory. The rules come from OMP's `session-paths.ts`; unit tests pin examples.
- **Archive.** A tar with `manifest.json` `{ version: 1, id, cwd, omp }`, `session.jsonl`, `artifacts/<path>` and `blobs/<hash>`. Caps: 2 GiB and 100,000 members. Symlinks under the artifacts directory are skipped and reported in the plan.
- **Source.** The existing stop handshake ends the OMP process; the worker then waits for the pid to exit and reads the files. Nothing reserves, leases or fences the session, and the source files are never changed or marked. The plan always warns that the source copy stays resumable and diverges if resumed. Liveness is the session's pid.
- **Destination.** `import-session` computes the session directory for the destination working directory (which need not exist yet), rewrites the header `cwd`, and places the files without overwriting: the journal is hard-linked in last, an identical copy is reported as `identical`, any other copy of the UUID under the sessions root fails with `session-exists`. The archive is validated before anything is written: regular files only, no absolute, `..`, empty or backslash segments, no links or devices, blob hashes checked. The plan blocks when the destination already holds a copy of the UUID. The import runs before `publish-project` in every project mode.
- **Rollback** removes only the journal and artifacts directory the operation placed (recorded in `import.json`, and only directly inside the project's session directory). Blobs are content-addressed and stay for `omp gc`.
- **Removed.** State `source-departed` is now `published`. Recover action `rollback-source` is now `rollback`. Helper ops `reserve` and `release` are now `prepare` and `complete`. The `inspect` reply drops `session.reservation` and `session.replayable`; `status` drops `reservation`. The errors `source-release-pending`, `reservation-missing`, `destination-reserved` and `departure-unverified` no longer exist.

## Non-goals

Block-level rsync deltas; transfers when the destination host has no connected ompc session; per-user hub authorisation; resumable partial files (a failed file restarts at offset 0); symlinks and empty directories in a project.
