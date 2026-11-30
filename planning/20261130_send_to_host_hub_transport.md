# Send to host: hub transport and hub-derived destinations

Supersedes the ssh/rsync transport and the configured `destinations` list in `20261120_send_to_host_design.md` and `20261121_send_to_host_contracts.md`, and (see "No omp fork" and "Session files only" below) the OMP runtime contract and the project copy parts of those documents. Everything else in them (state machine, journal, stop handshake, helper op semantics) is unchanged unless stated here; reservations, the input fence, departure markers, the `source-departed` state and all project copying no longer exist. This document describes the implementation.

## Why

Configured `transfer.json` destinations with ssh targets and allowed roots meant the dashboard had nothing to offer until each host was hand configured, and the ompc host id (`user@hostname`) is not the name in a user's ssh config. The hub already knows every host with a connected ompc session and already moves file bytes between the dashboard and a host over its per-host websocket. The transfer uses that channel, so no ssh, rsync, host names or keys are involved.

## Model

- **Destinations** are the hub's live hosts (a hostId with at least one connected agent), excluding the source host. The hub lists all of them. A host is available when one of its connected agents advertises `transfer.dest.v1` and answers `transfer.dest.info` with `hasHelper: true`. Any other host is listed with `available: false` and a reason (no connected session advertises the feature, no answer, helper not installed). The dashboard shows them in a dropdown and disables the unavailable ones.
- **Destination path** is the whole project path on the destination. It is pre-filled with the source project path with the source home replaced by the destination home (the destination home comes from the helper `hello`), or the same absolute path when the project is outside the source home. The plan result returns it as `destinationPath` with `destinationHome`. The user can edit it; editing re-plans 500 ms after the last keystroke. A custom path is absolute or `~/...`.
- **Control and data both go through the hub.** The source worker (detached process) talks only to the hub with its per-operation Bearer token. The hub relays to an agent connection on the destination host via `callOnHost`, so the destination needs at least one connected ompc session until its own session has launched. After the launch there is no further dependency.
- **No policy at the destination.** The destination path may be any absolute path; see "No config file, no limits". `destinations` and all ssh options are gone.
- **No ssh, no rsync.** The archive bytes move as raw chunks from the worker to the hub (`/worker/put` body) and as base64 from the hub to the destination extension (`transfer.put`), 256 KiB per chunk, the same limit as `files.write`. Block-level delta is out of scope.
- **No size cap.** Neither the hub nor the destination limits the total size or the number of files. The destination refuses a chunk that takes the bytes under the stage directory above the total declared by `stage-dir`, as an integrity check.
- **Session files only.** The upload carries one archive file, `archive/session.tar`, holding the session files. No project files are sent.
- **`ompc send-to-host` no longer transfers.** A command-line send has no hub credentials. The command prints that the transfer runs through the hub and points at Send to host in the dashboard, then exits 69. `ompc-send status` and `recover` still work.

## Extension destination service (`transfer.dest.v1`)

Code: `extension/src/transfer/dest-service.ts`. The extension on the destination host serves these methods on any live session of that host, registered next to `transfer.plan`/`transfer.commit`. They are host-level: the session's share level does not gate them. The feature is advertised at session start when `ompc-transfer-helper` exists. The host's fixed limits apply to every call.

| Method | Params | Result |
|---|---|---|
| `transfer.helper` | `{ request: <helper request object> }` | the helper reply object (exactly what `ompc-transfer-helper` prints). The extension runs the fixed helper executable with the JSON on stdin, one request per call, 10 minute timeout, stdout limit 4 MiB, request limit 1 MiB, argv fixed (no user values). The request is passed through unchanged. |
| `transfer.put` | `{ operationId, stagePath, offset, data(base64), final, sha256?, mode? }` | `{ ok: true, size }`, the bytes held for that part file (the whole file after `final`). |
| `transfer.dest.info` | `{}` | `{ home, hostId, hasHelper, reason? }` for the dropdown. |

`transfer.put` rules:

