import { createPublicKey } from 'node:crypto';
import { isDeepStrictEqual, types } from 'node:util';
import {
  digestSyntheticRecord, encodeCanonical, isProtocolIdentifier, PROTOCOL, sha256,
  signCanonical, verifyCanonical, VERSION,
} from './protocol.mjs';

const genesis = Object.freeze({ sequence: '0', digest: '0'.repeat(64) });
const requests = new Set(['enrollment', 'activation', 'nonce-issuance', 'report-submission', 'revocation']);
const maximumSequence = 18446744073709551615n;

function requireEvidence(condition, reason) {
  if (!condition) throw new Error(reason);
}

function recordDescriptors(value) {
  requireEvidence(value && typeof value === 'object' && !types.isProxy(value) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value)), 'expected-plain-record');
  return Object.getOwnPropertyDescriptors(value);
}

function dataField(descriptor) {
  requireEvidence(descriptor?.enumerable && Object.hasOwn(descriptor, 'value'), 'expected-data-property');
  return descriptor.value;
}

function fields(value, expected) {
  const descriptors = recordDescriptors(value);
  const keys = Reflect.ownKeys(descriptors);
  requireEvidence(keys.length === expected.length && keys.every(key => expected.includes(key)),
    'unexpected-fields');
  return Object.fromEntries(expected.map(key => [key, dataField(descriptors[key])]));
}

function immutableData(value, depth = 0) {
  requireEvidence(depth <= 32, 'record-too-deep');
  if (value === null || typeof value === 'string' || typeof value === 'boolean' ||
      Number.isSafeInteger(value)) return value;
  requireEvidence(value && typeof value === 'object' && !types.isProxy(value), 'expected-plain-data');
  if (Array.isArray(value)) {
    requireEvidence(Object.getPrototypeOf(value) === Array.prototype, 'expected-plain-list');
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const length = descriptors.length.value;
    requireEvidence(Reflect.ownKeys(descriptors).length === length + 1, 'unexpected-list-property');
    return Object.freeze(Array.from({ length }, (_, index) =>
      immutableData(dataField(descriptors[index]), depth + 1)));
  }
  const descriptors = recordDescriptors(value);
  const members = Reflect.ownKeys(descriptors).map(key => {
    requireEvidence(typeof key === 'string', 'unexpected-symbol');
    return [key, immutableData(dataField(descriptors[key]), depth + 1)];
  });
  return Object.freeze(Object.fromEntries(members));
}

function signedEnvelope(input, expectedType) {
  try {
    const envelope = immutableData(fields(input, ['message', 'proof']));
    fields(envelope.proof, ['keyId', 'signature']);
    encodeCanonical(envelope.message);
    return envelope;
  } catch (cause) {
    if (!expectedType) throw cause;
    throw new Error('invalid-signature:' + expectedType, { cause });
  }
}

const bundlePurposes = Object.freeze({
  request: null, proposal: 'witness-proposal', attestation: 'witness-attestation',
  certificate: 'registrar-certificate', publication: 'authority-publication-receipt',
});

function signedBundle(input, members, exact = false) {
  const descriptors = recordDescriptors(input);
  const keys = Reflect.ownKeys(descriptors);
  const phases = Object.keys(bundlePurposes);
  requireEvidence(keys.every(key => phases.includes(key)) &&
    phases.slice(0, keys.length).every(key => keys.includes(key)) &&
    (!exact || keys.length === members.length), 'unexpected-fields');
  const result = {};
  for (const key of phases.slice(0, Math.max(keys.length, members.length))) {
    if (!descriptors[key] || (Object.hasOwn(descriptors[key], 'value') && descriptors[key].value === undefined)) {
      requireEvidence(false, key === 'request' ? 'not-a-request' : 'invalid-signature:' + bundlePurposes[key]);
    }
    const envelope = signedEnvelope(dataField(descriptors[key]), bundlePurposes[key]);
    if (members.includes(key)) result[key] = envelope;
  }
  return Object.freeze(result);
}

function publicationsInput(values) {
  requireEvidence(values && !types.isProxy(values) && Array.isArray(values) &&
    Object.getPrototypeOf(values) === Array.prototype, 'expected-plain-list');
  const descriptors = Object.getOwnPropertyDescriptors(values);
  const length = descriptors.length.value;
  requireEvidence(Reflect.ownKeys(descriptors).length === length + 1, 'unexpected-list-property');
  return Object.freeze(Array.from({ length }, (_, index) =>
    signedBundle(dataField(descriptors[index]), Object.keys(bundlePurposes))));
}

const roleByPurpose = Object.freeze({
  enrollment: 'policy-approver', activation: 'policy-approver', revocation: 'policy-approver',
  'nonce-issuance': 'authority', 'report-submission': 'producer', 'witness-proposal': 'authority',
  'witness-attestation': 'witness', 'registrar-certificate': 'registrar',
  'registrar-certification': 'registrar', 'authority-publication-receipt': 'authority',
  'consumer-freshness-challenge': 'consumer', 'registrar-freshness-response': 'registrar',
});

function pinIdentity(identity, purpose, kind) {
  const field = kind + 'Key';
  const entry = fields(identity, ['purpose', 'role', 'keyId', field]);
  requireEvidence(Object.hasOwn(roleByPurpose, purpose) && entry.purpose === purpose &&
    entry.role === roleByPurpose[purpose] && typeof entry.keyId === 'string' &&
    /^[a-z][a-z0-9-]{0,47}$/.test(entry.keyId) && !types.isProxy(entry[field]) &&
    types.isKeyObject(entry[field]), 'invalid-role-identity');
  const key = structuredClone(entry[field]);
  requireEvidence(key.type === kind && key.asymmetricKeyType === 'ed25519', 'invalid-role-key');
  return Object.freeze({ ...entry, [field]: key });
}

function requireDistinctPurposeKeys(...maps) {
  const identities = new Map();
  for (const map of maps) {
    for (const { purpose, keyId, publicKey, privateKey } of Object.values(map)) {
      const key = publicKey ?? createPublicKey(privateKey);
      const material = key.export({ type: 'spki', format: 'der' }).toString('hex');
      const identity = identities.get(material);
      requireEvidence(!identity || (identity.purpose === purpose && identity.keyId === keyId),
        'signing-key-purpose-reuse');
      identities.set(material, { purpose, keyId });
    }
  }
}

