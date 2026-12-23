# Election setup, voting, and tally guide

This guide describes the routes in this repository and the data passed between
them. It uses three guardians and an election with up to 6,000 eligible voters
as an example. The key ceremony is performed once per election, not once per
voter.

> **Important:** This repository is not a complete, production-ready online
> voting system. In particular, its encryption endpoint runs on the server and
> is described as test-oriented; casting requires an admin token; and the full
> ceremony has implementation gaps described below. Do not use this guide as
> evidence that an election is secure, private, or ready to deploy.

## Concepts

| Term | Meaning |
| --- | --- |
| Mediator | The API mode that manages election metadata, ceremony records, ballots, and tallies. |
| Guardian | A participant whose keys are used in the key ceremony and to compute decryption shares. Guardian mode manages guardian operations. |
| Manifest | Election description: contests, selections, ballot styles, and other metadata. |
| `key_name` | Identifier for the key ceremony, such as `key_ceremony_1`. |
| `election_id` | Identifier of an election, such as `election_1`. |
| `guardian_id` | Identifier of one guardian, such as `guardian_1`. |
| Joint public key | Public election key combined from the guardians' public keys. It is not a private key. |
| Election context | Cryptographic election metadata, including the joint key, manifest hash, commitment hash, guardian count, and quorum. |
| Cast ballot | An encrypted ballot recorded as a vote. |
| Spoiled ballot | A ballot set aside for checking rather than counting as a cast vote. |
| Tally | A named snapshot of submitted ballots; guardian shares are needed to decrypt its results. |

Quorum is a ceremony parameter; **this implementation of tally decryption
requires shares from all guardians**, even if quorum is lower.

## Instances and authentication

The same code runs in either `API_MODE=mediator` or `API_MODE=guardian`. The
README documents `make docker-dev` and `make docker-run`. The example local
addresses are:

| Instance | Example base URL | Interactive documentation |
| --- | --- | --- |
| Mediator | `http://127.0.0.1:8000` | `http://127.0.0.1:8000/docs` |
| Guardian | `http://127.0.0.1:8001` | `http://127.0.0.1:8001/docs` |

All route paths in this guide start with `/api/v1` unless a different version
is shown. The URLs above are local examples, not secure public endpoints.

For admin-protected routes, send `Authorization: Bearer <access_token>`. Obtain
a token from `POST /api/v1/auth/login` with form fields `username` and
`password`; this is form data, not a JSON body. `/api/v1/user/me` reports the
authenticated user. The user scopes in the code are `admin`, `auditor`,
`guardian`, and `voter`.

**Do not assume every endpoint is protected by a role:** only some routes
declare scope checks. In particular, guardian records include private key
material. Restrict access to guardian APIs and storage. The default credentials
and signing secret in the settings are placeholders, not production
configuration; review authentication configuration and deployment before use.

### Storage warning

The default `local_storage` repository is for testing: its `find` and `update`
methods are not implemented and it cannot store lists. Therefore many
operations in the flow, including state updates and ballot submission, will not
work correctly with it. The development compose file configures MongoDB instead;
its example database credentials are not production credentials.

The mediator needs access to its ceremony, election, ballot, and tally data
across requests. Each guardian needs access to its own persistent guardian
record. Do not assume that putting guardian private keys and mediator data in
one shared database provides guardian separation or security; design and review
access control, storage, backups, and key custody explicitly.

## Overall flow

```text
Administrator / mediator                     Guardian(s)
------------------------                     -----------
Validate and store manifest
Create ceremony; register guardians
                                             Create each guardian's keys
Open ceremony
Announce public keys <---------------------- Share each guardian's public keys
Share backups / submit verifications <------ Generate and verify backups
Publish joint public key
Build context; submit and open election

Voter / ballot client                        Mediator
---------------------                        --------
Prepare choices
Encrypt ballot* ---------------------------> Validate and record as cast

Administrator / mediator                     Guardian(s)
------------------------                     -----------
Close election; create ciphertext tally ---> Compute tally shares
Submit shares <----------------------------- Return each share
Decrypt tally; publish election
```