- `operationId` is a valid operation id. `stagePath` is relative, has plain segments (no `..`, `.`, empty segments or control characters), is at most 4096 characters, and names a file below `archive/`. It is relative to the operation's stage directory `<journalDir>/<operationId>/stage/` (created by helper `stage-dir`). Directories are created one level at a time with `lstat` checks; a symlink or file on the way is refused.
- `data` is base64 of at most 256 KiB. `mode` is an integer from 0 to 0o777, the source file's permission bits; on the final chunk the file gets `(mode & 0o777) | 0o600`, or `0o600` when `mode` is absent.
- The destination journal must hold the operation with role `destination` and state `prepared` or `staged`, else forbidden.
- In-flight data is written to `stage/.parts/<hash>.part` (opened with `O_NOFOLLOW`), outside `archive/`. A chunk at offset 0 starts the file over; a later offset must not be beyond what is written. The final chunk truncates to its end, checks `sha256` when given (a mismatch discards the part file and answers invalid), syncs, sets the mode and renames the part file onto the stage path. A repeated final chunk for a file already in place with the same size (and hash, when given) is answered without rewriting it.
- Declared total: `stage-dir` writes `{ totalBytes }` to `<journalDir>/<operationId>/stage.json`. `put` refuses a chunk that would take the bytes under the stage directory (finished files plus `.parts`) above that total, and fails with not-found when `stage.json` is missing. This is an integrity check, not a size limit. The ledger is kept in memory per operation and rebuilt from disk after a restart.
- Calls for one operation are serialised.

## Hub

- `POST /api/hosts/:host/sessions/:instance/transfer/destinations` (dashboard): the hub computes the list itself from the registry (it is not forwarded to the source extension): `[{ hostId, label, available, reason?, home? }]`, calling `transfer.dest.info` on each candidate host (10 s timeout, cached 30 s, failures included, a failure marks the host unavailable). The source host is excluded. The source session must be live and advertise `session.transfer.v1`.
- `plan` and `commit` request bodies: `destination` is a hostId; `destinationPath` is optional (absolute, or home-relative `~/...`). Both routes answer 400 when the destination is the source host and 503 `destination-offline` when no connected agent of the destination advertises `transfer.dest.v1`. The hub passes `destination` and `destinationPath` to the source extension unchanged. The `plan` result includes `destinationPath` (the default or the validated custom one) and `destinationHome`.
- **Plan credential.** `plan` issues a credential for the request and passes it to `transfer.plan` as `planCredential: { id, token, expiresAt, hubUrl }`. The id is `plan-<uuid>`, the token is a random secret held in hub memory as a SHA-256 verifier, and the credential lives 5 minutes (`TRANSFER_PLAN_TOKEN_TTL_MS`). It is bound to the source host, source instance and destination host. It is used in place of an operation id in the helper relay path, relays only `hello` and `inspect`, cannot renew, and cannot put (403 `plan-credential`). The extension writes it into the private plan request file for `ompc-send plan`.
- **Worker routes** (Bearer operation token, same renewal rules): `POST /api/transfers/:id/worker/helper` body `{ request, destination? }` -> `{ reply }`; `POST /api/transfers/:id/worker/put` raw body chunk with query `stagePath, offset, final, sha256?, mode?, destination?`. The operation must exist and be unfinished (409 `finished`). A `destination` in the request must equal the operation's bound destination (403 `destination-mismatch`). The hub picks the longest-connected live agent on that host that advertises `transfer.dest.v1` and forwards.
- **Relay op allowlist.** `request.op` must be one of `hello`, `inspect`, `prepare`, `stage-dir`, `stage-status`, `import-session`, `rollback`, `launch`, `cancel-launch`, `verify-arrival`, `status`, `complete`, `cleanup`, else 400. A plan credential relays only `hello` and `inspect`; another op answers 403 `op-not-allowed`. `rollback` is in the list so the `rollback` recovery action and automatic aborts can undo a destination record and imported session. A relayed request is limited to 4 MiB of JSON (413). Deadline for `helper` is 11 minutes.
- **Put limits.** `stagePath` is relative, at most 1024 characters, without `..`, empty segments, backslashes or control characters. `offset` is a non-negative integer, `final` is `0` or `1`, `sha256` is 64 hex characters, `mode` is an integer 0 to 511. The body is read under a 256 KiB limit (413 `chunk-too-large`). One put per operation may be in flight; another answers 429 `put-in-flight` with `Retry-After: 1`. The hub keeps no byte or file-count accounting. Deadline for `put` is 60 s.
- **Errors.** No live agent on the destination host that advertises `transfer.dest.v1`, or a disconnect during the call, answers 503 `destination-offline`. No reply in time answers 504 `destination-timeout`. An error from the destination extension keeps its mapped status with `code: "destination-error"`. Tokens are redacted from messages. Worker relay routes are not rate limited.
- `types.ts`: `SESSION_TRANSFER_FEATURE` unchanged (source side); `TRANSFER_DEST_FEATURE = "transfer.dest.v1"`; `TransferDestinationsResult` is `TransferDestination[]`; `TransferDestInfo`, `TransferHelperParams`, `TransferPutParams` and `TransferPlanParams` carry the shapes above.