function pinIdentities(source, kind) {
  const descriptors = recordDescriptors(source);
  return Object.freeze(Object.fromEntries(Reflect.ownKeys(descriptors).map(purpose => {
    requireEvidence(typeof purpose === 'string', 'invalid-role-purpose');
    return [purpose, pinIdentity(dataField(descriptors[purpose]), purpose, kind)];
  })));
}

// No external code runs between the final reference comparison and assignment.
export function createSimulatedStore(initial) {
  let record = immutableData(initial);
  return Object.freeze({
    read: () => record,
    install(expected, next) {
      const candidate = immutableData(next);
      requireEvidence(record === expected, 'store-conflict');
      record = candidate;
      return record;
    },
    snapshot: () => structuredClone(record),
  });
}

export function signMessage(type, body, signer) {
  const message = immutableData({ protocol: PROTOCOL, version: VERSION, type, body });
  return Object.freeze({ message, proof: Object.freeze(signCanonical(encodeCanonical(message), type, signer)) });
}

// This helper receives only detached envelopes from the role ingress.
function verified(signed, type, trust) {
  requireEvidence(signed?.message?.type === type && verifyCanonical(
    encodeCanonical(signed.message), type, signed.proof, trust), 'invalid-signature:' + type);
  return signed.message.body;
}

function signedDigest(signed) {
  // The proof has a fixed, validated shape. Bind both the canonical message hash and proof.
  return digestSyntheticRecord({ messageDigest: sha256(encodeCanonical(signed.message)), proof: signed.proof });
}

function same(left, right) {
  return left !== undefined && right !== undefined &&
    digestSyntheticRecord(left) === digestSyntheticRecord(right);
}

function expectSame(left, right, reason) {
  requireEvidence(same(left, right), reason);
}

function verifiedRequest(request, trust) {
  const type = request?.message?.type;
  requireEvidence(requests.has(type), 'not-a-request');
  return { type, body: verified(request, type, trust),
    requestDigest: sha256(encodeCanonical(request.message)) };
}

function checkEnrollmentKeys(ids, trust) {
  const purposes = {
    enrollment: 'enrollment', activation: 'activation', nonceIssuance: 'nonce-issuance',
    reportSubmission: 'report-submission', revocation: 'revocation',
    witness: 'witness-attestation', registrar: 'registrar-certificate',
  };
  for (const [field, purpose] of Object.entries(purposes)) {
    requireEvidence(ids[field] === trust[purpose]?.keyId, 'enrollment-key-mismatch');
  }
}

function applyRequest(previous, type, body, trust) {
  if (type === 'enrollment') {
    requireEvidence(previous === null, 'already-enrolled');
    checkEnrollmentKeys(body.approvedKeyIds, trust);
    return { enrollmentId: body.enrollmentId, epoch: body.epoch, generation: '1',
      policyDigest: body.initialPolicyDigest, bindings: body.bindings, nonces: {}, revoked: {} };
  }
  requireEvidence(previous !== null, 'not-enrolled');
  requireEvidence(body.enrollmentId === previous.enrollmentId && body.epoch === previous.epoch,
    'enrollment-mismatch');

  if (type === 'activation') {
    requireEvidence(BigInt(body.nextGeneration) === BigInt(previous.generation) + 1n, 'activation-generation');
    return { ...previous, generation: body.nextGeneration, policyDigest: body.policyDigest,
      bindings: body.bindings };
  }
  if (type === 'revocation') {
    if (body.target.kind === 'producer') {
      return { ...previous, revoked: { ...previous.revoked, [body.target.id]: 'revoked' } };
    }
    const existing = Object.hasOwn(previous.nonces, body.target.id) && previous.nonces[body.target.id];
    requireEvidence(existing && existing.status === 'issued', 'nonce-unavailable');
    return { ...previous, nonces: { ...previous.nonces, [body.target.id]: { ...existing, status: 'revoked' } } };
  }

  requireEvidence(body.generation === previous.generation && body.policyDigest === previous.policyDigest,
    'inactive-policy');
  expectSame(body.bindings, previous.bindings, 'binding-mismatch');
  requireEvidence(!Object.hasOwn(previous.revoked, body.bindings.producerId), 'producer-revoked');
  if (type === 'nonce-issuance') {
    requireEvidence(!Object.hasOwn(previous.nonces, body.nonce), 'nonce-already-issued');
    const issue = { status: 'issued', generation: body.generation, policyDigest: body.policyDigest,
      bindings: body.bindings };
    return { ...previous, nonces: { ...previous.nonces, [body.nonce]: issue } };
  }
  const issue = Object.hasOwn(previous.nonces, body.nonce) && previous.nonces[body.nonce];
  requireEvidence(issue && issue.status === 'issued', 'nonce-unavailable');
  requireEvidence(issue.generation === body.generation && issue.policyDigest === body.policyDigest,
    'nonce-inactive');
  expectSame(issue.bindings, body.bindings, 'nonce-binding-mismatch');
  return { ...previous, nonces: { ...previous.nonces,
    [body.nonce]: { ...issue, status: 'consumed', reportDigest: body.reportDigest } } };
}

function derive(current, request, { type, body, requestDigest }, trust) {
  expectSame(body.predecessor, current.head, 'stale-predecessor');
  requireEvidence(BigInt(current.head.sequence) < maximumSequence, 'sequence-overflow');
  const state = applyRequest(current.state, type, body, trust);
  const stateDigest = digestSyntheticRecord(state);
  const sequence = String(BigInt(current.head.sequence) + 1n);
  const reference = { enrollmentId: body.enrollmentId, epoch: body.epoch, txId: body.txId,
    predecessor: body.predecessor, requestDigest, stateDigest };
  const successor = { sequence, digest: digestSyntheticRecord({ ...reference, sequence }) };
  return { request, state, reference: { ...reference, successor } };
}

function proposalEvidence({ request, proposal }, trust) {
  const authenticated = verifiedRequest(request, trust);
  const { body, requestDigest } = authenticated;
  const reference = verified(proposal, 'witness-proposal', trust);
  requireEvidence(reference.enrollmentId === body.enrollmentId && reference.epoch === body.epoch &&
    reference.txId === body.txId && reference.requestDigest === requestDigest, 'proposal-request-mismatch');
  expectSame(reference.predecessor, body.predecessor, 'proposal-predecessor-mismatch');
  return authenticated;
}

