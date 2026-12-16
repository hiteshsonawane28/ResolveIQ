# Synthetic continuity protocol - Milestone 3

This folder contains offline protocol contracts and in-memory protocol simulation for the ResolveIQ synthetic continuity prototype. It uses no packages beyond Node.js built-ins.

- `protocol.mjs` implements closed request schemas, canonical UTF-8 encoding and parsing, SHA-256, and Ed25519 signature checks.
- `fixtures.mjs` derives disposable, public test fixture key material.
- `test-protocol.mjs` checks the contracts using `node:test` and strict assertions.
- `state.mjs` implements the four roles and one independent in-memory store per role.
- `test-state.mjs` checks normal transitions and rejection paths.
- This README records the supported boundary and test command.

## Requests and canonical bytes

The envelope has four required fields, `protocol`, `version`, `type`, and `body`. The protocol is `resolveiq.synthetic.continuity` and the version is the JSON integer `1`. For history-changing requests, the exact schemas in `protocol.mjs` require enrollment ID, epoch, transaction ID and predecessor on all five requests. Each type adds the following fields.

| Type | Required fields beyond the common transaction fields | Approved signer |
| --- | --- | --- |
| Enrollment | Initial policy digest, approved source/package bindings and purpose key IDs | Policy approver enrollment key |
| Activation | Next generation, policy digest and source/package bindings | Policy approver activation key |
| Nonce issuance | Nonce, generation, policy digest and source/package bindings | Authority issuance key |
| Report submission | Nonce, generation, policy digest, source/package bindings, producer key ID and report digest | Producer report key |
| Revocation | Producer or nonce target and a synthetic reason enum | Policy approver revocation key |

No fields are optional. Field names are ASCII by schema. Canonical bytes use sorted keys at each nesting level, standard JSON string escaping, and no insignificant whitespace. Identifiers have 1-48 lowercase ASCII characters, start with a letter, and may contain digits and hyphens. Digests are 64 lowercase hex characters; nonces are 32. Counters are unsigned 64-bit decimal strings with no leading zeroes. Epochs and generations are positive. A zero predecessor sequence is representable in the wire schema. The state machine checks the genesis predecessor.

The strict parser accepts UTF-8 bytes up to 4,096 bytes and at most six nested objects, including the root. It rejects BOMs, invalid UTF-8, unsupported JSON values, and duplicate decoded keys in every object, including escaped aliases. It uses ordinary JSON decoding only for lexed, isolated string tokens. It validates the parsed request against a closed schema and compares the re-encoded bytes with the original input. `sha256` accepts bytes and returns lowercase hex.

## Test-only signatures

Fixture seeds are reproducible SHA-256 outputs of a published test label plus a unique purpose label. Each 32-byte seed is encoded as an Ed25519 PKCS#8 private key using Node's built-in crypto. The Milestone 1 fixtures are unchanged. The transition fixture factory adds six separate keys, one for each new purpose. The witness and registrar key IDs in a Milestone 2 enrollment identify the active attestation and certification keys. The old reserved fixture keys are unused by the state simulation.

The signature input binds protocol, version, expected request purpose, approved key ID, and the exact canonical bytes. Verification requires the caller's expected purpose and the matching role and key ID from the provided trust map. Report submissions also bind the producer key ID in the body. The trust map is supplied independently of the message. The fixture seeds, identities, and private keys are public, synthetic, and disposable. Never enroll or deploy them.

## Simulated transitions

Each role owns a separate in-memory store. A store installs a complete copied, frozen record in one synchronous operation. Snapshot copies are detached. Restore recreates independent stores in the same process and also requires a separately retained Consumer recovery point.

1. Authority verifies the signed request and installs a pending successor without advancing its public head or releasing its nonce.
2. Witness independently verifies the authority-signed proposal and the original request, recomputes the transition against its own state, and stores the signed attestation.
3. Registrar independently verifies the request, proposal, and attestation, derives the successor against its own head, and atomically installs its new head and certificate. Witness reconciles against that certificate before it will attest another successor.
4. Authority checks the certificate chain against its pending proposal. It installs the finalized state and signed publication together. A report publication consumes the previously issued nonce.
5. Consumer pins a supplied genesis checkpoint. It verifies each complete publication chain before advancing. To claim current synthetic status for a report, it issues a new deterministic challenge and verifies the role evidence and response. After any injected peer callbacks, it reads the certified head and exact retained answer from one authoritative Registrar store record, then checks the report's generation, policy, and producer revocation status. An earlier valid report remains historical. Challenge counters are process-local. Use distinct consumer IDs in a simulation. Neither the challenge nor the role references establish independent production freshness.