`*` In the current API, `/ballot/encrypt` encrypts **on the server**, not on
the voter device. Client-side encryption is a proposed integration, not an
existing feature in this repository. See [Voting and encryption](#voting-and-encryption).

## 1. Prepare the manifest

The manifest defines what voters can vote on. An example file is
[`app/data/manifest.json`](https://github.com/joaojardimacin/electionguard-api-python/blob/main/app/data/manifest.json).
Ensure your ballot
style, contest IDs, selection IDs, and voting rules match your election.

1. `POST /api/v1/manifest/validate` with `{"manifest": <manifest object>}`.
   The response has `status`, validation details on failure, and a
   `manifest_hash` on success. A validation failure can be reported in the
   response body; check `status`, not only the HTTP status.
2. `PUT /api/v1/manifest` with the same body to validate and store it. Save
   the returned `manifest_hash`.
3. Optionally retrieve it with
   `GET /api/v1/manifest?manifest_hash=<manifest_hash>`.

The `<...>` values in this guide represent actual JSON objects or values
returned by the API; do not send the placeholder text literally. Large
ElectionGuard cryptographic objects must be copied intact.

### Editing an election

There is no dedicated election-edit route. Editing manifest content changes
its hash: validate/store the new manifest and build a context that matches it.
`PUT /api/v1/election` submits a record; it is not a documented safe edit
workflow, and the storage layer inserts rather than updating an existing
record. Do not replace election data after voting begins. There is also no
ballot-edit route.

## 2. Create and open a key ceremony

On the **mediator**, create a ceremony:

```http
PUT /api/v1/key/ceremony
Content-Type: application/json

{
  "key_name": "key_ceremony_1",
  "number_of_guardians": 3,
  "quorum": 2,
  "guardian_ids": ["guardian_1", "guardian_2", "guardian_3"]
}
```

Register each guardian on the **mediator** with `PUT /api/v1/guardian`. For
example:

```json
{
  "key_name": "key_ceremony_1",
  "guardian_id": "guardian_1",
  "name": "Guardian One",
  "sequence_order": 1,
  "number_of_guardians": 3,
  "quorum": 2
}
```

Repeat with the other IDs, names, and distinct sequence orders. These mediator
records are separate from the guardian's own key records.

Open the ceremony on the mediator with
`POST /api/v1/key/ceremony/open?key_name=key_ceremony_1`. Announcements and
the other participation routes require the ceremony to be `OPEN`.

## 3. Create and announce guardian public keys

For each participant, create a guardian on the appropriate **guardian-mode
instance**:

```http
POST /api/v1/guardian
Content-Type: application/json

{
  "guardian_id": "guardian_1",
  "name": "Guardian One",
  "sequence_order": 1,
  "number_of_guardians": 3,
  "quorum": 2
}
```

The response contains `public_keys`, consisting of an `election` object and
an `auxiliary` object. The election object includes `owner_id`,
`sequence_order`, `key`, `coefficient_commitments`, and
`coefficient_proofs`; the auxiliary object includes `owner_id`,
`sequence_order`, and `key`. Copy the **whole actual `public_keys` object**
without editing it. Alternatively, retrieve it from the guardian instance:

```http
GET /api/v1/guardian/public-keys?guardian_id=guardian_1
```

Announce that object on the **mediator**:

```text
POST /api/v1/key/guardian/announce

{
  "key_name": "key_ceremony_1",
  "public_keys": <the complete public_keys object from guardian_1's response>
}
```

The mediator reads the guardian ID from `public_keys.election.owner_id`; it
must match a guardian registered for this ceremony. Repeat for each guardian.
Never put private keys in the announcement. `GET /api/v1/guardian` in
guardian mode returns a full guardian record including private keys: it is
not the public-key endpoint.

## 4. Exchange backups and verify

For each guardian, supply the other guardians' complete public key sets to the
**guardian** `POST /api/v1/guardian/backup`:

```text
{
  "guardian_id": "guardian_1",
  "quorum": 2,
  "public_keys": [<guardian_2 public_keys>, <guardian_3 public_keys>]
}
```

The returned `backups` are intended for the other guardians. Submit the
generated backups for each guardian to the **mediator** using
`POST /api/v1/key/guardian/backup`:

```text
{
  "key_name": "key_ceremony_1",
  "guardian_id": "guardian_1",
  "backups": <guardian_1's complete backups array>
}
```

Each recipient then verifies each backup addressed to it through its
**guardian** instance:

```text
POST /api/v1/guardian/backup/verify

{
  "guardian_id": "guardian_2",
  "backup": <guardian_1's backup designated for guardian_2>
}
```

The verifier must already have the sender's public key in its stored cohort
keys, established when that verifier generated its own backups. The default
`override_rsa` is `false`; setting it to `true` replaces backup encryption
with an identity function and is not appropriate for real secret material.

The mediator expects each guardian's verification objects through
`POST /api/v1/key/guardian/verify`:

```text
{
  "key_name": "key_ceremony_1",
  "guardian_id": "guardian_2",
  "verifications": [<guardian_2's verification objects>]
}
```

**Current gap:** guardian `/guardian/backup/verify` stores the verification in
the guardian record but returns only a basic success response, not the
verification object required by the mediator. Similarly, the guardian
`/guardian/challenge` route declares a basic response model, so its
challenge is not exposed as a normal response field. The full ceremony is not
demonstrated by the active end-to-end integration test. Address and test these
API gaps before relying on an automated ceremony; do not expose or transfer a
full private guardian record as a shortcut.

The optional challenge routes are `POST /api/v1/guardian/challenge`,
`POST /api/v1/guardian/challenge/verify`,
`POST /api/v1/key/guardian/challenge`,
`POST /api/v1/key/ceremony/challenge`, and
`GET /api/v1/key/ceremony/challenge/verify`. Examine the corresponding request
schemas in each instance's `/docs`.

## 5. Publish the joint key and create the election

Once every guardian's announcement, backup, and verification statuses are
complete, use:

```http
GET /api/v1/key/ceremony/state?key_name=key_ceremony_1
POST /api/v1/key/ceremony/publish?key_name=key_ceremony_1
```

The publish response provides `elgamal_public_key` and `commitment_hash`.
`POST /api/v1/key/ceremony/close?key_name=key_ceremony_1` changes ceremony
state; complete all participation first. The code checks guardian statuses
before publishing, but does not itself enforce a complete ceremony state
machine.

Build the election context on the mediator:

```text
POST /api/v1/election/context

{
  "elgamal_public_key": <published elgamal_public_key>,
  "commitment_hash": <published commitment_hash>,
  "number_of_guardians": 3,
  "quorum": 2,
  "manifest_hash": <stored manifest_hash>
}
```

Alternatively, send the complete `manifest` instead of `manifest_hash`. Save
the returned `context` object. Submit the election with an admin bearer token:

```text
PUT /api/v1/election

{
  "election_id": "election_1",
  "key_name": "key_ceremony_1",
  "context": <complete context from the previous response>,
  "manifest": <complete manifest object>
}
```

The manifest can be omitted if it has already been stored. The context's
manifest hash must match the manifest, and its public key must match the
ceremony. Choose and retain an `election_id`: the request model requires it
and the response is a basic success message.

Finally, `POST /api/v1/election/open?election_id=election_1` with an admin
token creates the ballot inventory and sets the state to `OPEN`. Do not
reopen casually: this route creates a new inventory and state transitions
are not enforced as a complete election lifecycle.

## 6. Voting and encryption

### What the current encryption endpoint does

`POST /api/v1/ballot/encrypt` is described in the code as primarily for
testing. It accepts a plaintext ballot on the **mediator server**, looks up the
election and context, calls ElectionGuard's encryption function, and returns
the resulting encrypted ballot. It **does not save or cast it**. Sending the
request means the server handling it receives the plaintext selections.

```text
{
  "election_id": "election_1",
  "seed_hash": <valid ElectionGuard seed hash>,
  "ballots": [<valid ElectionGuard plaintext ballot object>]
}
```

The response contains `encrypted_ballots` and `next_seed_hash`. The seed hash
is a code-chaining input; it is not a substitute for secure ballot-encryption
randomness. Use the SDK's supported device/seed handling rather than inventing
values. Within a batch this endpoint uses each encrypted ballot's hash as the
next seed; the returned `next_seed_hash` can be used for the next call.

See
[`tests/integration/data/ballot-plaintext-simple.json`](https://github.com/joaojardimacin/electionguard-api-python/blob/main/tests/integration/data/ballot-plaintext-simple.json)
for an example encryption request containing a plaintext ballot. Its IDs and style must match the selected
manifest. Do not use real voter choices in test requests or logs.

### Casting or spoiling

Encryption is separate from storage. With an **admin token**, send the
returned ciphertext ballot to one of these mediator routes:

```text
POST /api/v1/ballot/cast
{
  "election_id": "election_1",
  "ballots": [<encrypted ballot>]
}
```

`POST /api/v1/ballot/spoil` accepts the same basic structure and records the
ballot as spoiled instead. These endpoints validate ballots before storing
them. They return a basic response, not a full voter-facing receipt.
`PUT /api/v1/ballot/submit?election_id=election_1` is an alternative for
already-submitted ballots with an explicit cast or spoiled state and a
different DTO shape. It also requires admin scope. Check its schema in
`/docs`.

For checks, use `GET /api/v1/ballot/inventory?election_id=election_1`, or
`GET /api/v1/ballot?election_id=election_1&ballot_id=<id>`. A spoiled ballot
is for checking and should not be counted as a cast vote; do not assume that
spoiling can safely undo a previously cast ballot in this implementation.

### What a voter-facing client would need

The desired architecture is: a client obtains the trusted election manifest
and context, the voter makes selections, a compatible vetted ElectionGuard
client encrypts locally with fresh secure randomness, and the client sends
only ciphertext over TLS to a casting service. That service must validate
eligibility, prevent duplicate voting and replays, enforce election state,
validate ballots, store accepted ballots durably, and return a suitable
confirmation without exposing how anyone voted.

**This is a proposed design, not an implemented end-to-end workflow here.**
The repository does not provide voter-authorized casting, complete eligibility
controls, or a client-side encrypting application. Client-side encryption
alone does not protect against a compromised device or client application.
Do not grant all voters an admin token as a workaround.

For 6,000 eligible voters, the setup occurs once and the voter flow repeats
per participating voter. No capacity guarantee follows from that number:
load-test realistic ballots, concurrent traffic, storage, recovery, and
operations before making any scale claim.

## 7. Close, tally, and decrypt

1. With an admin token, close the election:
   `POST /api/v1/election/close?election_id=election_1`.
2. On the mediator, create a named ciphertext tally:
   `POST /api/v1/tally?election_id=election_1&tally_name=tally_1`.
   Save the entire returned tally object and the election context. The tally
   reflects a snapshot of stored ballots; confirm inventory counts separately.
3. On each guardian instance, calculate a share:

   ```text
   POST /api/v1/tally/decrypt-share
   {
     "guardian_id": "guardian_1",
     "encrypted_tally": <complete ciphertext tally object>,
     "context": <complete election context>
   }
   ```

4. On the mediator, submit each returned share:

   ```text
   POST /api/v1/tally/decrypt/submit-share
   {
     "share": <one complete share from the guardian response's shares array>
   }
   ```

5. After **all** guardians' shares are submitted, call the mediator:

   ```json
   {
     "election_id": "election_1",
     "tally_name": "tally_1"
   }
   ```

   Send this body to `POST /api/v1/tally/decrypt`. The route can return a
   cached result on a subsequent request; `restart=true` requests a new
   computation. Although its docstring describes background processing, the
   current code awaits the decryption before returning.
6. Publish the election state using an admin token:
   `POST /api/v1/election/publish?election_id=election_1`. This route changes
   state; it is not an implemented public election-record publishing system.

The guardian `GET /api/v1/tally/decrypt-share` currently passes settings as the
guardian ID to its storage helper; do not depend on it to retrieve a share. Preserve
the `POST` response and submit its share. Also use unique tally names across
elections: share storage and filtering are organized by tally name, and the
decryption code does not filter retrieved shares by election ID.

For a spoiled ballot, guardian `POST /api/v1/ballot/decrypt-shares` calculates
shares and mediator `POST /api/v1/ballot/decrypt` combines supplied shares.
The latter rejects ballots not marked spoiled. The guardian ballot-share
request takes a full guardian object containing private key material, so
handle that interface as highly sensitive. Tally-share submission has a TODO
for spoiled-ballot share validation.

## Route reference

Paths below include the version prefix. Use the **appropriate mode**: the same
path can have a different meaning in mediator and guardian mode. Query
parameters are listed where central to the route; `/docs` shows complete
request and response schemas.

### Both modes

| Method and path | Purpose |
| --- | --- |
| `POST /api/v1/auth/login` | Log in with form-encoded credentials. |
| `GET /api/v1/user/me` | Current authenticated user. |
| `PUT /api/v1/user` | Admin creates a user and receives a generated password. |
| `POST /api/v1/user/find` | Admin searches users. |
| `POST /api/v1/user/reset_password?username=...` | Admin resets a password. |
| `GET /api/v1/ping` | Health check. |
| `GET /api/v1_1/ping` | Version 1.1 health check. Guardian mode registers two handlers for the same path. |

### Mediator mode

| Method and path | Purpose |
| --- | --- |
| `GET /api/v1/election/constants` | ElectionGuard constants; admin scope. |
| `GET /api/v1/election?election_id=...` | Fetch an election; admin scope. |
| `PUT /api/v1/election` | Submit an election; admin scope. |
| `POST /api/v1/election/list` | List election summaries; admin scope. |
| `POST /api/v1/election/find` | Search elections; admin scope. |
| `POST /api/v1/election/open?election_id=...` | Create inventory and mark open; admin scope. |
| `POST /api/v1/election/close?election_id=...` | Mark closed; admin scope. |
| `POST /api/v1/election/publish?election_id=...` | Mark published; admin scope. |
| `POST /api/v1/election/context` | Build an election context. |
| `PUT /api/v1_1/election` | Placeholder only; does not create an election. |
| `GET /api/v1/manifest?manifest_hash=...` | Fetch a stored manifest. |
| `PUT /api/v1/manifest` | Validate and store a manifest. |
| `POST /api/v1/manifest/find` | Search manifests. |
| `POST /api/v1/manifest/validate` | Validate a manifest without storing it. |
| `GET /api/v1/key/ceremony?key_name=...` | Fetch a ceremony. |
| `PUT /api/v1/key/ceremony` | Create a ceremony. |
| `GET /api/v1/key/ceremony/state?key_name=...` | Fetch ceremony and guardian statuses. |
| `POST /api/v1/key/ceremony/find` | Search ceremonies. |
| `POST /api/v1/key/ceremony/open?key_name=...` | Mark the ceremony open. |
| `POST /api/v1/key/ceremony/close?key_name=...` | Mark it closed. |
| `POST /api/v1/key/ceremony/challenge?key_name=...` | Mark it challenged. |
| `GET /api/v1/key/ceremony/challenge/verify?key_name=...` | Verify stored challenges. |
| `POST /api/v1/key/ceremony/cancel?key_name=...` | Mark it cancelled. |
| `GET /api/v1/key/ceremony/joint_key?key_name=...` | Fetch a published key and commitment hash. |
| `POST /api/v1/key/ceremony/combine` | Combine supplied election public keys without updating the ceremony. |
| `POST /api/v1/key/ceremony/publish?key_name=...` | Publish the joint key for a completed ceremony. |
| `GET /api/v1/guardian?key_name=...&guardian_id=...` | Fetch a mediator ceremony-guardian record. |
| `PUT /api/v1/guardian` | Register a guardian with a ceremony. |
| `POST /api/v1/guardian` | Administratively update a ceremony-guardian record. |
| `POST /api/v1/guardian/find` | Search ceremony guardians. |
| `POST /api/v1/key/guardian/announce` | Submit a guardian's complete public key set. |
| `POST /api/v1/key/guardian/backup` | Submit that guardian's backups. |
| `POST /api/v1/key/guardian/verify` | Submit its verification objects. |
| `POST /api/v1/key/guardian/challenge` | Submit its challenges. |
| `POST /api/v1/ballot/encrypt` | Test-oriented server-side encryption; does not store ballots. |
| `POST /api/v1/ballot/validate` | Validate a ciphertext ballot using supplied manifest and context. |
| `POST /api/v1/ballot/cast` | Validate and store cast ballots; admin scope. |
| `POST /api/v1/ballot/spoil` | Validate and store spoiled ballots; admin scope. |
| `PUT /api/v1/ballot/submit?election_id=...` | Submit ballots with a cast/spoiled state; admin scope. |
| `GET /api/v1/ballot?election_id=...&ballot_id=...` | Fetch a ballot. |
| `GET /api/v1/ballot/inventory?election_id=...` | Fetch ballot counts and tracking-code mappings. |
| `POST /api/v1/ballot/find?election_id=...` | Search ballots. |
| `POST /api/v1/ballot/decrypt` | Decrypt supplied spoiled ballots with shares. |
| `PUT /api/v1/ballot/test/submit_queue` | Incomplete, test-only queue submission. |
| `GET /api/v1/tally?election_id=...&tally_name=...` | Fetch a ciphertext tally. |
| `POST /api/v1/tally?election_id=...&tally_name=...` | Create a ciphertext tally snapshot. |
| `POST /api/v1/tally/find?election_id=...` | Search ciphertext tallies. |
| `POST /api/v1/tally/decrypt` | Decrypt a named tally from stored guardian shares. |
| `GET /api/v1/tally/decrypt?election_id=...&tally_name=...&guardian_id=...` | Fetch a submitted decryption share. |
| `POST /api/v1/tally/decrypt/submit-share` | Validate and store a tally share. |
| `POST /api/v1/tally/decrypt/find?tally_name=...` | Search decryption shares. |

### Guardian mode

| Method and path | Purpose |
| --- | --- |
| `POST /api/v1/guardian` | Create a guardian and return its public key set. |
| `GET /api/v1/guardian/public-keys?guardian_id=...` | Retrieve its public key set. |
| `GET /api/v1/guardian?guardian_id=...` | Retrieve a full guardian record **including private keys**. |
| `POST /api/v1/guardian/find` | Search full guardian records; treat results as sensitive. |
| `POST /api/v1/guardian/backup` | Generate backups for supplied public key sets. |
| `POST /api/v1/guardian/backup/verify` | Verify and store a backup verification; does not return the verification object. |
| `POST /api/v1/guardian/challenge` | Generate and store a challenge; response model omits the challenge. |
| `POST /api/v1/guardian/challenge/verify` | Verify a supplied challenge. |
| `POST /api/v1/ballot/decrypt-shares` | Compute shares for supplied ballots using the supplied guardian record. |
| `POST /api/v1/tally/decrypt-share` | Compute and store a guardian tally share. |
| `GET /api/v1/tally/decrypt-share?election_id=...&tally_name=...` | Intended to fetch a tally share; current helper call is broken. |

Most `/find` routes accept a JSON body such as `{"filter": {}}` and often
support `skip` and `limit` query parameters. Check `/docs` for the specific
schema and mode.

## Source references

- [Guardian route implementation](https://github.com/joaojardimacin/electionguard-api-python/blob/main/app/api/v1/guardian/guardian.py) and
  [guardian request models](https://github.com/joaojardimacin/electionguard-api-python/blob/main/app/api/v1/models/guardian.py).
- [Mediator ceremony routes](https://github.com/joaojardimacin/electionguard-api-python/blob/main/app/api/v1/mediator/key_ceremony.py),
  [ceremony administration](https://github.com/joaojardimacin/electionguard-api-python/blob/main/app/api/v1/mediator/key_admin.py), and
  [ceremony request models](https://github.com/joaojardimacin/electionguard-api-python/blob/main/app/api/v1/models/key_guardian.py).
- [Election](https://github.com/joaojardimacin/electionguard-api-python/blob/main/app/api/v1/mediator/election.py),
  [encryption](https://github.com/joaojardimacin/electionguard-api-python/blob/main/app/api/v1/mediator/encrypt.py),
  [ballot handling](https://github.com/joaojardimacin/electionguard-api-python/blob/main/app/api/v1/mediator/ballot.py), and
  [tally decryption](https://github.com/joaojardimacin/electionguard-api-python/blob/main/app/api/v1/mediator/tally.py).
- [Repository storage implementations](https://github.com/joaojardimacin/electionguard-api-python/blob/main/app/core/repository.py) and
  [integration test](https://github.com/joaojardimacin/electionguard-api-python/blob/main/tests/integration/test_end_to_end_election.py).