function attestationEvidence(bundle, trust) {
  const authenticated = proposalEvidence(bundle, trust);
  expectSame(verified(bundle.attestation, 'witness-attestation', trust),
    { ...bundle.proposal.message.body, proposalDigest: signedDigest(bundle.proposal) }, 'attestation-mismatch');
  return authenticated;
}

function certificateEvidence(bundle, trust) {
  const authenticated = attestationEvidence(bundle, trust);
  expectSame(verified(bundle.certificate, 'registrar-certificate', trust),
    { ...bundle.proposal.message.body, attestationDigest: signedDigest(bundle.attestation) }, 'certificate-mismatch');
  return authenticated;
}

function publicationEvidence(bundle, trust) {
  const authenticated = certificateEvidence(bundle, trust);
  expectSame(verified(bundle.publication, 'authority-publication-receipt', trust),
    { ...bundle.proposal.message.body, certificateDigest: signedDigest(bundle.certificate) }, 'publication-mismatch');
  return authenticated;
}

function priorTransaction(current, { body, requestDigest }) {
  if (!Object.hasOwn(current.transactions, body.txId)) return null;
  const prior = current.transactions[body.txId];
  requireEvidence(prior.requestDigest === requestDigest, 'transaction-id-conflict');
  return prior.bundle;
}

function finalized(current, candidate, bundle) {
  const { successor, txId, requestDigest } = candidate.reference;
  return { ...current, head: successor, state: candidate.state, pending: null,
    transactions: { ...current.transactions, [txId]: { requestDigest, bundle } } };
}

function registeredBundle(current, head) {
  return Object.values(current.transactions).find(({ bundle }) =>
    same(bundle.certificate.message.body.successor, head))?.bundle;
}

function retainRegistrarAnswer(store, runtime, answer, trust, operation) {
  const current = store.read();
  const challenge = verified(answer.challenge, 'consumer-freshness-challenge', trust);
  const response = verified(answer.response, 'registrar-freshness-response', trust);
  const { checkpoint, ...reference } = challenge;
  const challengeDigest = signedDigest(answer.challenge);
  const bundle = registeredBundle(current, response.head);
  requireEvidence(registeredBundle(current, checkpoint) && bundle &&
    BigInt(checkpoint.sequence) <= BigInt(response.head.sequence) &&
    challenge.enrollmentId === current.state.enrollmentId && challenge.epoch === current.state.epoch,
  'unregistered-response-head');
  expectSame(response, { ...reference, challengeDigest, head: response.head,
    stateDigest: bundle.certificate.message.body.stateDigest }, 'response-mismatch');
  const prior = current.responses[challengeDigest];
  if (prior) {
    requireEvidence(isDeepStrictEqual(prior, answer), 'registrar-response-conflict');
    return prior.response;
  }
  const responses = { ...current.responses, [challengeDigest]: answer };
  return runtime.write(store, current, { ...current, responses }, operation).responses[challengeDigest].response;
}

function startRole(extra = {}) {
  return createSimulatedStore({ head: genesis, state: null, pending: null, transactions: {}, ...extra });
}

function liveRuntime() {
  return {
    enter() {},
    write(store, expected, next) { return store.install(expected, next); },
  };
}

function headBundle(current) {
  return Object.values(current.transactions).find(({ bundle }) =>
    same(bundle.proposal.message.body.successor, current.head))?.bundle;
}

export function createAuthority(signers, trust, runtime = liveRuntime()) {
  signers = pinIdentities(signers, 'private');
  trust = pinIdentities(trust, 'public');
  requireDistinctPurposeKeys(trust, signers);
  const store = runtime.store ?? startRole();
  return Object.freeze({
    snapshot: store.snapshot,
    headEvidence() { runtime.enter('headEvidence'); return headBundle(store.read()); },
    begin(input) {
      runtime.enter('begin');
      const request = signedEnvelope(input);
      const authenticated = verifiedRequest(request, trust);
      const current = store.read();
      const prior = priorTransaction(current, authenticated);
      if (prior) return prior;
      if (current.pending) {
        const { reference } = current.pending.candidate;
        requireEvidence(reference.txId === authenticated.body.txId, 'successor-pending');
        requireEvidence(reference.requestDigest === authenticated.requestDigest, 'transaction-id-conflict');
        return current.pending.bundle;
      }
      const candidate = derive(current, request, authenticated, trust);
      const proposal = signMessage('witness-proposal', candidate.reference, signers['witness-proposal']);
      const bundle = { request, proposal };
      return runtime.write(store, current, { ...current, pending: { candidate, bundle } }, 'begin').pending.bundle;
    },
    publish(input) {
      runtime.enter('publish');
      const bundle = signedBundle(input, ['request', 'proposal', 'attestation', 'certificate']);
      const { request, proposal, attestation, certificate } = bundle;
      const authenticated = certificateEvidence(bundle, trust);
      const current = store.read();
      const prior = priorTransaction(current, authenticated);
      if (prior) {
        expectSame(prior.certificate, certificate, 'certificate-conflict');
        return prior;
      }
      requireEvidence(current.pending !== null, 'no-pending-successor');
      expectSame(proposal, current.pending.bundle.proposal, 'pending-proposal-mismatch');
      const { candidate } = current.pending;
      const publication = signMessage('authority-publication-receipt',
        { ...candidate.reference, certificateDigest: signedDigest(certificate) },
        signers['authority-publication-receipt']);
      const next = finalized(current, candidate, { ...bundle, publication });
      return runtime.write(store, current, next, 'publish').transactions[candidate.reference.txId].bundle;
    },
  });
}