## Worker (source)

- `ssh.ts` is replaced by `relay.ts`. `callHelper(request)` posts `{ request: { ...request, protocol: 2 } }` to `/worker/helper` and returns the helper's reply (an `ok: false` reply is returned, not thrown). `putFile({ file, stagePath, expectedSha256?, mode?, retries?, ... })` posts 256 KiB chunks to `/worker/put` with `stagePath`, `offset`, `final`, `mode` in the query, and sends the file's SHA-256 with the final chunk. The hash is computed while reading; if the plan recorded one and the result differs, or the file changes size while it is read, the upload fails as `changed`. The destination's reported size must equal the local size after `final`. Both use `hub-client.relay`, which renews the token on `token-expired` or `token-invalid` and does not retry; the relay decides what is retried.
- Retries: a retryable failure (503 offline, 504 timeout, network, 429 or 5xx) restarts the whole file at offset 0, `putRetries` extra times (default 3) with `putBackoffMs` (default 1 s) times the attempt number between them. Other 4xx answers are not retried. A partial file is never resumed; the helper's `stage-status` op exists but the worker does not call it.
- The plan uses the plan credential through a client that cannot renew (`planTarget`). `run` uses the operation token.
- `plan` blockers include: a destination without OMP or `ompc`, a destination helper protocol mismatch. rsync presence is not checked.
- The archive (the output of `packSession`) is sent with `putFile` after `stage-dir` (called at `source-stopped` with `totalBytes` = archive bytes) into `stage/archive/session.tar`. The rest of the protocol (helper `prepare`, `import-session`, `launch`, ...) follows the "No omp fork" and "Session files only" sections. The worker needs no direct network path to the destination, only to the hub (already required).

## Helper

- `stage-dir` gains optional `totalBytes`, written to `stage.json` and returned; a call without it keeps the recorded total. `stage-status` (read only) returns `{ files: [{ path, size }], totalBytes }` for the stage directory, skipping `.parts`, and fails with `too-many-files` above 100,000 files. `hello` no longer reports `rsync`.
- The helper request carries no policy. The helper stays executable by an operator as before and always avoids its own journal directory.

## Dashboard

- The dialog replaces the destination picker with a dropdown of hub hosts (unavailable ones disabled with the reason) and a destination path input. Choosing a host plans with the default path; the input is then pre-filled from the plan result and shows the destination home as a hint. Changing either re-plans (debounced). With no available host the dialog says that no other host with a connected ompc session is available and that a destination needs the updated omp-connected extension and a restarted ompc session. After plan the dialog lists the session files, where they go and which paths already exist; commit, progress and recovery follow.

## No config file, no limits

`transfer.json` is removed: every host can send and receive, and nothing reads a config file (a leftover file is ignored without a warning). There is no allowed-root, protected-path or size policy.

- The destination path may be any absolute path (or `~/...`, expanded against the destination home). The helper refuses only relative paths, `..` segments and paths on, inside or above its own operation journal directory.
- No maximum transfer size and no staged-file-count cap at the hub or the extension. The declared `stage-dir` total remains as an integrity check and drives the free-disk-space check.
- Transport sanity limits stay: 256 KiB chunks, request and reply size limits, one put in flight per operation, helper call concurrency.
- Worker timing and retry values are the worker's own defaults.
- `session.transfer.v1` is advertised when `bin/ompc-send` exists and `transfer.dest.v1` when `bin/ompc-transfer-helper` exists, both decided at session start.

## No omp fork