The six transition messages are witness proposal (authority), witness attestation (witness), registrar certificate (registrar), authority publication receipt (authority), consumer freshness challenge (consumer), and registrar freshness response (registrar). Each has a distinct signing purpose and key. Requests and supporting signed messages are passed as in-process bundles. Digest links bind the proposal, attestation, certificate, and publication. A verified bundle proves modeled evidence only.

## Focused tests

From the public repository root in PowerShell, with an existing project-compatible Node 22 runtime:

```powershell
node --test --test-concurrency=1 server/scripts/synthetic-continuity/test-protocol.mjs server/scripts/synthetic-continuity/test-state.mjs
```

## Simulated recovery

The Authority, Witness, Registrar, and Consumer each retain signed transition evidence and transaction outcomes. Authority and Witness retain exact pending records. Registrar also retains its answers to signed freshness challenges. Consumer retains its checkpoint and challenge history. Restore reconstructs state from this evidence and rejects missing, reordered, conflicting, or invalid records.

Restart constructs four fresh stores from selected snapshots. Keep the opaque `consumerRecoveryPoint()` separately and pass it as `consumerRecovery` on restore. The point comes from a private journal that records each successful Consumer operation in the synchronous write path before any modeled after-write failure. Restore validates the complete ordered operation records against that point, including operations that left the head unchanged. Volatile controls and active Consumer exchanges are discarded. A recorded challenge can remain historical, but a Consumer must issue a new challenge after restart to establish current status. The surviving Registrar response history prevents reissuing an answered challenge.

The test controller injects a one-shot fault at an explicit role, operation, and boundary before the request, before installation, or after installation and before the response. A lost response leaves the installed record intact. An injected outage can leave the role unavailable until explicitly enabled. Every state change still goes through the normal role method.

When the Authority or Witness falls behind a consistent Registrar history, an explicit recovery operation replays the exact certified transitions with their original transaction IDs and digests. A Registrar behind surviving certified evidence or a conflicting history keeps operations on hold. Retrying a Consumer checkpoint after losing its response is idempotent.

## Limits

Snapshots and atomic writes are simulated in memory. The tests establish no real storage durability, independent administration, qualified freshness, hostile-administrator resistance, analyzer correctness, or live CLR behavior. A caller who can edit a snapshot cannot remove or rewrite a successful Consumer operation while retaining the original recovery point. The point stays in process memory, outside the serialized snapshots. It does not survive process termination or authenticate a separately persisted backup. A caller who can also select the matching older genuine recovery point and roll back all other relevant evidence can restore a coherent earlier state. The simulation cannot detect that coordinated rollback.

## In-process trust boundary and retries

Roles verify detached data records. Signed envelopes and their nested fields reject accessor properties, Proxies, symbols, unexpected fields, and unsupported prototypes. The store prepares an immutable candidate before comparing and replacing the retained record. Role constructors pin copies of their configured fixture identities and keys.

Pass explicit synthetic operation IDs to Consumer enrollment, observation, challenge, or current-status calls when a caller needs stable retry identity. An observation retry returns its original checkpoint without rewinding the store. An exact current-status retry returns historical status. For explicitly identified operations, `historicalOutcome(id)` exposes the original outcome as history. Retrying a challenge by ID returns its original signed record and does not reactivate the exchange.

On restart, the Registrar's freshness history is checked against signed answers still retained by the Consumer. Same-head rollback puts the simulation on hold. Reconciliation can reinstall an exact surviving signed answer without issuing a new one. The authoritative Registrar observation and subsequent Consumer installation are synchronous in this process. The observation binds the certified head to the exact signed challenge and answer. An adapter cannot substitute its response for the authoritative store record. A checkpoint used for initial Consumer enrollment must be supplied separately from the publication.

The Consumer normalizes peer evidence and archived publications before use. An injected Registrar adapter may provide additional evidence. Only a module-constructed Registrar can supply the authoritative observation. Public Consumer and Registrar factories reject runtime or store overrides. Internal restore validates the selected snapshots and independent recovery point before creating public methods. Restore checks the archived transaction index against the replayed operations and checks each explicit operation ID against its retained record. Historical freshness lookup accepts only completed current-status operations. Configured signing purposes use distinct Ed25519 key material.