export function createWitness(signer, trust, runtime = liveRuntime()) {
  signer = pinIdentity(signer, 'witness-attestation', 'private');
  trust = pinIdentities(trust, 'public');
  requireDistinctPurposeKeys(trust, { signer });
  const store = runtime.store ?? startRole();
  return Object.freeze({
    snapshot: store.snapshot,
    headEvidence() { runtime.enter('headEvidence'); return headBundle(store.read()); },
    attest(input) {
      runtime.enter('attest');
      const bundle = signedBundle(input, ['request', 'proposal']);
      const { request, proposal } = bundle;
      const authenticated = proposalEvidence(bundle, trust);
      const current = store.read();
      const prior = priorTransaction(current, authenticated);
      if (prior) {
        expectSame(proposal, prior.proposal, 'proposal-conflict');
        return prior.attestation;
      }
      if (current.pending) {
        expectSame(proposal, current.pending.bundle.proposal, 'competing-successor');
        return current.pending.bundle.attestation;
      }
      const candidate = derive(current, request, authenticated, trust);
      expectSame(proposal.message.body, candidate.reference, 'incorrect-transition');
      const attestation = signMessage('witness-attestation',
        { ...candidate.reference, proposalDigest: signedDigest(proposal) }, signer);
      const pending = { candidate, bundle: { ...bundle, attestation } };
      return runtime.write(store, current, { ...current, pending }, 'attest').pending.bundle.attestation;
    },
    reconcile(input) {
      runtime.enter('reconcile');
      const bundle = signedBundle(input, ['request', 'proposal', 'attestation', 'certificate']);
      const { request, proposal, attestation, certificate } = bundle;
      const authenticated = certificateEvidence(bundle, trust);
      const current = store.read();
      const prior = priorTransaction(current, authenticated);
      if (prior) {
        expectSame(prior.certificate, certificate, 'certificate-conflict');
        return prior.certificate;
      }
      requireEvidence(current.pending !== null, 'no-pending-successor');
      expectSame(attestation, current.pending.bundle.attestation, 'pending-attestation-mismatch');
      runtime.write(store, current, finalized(current, current.pending.candidate, bundle), 'reconcile');
      return certificate;
    },
  });
}

// Only Registrar instances constructed here can supply authoritative observations.
const registrarObservers = new WeakMap();

export function createRegistrar(signers, trust, ...runtimeOverrides) {
  requireEvidence(runtimeOverrides.length === 0, 'external-runtime-not-supported');
  return buildRegistrar(signers, trust, liveRuntime());
}

function buildRegistrar(signers, trust, runtime) {
  signers = pinIdentities(signers, 'private');
  trust = pinIdentities(trust, 'public');
  requireDistinctPurposeKeys(trust, signers);
  const store = runtime.store ?? startRole({ responses: {} });
  const registrar = Object.freeze({
    snapshot: store.snapshot,
    headEvidence() { runtime.enter('headEvidence'); return headBundle(store.read()); },
    certify(input) {
      runtime.enter('certify');
      const bundle = signedBundle(input, ['request', 'proposal', 'attestation']);
      const { request, proposal, attestation } = bundle;
      const authenticated = attestationEvidence(bundle, trust);
      const current = store.read();
      const prior = priorTransaction(current, authenticated);
      if (prior) {
        expectSame(prior.attestation, attestation, 'attestation-conflict');
        return prior.certificate;
      }
      const candidate = derive(current, request, authenticated, trust);
      expectSame(proposal.message.body, candidate.reference, 'incorrect-transition');
      const certificate = signMessage('registrar-certificate',
        { ...candidate.reference, attestationDigest: signedDigest(attestation) },
        signers['registrar-certificate']);
      const next = finalized(current, candidate, { ...bundle, certificate });
      return runtime.write(store, current, next, 'certify').transactions[candidate.reference.txId].bundle.certificate;
    },
    hasResponse(challenge) {
      runtime.enter('hasResponse');
      return Object.hasOwn(store.read().responses, signedDigest(signedEnvelope(challenge)));
    },
    answerEvidence(input) {
      runtime.enter('answerEvidence');
      const challenge = signedEnvelope(input, 'consumer-freshness-challenge');
      verified(challenge, 'consumer-freshness-challenge', trust);
      return store.read().responses[signedDigest(challenge)];
    },
    respond(input) {
      runtime.enter('respond');
      const challenge = signedEnvelope(input, 'consumer-freshness-challenge');
      const body = verified(challenge, 'consumer-freshness-challenge', trust);
      const current = store.read();
      requireEvidence(current.state && current.state.enrollmentId === body.enrollmentId &&
        current.state.epoch === body.epoch, 'enrollment-mismatch');
      if (current.head.sequence === body.checkpoint.sequence) {
        expectSame(current.head, body.checkpoint, 'checkpoint-conflict');
      } else {
        const registered = Object.values(current.transactions).some(({ bundle }) =>
          same(bundle.certificate.message.body.successor, body.checkpoint));
        requireEvidence(registered, 'unrecognized-checkpoint');
      }
      const { checkpoint, ...challengeRef } = body;
      const challengeDigest = signedDigest(challenge);
      if (Object.hasOwn(current.responses, challengeDigest)) return current.responses[challengeDigest].response;
      const response = signMessage('registrar-freshness-response',
        { ...challengeRef, challengeDigest, head: current.head,
          stateDigest: digestSyntheticRecord(current.state) }, signers['registrar-freshness-response']);
      return retainRegistrarAnswer(store, runtime, { challenge, response }, trust, 'respond');
    },
    retainAnswer(input) {
      runtime.enter('retainAnswer');
      const answer = fields(input, ['challenge', 'response']);
      return retainRegistrarAnswer(store, runtime, {
        challenge: signedEnvelope(answer.challenge, 'consumer-freshness-challenge'),
        response: signedEnvelope(answer.response, 'registrar-freshness-response'),
      }, trust, 'retainAnswer');
    },
  });
  registrarObservers.set(registrar, challenge => {
    runtime.enter('freshnessEvidence');
    const current = store.read();
    return immutableData({
      head: headBundle(current) ?? null,
      answer: current.responses[signedDigest(challenge)] ?? null,
    });
  });
  return registrar;
}

function advance(current, publications, trust) {
  let next = current;
  for (const bundle of publications) {
    const authenticated = publicationEvidence(bundle, trust);
    const prior = priorTransaction(next, authenticated);
    if (prior) {
      expectSame(bundle, prior, 'retained-publication-conflict');
      continue;
    }
    const candidate = derive(next, bundle.request, authenticated, trust);
    expectSame(bundle.publication.message.body.successor, candidate.reference.successor,
      'incorrect-successor');
    expectSame(bundle.proposal.message.body, candidate.reference, 'incorrect-transition');
    const head = finalized(next, candidate, bundle);
    // Consumer-local challenge state is independent of the accepted chain.
    next = { ...next, ...head };
  }
  return next;
}

