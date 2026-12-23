# JavaScript election scripts

These dependency-free administrator CLI examples require Node.js 22+ and running
mediator and guardian APIs from this repository. Use MongoDB storage: the default
local-storage backend does not support this lifecycle.

**Test/demo use only.** The encryption API receives plaintext votes on the
server. These scripts are not a voter-facing system, do not implement eligibility
controls, and do not make the API production-ready. Restrict guardian endpoints
and storage; use trusted URLs and TLS outside localhost. Never give voters admin
tokens. Guardian private records are never downloaded by these scripts.

## Prerequisites

Complete a key ceremony, register its guardians on the mediator, and publish its
joint key first. The scripts intentionally do not automate the incomplete backup
verification flow or bypass it. See the API `/docs` and the election-flow guide
proposed in PR #1 for ceremony steps and implementation limitations.

Obtain an admin bearer token using `POST /api/v1/auth/login` with form fields
`username` and `password`, then set it without saving credentials in the repository:

```bash
export MEDIATOR_URL=http://127.0.0.1:8000
read -rsp 'Admin access token: ' ELECTION_ACCESS_TOKEN; echo
export ELECTION_ACCESS_TOKEN
```

## 1. Create and open an election

Pass a new election ID, the existing ceremony's key name, and a manifest file:

```bash
node scripts/create-election.mjs demo-election ceremony-1 app/data/manifest.json
```

The script stores/validates the manifest, builds a context using the ceremony's
published key and parameters, submits the election, and opens it. An existing
election is rejected rather than reopened, because reopening resets inventory.

## 2. Add votes

Prepare a JSON encryption request containing `seed_hash` and a nonempty `ballots`
array. Each plaintext ballot needs a unique `object_id`, a matching `style_id`,
and manifest-compatible contests and selections. See
`tests/integration/data/ballot-plaintext-simple.json` for the request structure;
use its matching simple manifest, not an unrelated manifest. If the file contains
`election_id`, it must match the CLI argument.

```bash
node scripts/add-votes.mjs demo-election /private/path/votes.json
```

Use the ElectionGuard SDK/device to obtain a valid initial `seed_hash`; do not
invent encryption randomness. The API handles encryption randomness. The script
encrypts then casts the batch, checks inventory, and prints `cast_count` and
`next_seed_hash`. Preserve that hash as the next request's `seed_hash` when
continuing the same device chain. Plaintext selections are not printed.

Run scripts sequentially with no concurrent voting/administration. The duplicate
ID and state checks are client-side safeguards, not atomic server enforcement.
Keep plaintext input files outside the repository and protect/delete them
according to your test-data handling policy.

## 3. Close and read results

Create a guardian endpoint file outside the repository, using the IDs from the
ceremony. Multiple guardians may share one URL only if that test instance holds
all their records:

```json
[
  {"guardian_id": "guardian_1", "url": "http://127.0.0.1:8001"},
  {"guardian_id": "guardian_2", "url": "http://127.0.0.1:8001"},
  {"guardian_id": "guardian_3", "url": "http://127.0.0.1:8001"}
]
```

```bash
node scripts/close-election.mjs demo-election /private/path/guardians.json demo-election-final-1 > /private/path/results.json
```

This closes the election, creates a ciphertext tally, obtains and submits each
guardian's share, and prints the complete plaintext tally record as JSON.
Selection counts are inside `tally.contests[contest_id].selections[selection_id].tally`.
All guardians are required by the current API, even when quorum is lower.
The election stays `CLOSED`; this does not publish an election record.

Choose a tally name unique across **all elections** because the current server
looks up decryption shares by tally name. Do not reuse tally names on retries.
Guardian requests do not receive the mediator's bearer token.

## Errors and recovery

Failures go to stderr with a nonzero exit code; no requests are automatically
retried. HTTP errors report method, route and status, not response bodies that
could expose choices. Each request has a five-minute timeout. A failure can leave
partial server changes: inspect election state, inventory, tallies, and shares
before retrying. In particular, never blindly resubmit ballots after an ambiguous
cast response. A failed create that already stored the election must be recovered
through the API rather than rerunning create and resetting its inventory.

Run the mock-API lifecycle tests (no running Python services needed):

```bash
node --test scripts/tests/*.test.mjs
```