Supersedes the OMP runtime contract of `20261121_send_to_host_contracts.md` (the fork's `omp session pack|unpack|moved|reserve|release|reservation|locate|lease`, ownership reservations, the input fence and departure markers). The transfer works with stock OMP on both hosts and calls no `omp session` subcommand. The OMP binary is only asked for `--version`, and `ompc` starts the destination.

- **Files.** `extension/src/transfer/session-archive.ts` and `tar.ts` archive and place the files stock OMP keeps on disk: `<sessions root>/<encoded project dir>/<timestamp>_<id>.jsonl` (first line a title record, the session header among the first two lines), the artifacts directory of the same name without `.jsonl`, and image blobs `blobs/<sha256>` referenced as `blob:sha256:<hash>`. The sessions root follows `PI_CONFIG_DIR`, `OMP_PROFILE`/`PI_PROFILE`, `PI_CODING_AGENT_DIR` and `XDG_DATA_HOME` as OMP's `dirs.ts` does. The project directory name is `-<home-relative path>`, `-tmp-<relative path>` under the temp root, or `--<absolute path>--`, with `/`, `\` and `:` as `-`, computed from the canonical working directory. The rules come from OMP's `session-paths.ts`; unit tests pin examples.
- **Archive.** A tar with `manifest.json` `{ version: 1, id, cwd, omp }`, `session.jsonl`, `artifacts/<path>` and `blobs/<hash>`. No size limit; unpacking refuses more than 1,000,000 entries to bound memory. Symlinks under the artifacts directory are skipped and reported in the plan.
- **Source.** The existing stop handshake ends the OMP process; the worker then waits for the pid to exit and reads the files. Nothing reserves, leases or fences the session, and the source files are never changed or marked. The plan always warns that the source copy stays resumable and diverges if resumed. Liveness is the session's pid.
- **Destination.** `import-session` computes the session directory for the destination working directory (which need not exist yet), rewrites the header `cwd`, and places the files without overwriting: the journal is hard-linked in last, an identical copy is reported as `identical`, any other copy of the UUID under the sessions root fails with `session-exists`. The archive is validated before anything is written: regular files only, no absolute, `..`, empty or backslash segments, no links or devices, blob hashes checked. The plan blocks when the destination already holds a copy of the UUID.
- **Rollback** removes only the journal and artifacts directory the operation placed (recorded in `import.json`, and only directly inside the project's session directory). Blobs are content-addressed and stay for `omp gc`.
- **Removed.** State `source-departed` is now `published`. Recover action `rollback-source` is now `rollback`. Helper ops `reserve` and `release` are now `prepare` and `complete`. The `inspect` reply drops `session.reservation` and `session.replayable`; `status` drops `reservation`. The errors `source-release-pending`, `reservation-missing`, `destination-reserved` and `departure-unverified` no longer exist.

## Session files only

Supersedes the project plan, apply and undo parts of `20261121_send_to_host_contracts.md`. The transfer moves the session files and nothing else; the project directory is never read, copied, compared or created.

- **Removed.** `project-sync.ts` (manifests, diff, apply, undo), project modes (`create`, `update`, `session-only`), the conflict box, symlink and empty-directory blockers, the helper ops `publish-project` and `restore-project`, the `project/` stage root, the project staging and undo directories, the recover action `restore-project`, `rsync` in the helper `hello` reply, and Git, known-user and filesystem checks in `inspect`.
- **Plan.** `transfer.plan` returns `{ planId, digest, destinationPath, destinationHome, preflight }`. The preflight lists the session files (`files`: journal, artifacts directory, images, each with name, bytes and count), where they land (`landing`: journal, artifacts, blobs), `existing` (destination paths that are already there, including another copy of the session UUID), `projectExists`, `archiveBytes` and `freeBytes`. The destination `inspect` takes `{ sessionId, projectPath, fileName }` and returns the resolved project, whether it exists, the session directory, `landing`, `existing` and the free space where the files go.
- **Blockers and warnings.** An `existing` path blocks the transfer; nothing is overwritten. Too little free space blocks it. A missing project folder is a warning; `launch` then fails with `cwd-missing` ("The project folder does not exist.") and the operation stays `published` until the folder exists and `retry-launch` runs. The plan always warns that the original stays where it is.
- **Helper ops.** `hello`, `inspect`, `prepare`, `stage-dir`, `stage-status`, `import-session`, `rollback`, `launch`, `cancel-launch`, `verify-arrival`, `status`, `complete`, `cleanup`. `stage-dir` returns `{ stagingRoot, archivePath, totalBytes }`. The helper and relay protocol number is 2, so a mismatched pair reports that the destination needs a newer omp-connected.
- **Recover actions.** `resume`, `retry-launch`, `rollback`, `cleanup`. `rollback` removes only the imported session files.
- **Destination path.** `destination-path.ts` holds `resolveDestinationProject` and `validateDestinationPath`; the worker and the helper both use them.

## Non-goals

Block-level rsync deltas; transfers when the destination host has no connected ompc session; per-user hub authorisation; resumable partial files (a failed file restarts at offset 0); copying, comparing or creating the project directory.