function makeChallenge(current, consumerId, challengeCounter, signer) {
  const { enrollmentId, epoch } = current.state;
  const challenge = digestSyntheticRecord({ consumerId, enrollmentId, epoch, challengeCounter }).slice(0, 32);
  return signMessage('consumer-freshness-challenge',
    { enrollmentId, epoch, consumerId, challenge, checkpoint: current.head }, signer);
}

function reportStatus(report, state) {
  const body = report.message.body;
  return body.generation === state.generation && body.policyDigest === state.policyDigest &&
    !Object.hasOwn(state.revoked, body.bindings.producerId) ? 'current-synthetic' : 'historical';
}

function requireMatchingAnswer(retained, challenge, response) {
  requireEvidence(retained, 'registrar-answer-missing');
  const answer = fields(retained, ['challenge', 'response']);
  requireEvidence(isDeepStrictEqual(signedEnvelope(answer.challenge, 'consumer-freshness-challenge'),
    challenge) && isDeepStrictEqual(signedEnvelope(answer.response, 'registrar-freshness-response'),
    response), 'registrar-answer-mismatch');
}

function operationKey(kind, explicit, input) {
  if (explicit === undefined) return kind + ':' + digestSyntheticRecord(input);
  requireEvidence(typeof explicit === 'string' && /^[a-z][a-z0-9-]{0,47}$/.test(explicit),
    'invalid-operation-id');
  return 'explicit:' + explicit;
}

function priorOperation(current, id, kind, input) {
  if (!Object.hasOwn(current.operations, id)) return null;
  const entry = current.operations[id];
  requireEvidence(entry.kind === kind && isDeepStrictEqual(entry.input, input), 'operation-id-conflict');
  return entry;
}

function recordOperation(current, id, kind, input, outcome) {
  return { ...current, operations: { ...current.operations,
    [id]: { operationId: id.startsWith('explicit:') ? id.slice('explicit:'.length) : null,
      kind, input, outcome, head: current.head } } };
}

export function createConsumer(consumerId, signer, trust, peers, ...runtimeOverrides) {
  requireEvidence(runtimeOverrides.length === 0, 'external-runtime-not-supported');
  return buildConsumer(consumerId, signer, trust, peers, liveRuntime());
}

function buildConsumer(consumerId, signer, trust, peers, runtime) {
  requireEvidence(isProtocolIdentifier(consumerId), 'invalid-consumer-id');
  const { authority, witness, registrar, authoritativeRegistrar = registrar } = peers;
  const observeRegistrar = registrarObservers.get(authoritativeRegistrar);
  requireEvidence(observeRegistrar, 'authoritative-registrar-required');
  signer = pinIdentity(signer, 'consumer-freshness-challenge', 'private');
  trust = pinIdentities(trust, 'public');
  requireDistinctPurposeKeys(trust, { signer });
  const store = runtime.store ?? startRole({ challengeCounter: '0', challenge: null, freshness: {}, operations: {} });
  // The signed record of a previous challenge survives. Its live exchange does not.
  let activeChallenge = null;
  return Object.freeze({
    snapshot: store.snapshot,
    enroll(input, checkpoint, operationId) {
      runtime.enter('enroll');
      const publication = signedBundle(input, Object.keys(bundlePurposes));
      const expectedCheckpoint = immutableData(fields(checkpoint, ['sequence', 'digest', 'enrollmentId', 'epoch']));
      const intent = { publication, expectedCheckpoint };
      const id = operationKey('enroll', operationId, expectedCheckpoint);
      const current = store.read();
      const prior = priorOperation(current, id, 'enroll', intent);
      if (prior) return prior.outcome;
      requireEvidence(current.state === null, 'already-enrolled');
      const next = advance(current, [publication], trust);
      expectSame({ ...next.head, enrollmentId: next.state.enrollmentId, epoch: next.state.epoch },
        expectedCheckpoint, 'checkpoint-mismatch');
      return runtime.write(store, current, recordOperation(next, id, 'enroll', intent, next.head), 'enroll').head;
    },
    observe(values, operationId) {
      runtime.enter('observe');
      const publications = publicationsInput(values);
      const intent = { publications };
      const id = operationKey('observe', operationId, publications);
      const current = store.read();
      const prior = priorOperation(current, id, 'observe', intent);
      if (prior) return prior.outcome;
      requireEvidence(current.state !== null, 'not-enrolled');
      const next = advance(current, publications, trust);
      return runtime.write(store, current, recordOperation(next, id, 'observe', intent, next.head), 'observe').head;
    },
    challenge(operationId) {
      runtime.enter('challenge');
      const current = store.read();
      const intent = { consumerId };
      const id = operationKey('challenge', operationId, current.challengeCounter);
      const prior = priorOperation(current, id, 'challenge', intent);
      if (prior) return prior.outcome;
      requireEvidence(current.state !== null, 'not-enrolled');
      let counter = BigInt(current.challengeCounter);
      let signed;
      do {
        counter++;
        signed = makeChallenge(current, consumerId, String(counter), signer);
      } while (observeRegistrar(signed).answer);
      const challengeCounter = String(counter);
      const freshness = { ...current.freshness, [challengeCounter]: { challenge: signed } };
      const next = { ...current, challengeCounter, challenge: signed, freshness };
      const installed = runtime.write(store, current,
        recordOperation(next, id, 'challenge', intent, signed), 'challenge');
      activeChallenge = signedDigest(signed);
      return installed.challenge;
    },
    current(input) {
      runtime.enter('current');
      const keys = ['response', 'publications', 'reportTxId'];
      if (Object.hasOwn(recordDescriptors(input), 'operationId')) keys.push('operationId');
      const values = fields(input, keys);
      const response = signedEnvelope(values.response, 'registrar-freshness-response');
      const publications = publicationsInput(values.publications);
      const reportTxId = immutableData(values.reportTxId);
      requireEvidence(typeof reportTxId === 'string', 'invalid-report-id');
      const result = verified(response, 'registrar-freshness-response', trust);
      const id = operationKey('current', values.operationId, result.challengeDigest);
      const intent = { response, publications, reportTxId };
      const current = store.read();
      // Exact retries expose history only, including after a lost response or restart.
      if (priorOperation(current, id, 'current', intent)) return 'historical';
      requireEvidence(current.challenge !== null && activeChallenge === signedDigest(current.challenge),
        'no-pending-challenge');
      const { checkpoint, ...challengeRef } = current.challenge.message.body;
      const next = advance(current, publications, trust);
      expectSame(result, { ...challengeRef, challengeDigest: signedDigest(current.challenge),
        head: next.head, stateDigest: digestSyntheticRecord(next.state) }, 'freshness-mismatch');
      const authorityEvidence = authority.headEvidence();
      const witnessEvidence = witness.headEvidence();
      requireEvidence(authorityEvidence && witnessEvidence, 'missing-head-evidence');
      const certifiedPhases = ['request', 'proposal', 'attestation', 'certificate'];
      const authorityHead = signedBundle(authorityEvidence, Object.keys(bundlePurposes), true);
      const witnessHead = signedBundle(witnessEvidence, certifiedPhases, true);
      publicationEvidence(authorityHead, trust);
      certificateEvidence(witnessHead, trust);
      expectSame(authorityHead.publication.message.body.successor, next.head, 'authority-head-mismatch');
      expectSame(witnessHead.certificate, authorityHead.certificate, 'witness-head-mismatch');
      expectSame(next.transactions[authorityHead.request.message.body.txId]?.bundle,
        authorityHead, 'unretained-authority-head');

      if (registrar !== authoritativeRegistrar) {
        // An adapter supplies additional evidence only. Call it before the trusted read.
        const adapterHead = signedBundle(registrar.headEvidence(), certifiedPhases, true);
        certificateEvidence(adapterHead, trust);
        expectSame(adapterHead.certificate, authorityHead.certificate, 'registrar-head-mismatch');
        requireMatchingAnswer(registrar.answerEvidence(current.challenge), current.challenge, response);
      }
      // This closed-over read takes head and answer from one immutable store record.
      // No injected peer methods run between this observation and the Consumer write.
      const observation = fields(observeRegistrar(current.challenge), ['head', 'answer']);
      requireEvidence(observation.head, 'missing-head-evidence');
      const registrarHead = signedBundle(observation.head, certifiedPhases, true);
      certificateEvidence(registrarHead, trust);
      expectSame(registrarHead.certificate, authorityHead.certificate, 'registrar-head-mismatch');
      requireMatchingAnswer(observation.answer, current.challenge, response);

      const report = Object.hasOwn(next.transactions, reportTxId) && next.transactions[reportTxId].bundle.request;
      requireEvidence(report?.message?.type === 'report-submission', 'unknown-report');
      const status = reportStatus(report, next.state);
      const freshness = { ...next.freshness, [current.challengeCounter]: {
        challenge: current.challenge, response, reportTxId, status,
      } };
      runtime.write(store, current, recordOperation({ ...next, challenge: null, freshness },
        id, 'current', intent, status), 'current');
      activeChallenge = null;
      return status;
    },
    historicalOutcome(operationId) {
      runtime.enter('historicalOutcome');
      const id = operationKey('current', operationId, null);
      requireEvidence(operationId !== undefined, 'operation-id-required');
      const entry = store.read().operations[id];
      if (entry?.kind !== 'current') return null;
      return Object.freeze({ status: 'historical', originalOutcome: entry.outcome, head: entry.head });
    },
  });
}

function orderedBundles(snapshot) {
  return Object.values(snapshot.transactions).map(({ bundle }) => bundle);
}

function restoreStore(role, snapshot, signers, trust, consumerId, consumerRecords) {
  const initial = role === 'consumer' ? { challengeCounter: '0', challenge: null, freshness: {}, operations: {} } :
    role === 'registrar' ? { responses: {} } : {};
  const store = startRole(initial);
  const runtime = { ...liveRuntime(), store };
  const bundles = orderedBundles(snapshot);
  if (role === 'authority') {
    const model = createAuthority(signers, trust, runtime);
    for (const bundle of bundles) {
      model.begin(bundle.request);
      model.publish(bundle);
    }
    if (snapshot.pending) model.begin(snapshot.pending.bundle.request);
  } else if (role === 'witness') {
    const model = createWitness(signers['witness-attestation'], trust, runtime);
    for (const bundle of bundles) {
      model.attest(bundle);
      model.reconcile(bundle);
    }
    if (snapshot.pending) model.attest(snapshot.pending.bundle);
  } else if (role === 'registrar') {
    const model = buildRegistrar(signers, trust, runtime);
    for (const bundle of bundles) model.certify(bundle);
    for (const answer of Object.values(snapshot.responses)) model.retainAnswer(answer);
  } else {
    requireEvidence(isDeepStrictEqual(Object.entries(snapshot.operations), consumerRecords),
      'consumer-recovery-record-mismatch');
    const checkpoints = new Map([['0', store.read()]]);
    for (const input of bundles) {
      const bundle = signedBundle(input, Object.keys(bundlePurposes), true);
      const current = store.read();
      const next = advance(current, [bundle], trust);
      requireEvidence(next !== current, 'duplicate-publication');
      store.install(current, next);
      checkpoints.set(next.head.sequence, next);
    }
    const { freshness, challenge } = validateConsumerFreshness(snapshot, checkpoints, signers, trust, consumerId);
    const operations = validateConsumerOperations({ ...snapshot, freshness }, checkpoints, trust, consumerId);
    const current = store.read();
    store.install(current, { ...current, challengeCounter: snapshot.challengeCounter, challenge,
      freshness, operations });
  }
  requireEvidence(isDeepStrictEqual(store.snapshot(), snapshot), 'snapshot-evidence-mismatch');
  return store;
}

function validateConsumerFreshness(snapshot, checkpoints, signers, trust, consumerId) {
  let counter = 0n;
  let lastSequence = 0n;
  let pending = null;
  const freshness = Object.create(null);
  for (const [key, entry] of Object.entries(snapshot.freshness)) {
    requireEvidence(/^[1-9][0-9]*$/.test(key) && BigInt(key) > counter, 'challenge-counter-order');
    counter = BigInt(key);
    const challenge = signedEnvelope(entry.challenge, 'consumer-freshness-challenge');
    const body = verified(challenge, 'consumer-freshness-challenge', trust);
    const checkpoint = checkpoints.get(body.checkpoint.sequence);
    requireEvidence(checkpoint && BigInt(body.checkpoint.sequence) >= lastSequence, 'unknown-challenge-head');
    lastSequence = BigInt(body.checkpoint.sequence);
    expectSame(challenge,
      makeChallenge(checkpoint, consumerId, key, signers['consumer-freshness-challenge']), 'challenge-mismatch');
    pending = challenge;
    if (!entry.response) {
      requireEvidence(Object.keys(entry).length === 1, 'unexpected-freshness-fields');
      freshness[key] = { challenge };
      continue;
    }
    const signedResponse = signedEnvelope(entry.response, 'registrar-freshness-response');
    const response = verified(signedResponse, 'registrar-freshness-response', trust);
    const head = checkpoints.get(response.head.sequence);
    const { checkpoint: excluded, ...ref } = body;
    requireEvidence(head && BigInt(response.head.sequence) >= lastSequence, 'unknown-response-head');
    expectSame(response, { ...ref, challengeDigest: signedDigest(challenge),
      head: head.head, stateDigest: digestSyntheticRecord(head.state) }, 'response-mismatch');
    const report = Object.hasOwn(head.transactions, entry.reportTxId) &&
      head.transactions[entry.reportTxId].bundle.request;
    requireEvidence(report?.message.type === 'report-submission', 'unknown-report');
    requireEvidence(entry.status === reportStatus(report, head.state), 'freshness-outcome-mismatch');
    requireEvidence(Object.keys(entry).length === 4, 'unexpected-freshness-fields');
    freshness[key] = { challenge, response: signedResponse, reportTxId: entry.reportTxId, status: entry.status };
    lastSequence = BigInt(response.head.sequence);
    pending = null;
  }
  requireEvidence(snapshot.challengeCounter === String(counter) &&
    isDeepStrictEqual(snapshot.challenge, pending), 'challenge-history-mismatch');
  return { freshness, challenge: pending };
}

function validateConsumerOperations(snapshot, checkpoints, trust, consumerId) {
  let current = checkpoints.get('0');
  const freshness = Object.values(snapshot.freshness);
  let challengeIndex = 0;
  const completed = new Set();
  let challengeCounter = '0';
  const recordedCounters = Object.keys(snapshot.freshness);
  const operations = Object.create(null);
  for (const [id, operation] of Object.entries(snapshot.operations)) {
    let defaultInput;
    const { operationId, kind, input, outcome, head } = fields(operation,
      ['operationId', 'kind', 'input', 'outcome', 'head']);
    if (kind === 'enroll') {
      requireEvidence(current.state === null, 'enrollment-order');
      const { publication, expectedCheckpoint } = fields(input, ['publication', 'expectedCheckpoint']);
      defaultInput = expectedCheckpoint;
      current = advance(current, [signedBundle(publication, Object.keys(bundlePurposes))], trust);
      expectSame(expectedCheckpoint, { ...current.head, enrollmentId: current.state.enrollmentId,
        epoch: current.state.epoch }, 'checkpoint-mismatch');
      expectSame(outcome, current.head, 'observation-outcome-mismatch');
    } else {
      requireEvidence(current.state !== null, 'operation-before-enrollment');
      if (kind === 'challenge') {
        const challenge = freshness[challengeIndex]?.challenge;
        defaultInput = challengeCounter;
        challengeCounter = recordedCounters[challengeIndex++];
        requireEvidence(challenge && isDeepStrictEqual(input, { consumerId }) &&
          isDeepStrictEqual(challenge, outcome), 'challenge-outcome-mismatch');
        expectSame(challenge.message.body.checkpoint, current.head, 'challenge-checkpoint-mismatch');
      } else if (kind === 'observe') {
        defaultInput = publicationsInput(fields(input, ['publications']).publications);
        current = advance(current, defaultInput, trust);
        expectSame(outcome, current.head, 'observation-outcome-mismatch');
      } else {
        requireEvidence(kind === 'current', 'unknown-consumer-operation');
        const intent = fields(input, ['response', 'publications', 'reportTxId']);
        const active = freshness[challengeIndex - 1];
        requireEvidence(active && isDeepStrictEqual(active.response, intent.response) &&
          active.reportTxId === intent.reportTxId && active.status === outcome, 'freshness-operation-mismatch');
        defaultInput = intent.response.message.body.challengeDigest;
        requireEvidence(!completed.has(defaultInput), 'duplicate-freshness-operation');
        completed.add(defaultInput);
        current = advance(current, publicationsInput(intent.publications), trust);
        expectSame(intent.response.message.body.head, current.head, 'freshness-operation-head');
      }
    }
    const boundId = operationKey(kind, operationId === null ? undefined : operationId, defaultInput);
    requireEvidence(id === boundId && !Object.hasOwn(operations, boundId), 'invalid-operation-id');
    expectSame(head, current.head, 'operation-head-mismatch');
    operations[boundId] = operation;
  }
  requireEvidence(challengeIndex === freshness.length &&
    completed.size === freshness.filter(entry => entry.response).length, 'incomplete-freshness-operations');
  requireEvidence(isDeepStrictEqual(current.head, snapshot.head) &&
    isDeepStrictEqual(current.transactions, snapshot.transactions), 'consumer-transaction-index-mismatch');
  return operations;
}

function missingRegistrarAnswers(consumer, registrar) {
  const missing = [];
  for (const { challenge, response } of Object.values(consumer.freshness)) {
    if (!response) continue;
    const registered = registrar.responses[signedDigest(challenge)];
    if (!registered) missing.push({ challenge, response });
    else requireEvidence(isDeepStrictEqual(registered, { challenge, response }), 'registrar-response-conflict');
  }
  return missing;
}

const roleNames = ['authority', 'witness', 'registrar', 'consumer'];

function historyAgreement(roles) {
  const registrar = roles.registrar.snapshot();
  const registered = orderedBundles(registrar);
  const authority = roles.authority.snapshot();
  const witness = roles.witness.snapshot();
  if (authority.pending && witness.pending &&
      same(authority.pending.candidate.reference.predecessor, witness.pending.candidate.reference.predecessor) &&
      !same(authority.pending.bundle.proposal, witness.pending.bundle.proposal)) return 'history-conflict';
  let pending = false;
  const consumerSnapshot = roles.consumer.snapshot();
  for (const snapshot of [authority, witness, consumerSnapshot]) {
    const retained = orderedBundles(snapshot);
    if (snapshot.pending && registered[retained.length] &&
        !same(snapshot.pending.bundle.proposal, registered[retained.length].proposal)) return 'history-conflict';
    for (let index = 0; index < Math.min(registered.length, retained.length); index++) {
      if (!same(registered[index].certificate, retained[index].certificate)) return 'history-conflict';
    }
    if (retained.length > registered.length) return 'registrar-behind-retained-evidence';
    if (snapshot !== consumerSnapshot && retained.length < registered.length) pending = true;
  }
  let missing;
  try {
    missing = missingRegistrarAnswers(consumerSnapshot, registrar);
  } catch {
    return 'registrar-response-conflict';
  }
  if (pending) return 'certified-history-pending';
  return missing.length ? 'registrar-freshness-history-pending' : null;
}

// Opaque recovery points retain an independent journal in this process. A caller
// cannot construct a checkpoint from fields in the Consumer snapshot.
const consumerRecoveryPoints = new WeakMap();

/** Reconstruct four independent in-memory stores and discard volatile controls. */
export function createSyntheticSimulation(options) {
  const identity = recordDescriptors(options).consumerId;
  requireEvidence(identity?.enumerable && Object.hasOwn(identity, 'value') &&
    isProtocolIdentifier(identity.value), 'invalid-consumer-id');
  const consumerId = identity.value;
  let { signers, trust, snapshots, consumerRecovery, unavailable = [] } = options;
  const snapshotInputs = snapshots === undefined ? undefined : fields(snapshots, roleNames);
  const recovery = consumerRecoveryPoints.get(consumerRecovery);
  requireEvidence(snapshotInputs ? recovery && recovery.consumerId === consumerId : consumerRecovery === undefined,
    'consumer-recovery-point-required');
  const consumerRecords = recovery ? [...recovery.records] : [];
  signers = pinIdentities(signers, 'private');
  trust = pinIdentities(trust, 'public');
  requireDistinctPurposeKeys(trust, signers);
  const roles = {};
  const offline = new Set(unavailable);
  let fault = null;
  let hold = null;
  let reconciling = false;

  function inject(role, operation, boundary) {
    if (fault?.role !== role || fault.operation !== operation || fault.boundary !== boundary) return;
    const injected = fault;
    fault = null;
    if (injected.failure === 'unavailable') offline.add(role);
    const error = new Error('synthetic-' + injected.failure + ':' + role + ':' + operation + ':' + boundary);
    error.fault = injected;
    throw error;
  }

  function runtime(role) {
    let store;
    if (snapshots) {
      try {
        store = restoreStore(role, immutableData(snapshotInputs[role]), signers, trust, consumerId, consumerRecords);
      } catch (cause) {
        throw new Error('invalid-snapshot:' + role, { cause });
      }
    }
    return {
      store,
      enter(operation) {
        requireEvidence(!offline.has(role), 'role-unavailable:' + role);
        requireEvidence(!hold || reconciling, 'recovery-hold:' + hold);
        inject(role, operation, 'before-request');
      },
      write(target, expected, next, operation) {
        inject(role, operation, 'before-write');
        let recoveryEntry;
        if (role === 'consumer') {
          const ids = Object.keys(next.operations);
          const id = ids.at(-1);
          requireEvidence(ids.length === consumerRecords.length + 1 &&
            !Object.hasOwn(expected.operations, id), 'invalid-consumer-journal-append');
          recoveryEntry = immutableData([id, next.operations[id]]);
        }
        const installed = target.install(expected, next);
        // Append the separately copied outcome before any modeled after-write failure.
        if (recoveryEntry) consumerRecords.push(recoveryEntry);
        inject(role, operation, 'after-write');
        return installed;
      },
    };
  }

  roles.authority = createAuthority(signers, trust, runtime('authority'));
  roles.witness = createWitness(signers['witness-attestation'], trust, runtime('witness'));
  roles.registrar = buildRegistrar(signers, trust, runtime('registrar'));
  roles.consumer = buildConsumer(consumerId, signers['consumer-freshness-challenge'], trust, roles,
    runtime('consumer'));
  hold = snapshots ? historyAgreement(roles) : null;

  return Object.freeze({
    ...roles,
    snapshot: () => Object.fromEntries(roleNames.map(role => [role, roles[role].snapshot()])),
    consumerRecoveryPoint() {
      const point = Object.freeze({});
      consumerRecoveryPoints.set(point, { consumerId, records: Object.freeze([...consumerRecords]) });
      return point;
    },
    hold: () => hold,
    setAvailable(role, available) {
      requireEvidence(roleNames.includes(role), 'unknown-role');
      if (available) offline.delete(role);
      else offline.add(role);
    },
    injectOnce(description) {
      const { role, operation, boundary, failure, expectedDurableState } = description;
      requireEvidence(!fault && roleNames.includes(role) && typeof operation === 'string' &&
        ['before-request', 'before-write', 'after-write'].includes(boundary) &&
        ['crash', 'lost-response', 'unavailable'].includes(failure) &&
        (failure !== 'lost-response' || boundary === 'after-write') &&
        typeof expectedDurableState === 'string', 'invalid-fault');
      fault = Object.freeze({ role, operation, boundary, failure, expectedDurableState });
    },
    reconcile() {
      requireEvidence(['certified-history-pending', 'registrar-freshness-history-pending'].includes(hold),
        'reconciliation-unavailable');
      requireEvidence(['authority', 'witness', 'registrar'].every(role => !offline.has(role)),
        'reconciliation-role-unavailable');
      reconciling = true;
      try {
        for (const bundle of orderedBundles(roles.registrar.snapshot())) {
          const sequence = BigInt(bundle.certificate.message.body.successor.sequence);
          if (BigInt(roles.witness.snapshot().head.sequence) < sequence) {
            roles.witness.attest(bundle);
            roles.witness.reconcile(bundle);
          }
          if (BigInt(roles.authority.snapshot().head.sequence) < sequence) {
            roles.authority.begin(bundle.request);
            roles.authority.publish(bundle);
          }
        }
        for (const answer of missingRegistrarAnswers(roles.consumer.snapshot(), roles.registrar.snapshot())) {
          roles.registrar.retainAnswer(answer);
        }
        hold = historyAgreement(roles);
      } finally {
        reconciling = false;
      }
      return hold;
    },
  });
}
