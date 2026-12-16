import assert from 'node:assert/strict';
import test from 'node:test';
import { createPublicKey } from 'node:crypto';
import { digestSyntheticRecord, encodeCanonical, sha256 } from './protocol.mjs';
import { createSyntheticIdentities, createSyntheticTransitionIdentities } from './fixtures.mjs';
import {
  createConsumer, createRegistrar, createSimulatedStore, createSyntheticSimulation, signMessage,
} from './state.mjs';

const initialPolicyDigest = '1'.repeat(64);
const nextPolicyDigest = '2'.repeat(64);
const nonce = '3'.repeat(32);
const enrollmentId = 'synthetic-demo';
const epoch = '1';
const enrollmentCheckpoint = Object.freeze({
  enrollmentId, epoch, sequence: '1',
  digest: 'f94cd5aca5ea5fb0cd1524073dc985b914531bfaec57894d0344874e6f0d3249',
});
const bindings = Object.freeze({
  producerId: 'synthetic-producer', sourceSnapshotDigest: '1'.repeat(64),
  verifierReleaseDigest: '2'.repeat(64), runtimeDigest: '3'.repeat(64),
  analyzerDependencyGraphDigest: '4'.repeat(64), metadataReferenceDigest: '5'.repeat(64),
});

function harness(options = {}) {
  const requests = createSyntheticIdentities();
  const transitions = createSyntheticTransitionIdentities();
  const signers = { ...requests.signers, ...transitions.signers };
  const trust = { ...requests.trust, ...transitions.trust };
  const simulation = createSyntheticSimulation({ signers, trust, consumerId: 'synthetic-consumer', ...options });
  const { authority, witness, registrar, consumer, snapshot } = simulation;

  function request(type, txId, fields, predecessor = authority.snapshot().head) {
    return signMessage(type, { enrollmentId, epoch, txId, predecessor, ...fields }, signers[type]);
  }

  function enrollment(txId = 'synthetic-enrollment') {
    return request('enrollment', txId, { initialPolicyDigest, bindings, approvedKeyIds: {
      enrollment: trust.enrollment.keyId, activation: trust.activation.keyId,
      nonceIssuance: trust['nonce-issuance'].keyId, reportSubmission: trust['report-submission'].keyId,
      revocation: trust.revocation.keyId, witness: trust['witness-attestation'].keyId,
      registrar: trust['registrar-certificate'].keyId,
    } });
  }

  function publish(message) {
    const proposal = authority.begin(message);
    const attested = { ...proposal, attestation: witness.attest(proposal) };
    const certified = { ...attested, certificate: registrar.certify(attested) };
    witness.reconcile(certified);
    return authority.publish(certified);
  }

  function enroll() {
    const genesis = publish(enrollment());
    consumer.enroll(genesis, enrollmentCheckpoint);
    return genesis;
  }

  function issue(txId = 'synthetic-issuance') {
    return request('nonce-issuance', txId,
      { nonce, generation: '1', policyDigest: initialPolicyDigest, bindings });
  }

  function report(txId = 'synthetic-report') {
    return request('report-submission', txId,
      { nonce, generation: '1', policyDigest: initialPolicyDigest, bindings,
        producerKeyId: trust['report-submission'].keyId, reportDigest: '6'.repeat(64) });
  }

  function activation() {
    return request('activation', 'synthetic-activation',
      { nextGeneration: '2', policyDigest: nextPolicyDigest, bindings });
  }

  function reject(operation, error) {
    const before = snapshot();
    assert.throws(operation, error);
    assert.deepEqual(snapshot(), before);
  }

  function restore(snapshots, { consumerRecovery = simulation.consumerRecoveryPoint(), ...options } = {}) {
    return harness({ ...options, snapshots, consumerRecovery });
  }

  return { ...simulation, signers, trust, request, enrollment, publish, enroll, issue,
    report, activation, reject, restore };
}

function assertOnlyChanged(h, before, role) {
  const { [role]: after, ...others } = h.snapshot();
  const { [role]: previous, ...unaffected } = before;
  assert.notDeepEqual(after, previous);
  assert.deepEqual(others, unaffected);
}

test('independent simulated stores freeze reads, copy snapshots and reject conflicting installation', () => {
  const original = { head: { sequence: '0' } };
  const left = createSimulatedStore(original);
  const right = createSimulatedStore(original);
  const leftBefore = left.read();
  original.head.sequence = '1';
  left.install(leftBefore, original);
  assert.throws(() => { left.read().head.sequence = '2'; }, TypeError);
  left.snapshot().head.sequence = '3';
  assert.throws(() => left.install(leftBefore, original), /store-conflict/);
  assert.equal(left.read().head.sequence, '1');
  assert.equal(right.read().head.sequence, '0');
});

test('genesis changes one store per phase and consumer pins the explicitly supplied checkpoint', () => {
  const h = harness();
  let before = h.snapshot();
  const proposal = h.authority.begin(h.enrollment());
  assertOnlyChanged(h, before, 'authority');
  assert.equal(h.authority.snapshot().head.sequence, '0');
  before = h.snapshot();
  const attested = { ...proposal, attestation: h.witness.attest(proposal) };
  assertOnlyChanged(h, before, 'witness');
  assert.equal(h.witness.snapshot().head.sequence, '0');
  before = h.snapshot();
  const certified = { ...attested, certificate: h.registrar.certify(attested) };
  assertOnlyChanged(h, before, 'registrar');
  assert.equal(h.registrar.snapshot().head.sequence, '1');
  before = h.snapshot();
  h.witness.reconcile(certified);
  assertOnlyChanged(h, before, 'witness');
  before = h.snapshot();
  const publication = h.authority.publish(certified);
  assertOnlyChanged(h, before, 'authority');
  const head = publication.publication.message.body.successor;
  h.reject(() => h.consumer.enroll(publication, { ...head, enrollmentId, epoch: '2' }), /checkpoint-mismatch/);
  before = h.snapshot();
  assert.deepEqual(h.consumer.enroll(publication, { ...head, enrollmentId, epoch }), head);
  assertOnlyChanged(h, before, 'consumer');
  for (const role of Object.values(h.snapshot())) assert.deepEqual(role.head, head);
});

test('activation advances generation and policy across roles before the consumer observes it', () => {
  const h = harness();
  h.enroll();
  const before = h.snapshot();
  const published = h.publish(h.activation());
  assert.deepEqual(h.consumer.snapshot(), before.consumer);
  const afterPublication = h.snapshot();
  for (const role of ['authority', 'witness', 'registrar']) {
    assert.equal(afterPublication[role].state.generation, '2');
    assert.equal(afterPublication[role].state.policyDigest, nextPolicyDigest);
  }
  h.consumer.observe([published]);
  assertOnlyChanged(h, afterPublication, 'consumer');
  assert.deepEqual(h.consumer.snapshot().head, published.publication.message.body.successor);
  h.reject(() => h.authority.begin(h.issue()), /inactive-policy/);
});

test('nonce becomes public only after certification and authority finalization', () => {
  const h = harness();
  h.enroll();
  let before = h.snapshot();
  const proposal = h.authority.begin(h.issue());
  assertOnlyChanged(h, before, 'authority');
  assert.equal(h.authority.snapshot().state.nonces[nonce], undefined);
  h.reject(() => h.authority.publish(proposal), /invalid-signature:witness-attestation/);
  before = h.snapshot();
  const attested = { ...proposal, attestation: h.witness.attest(proposal) };
  assertOnlyChanged(h, before, 'witness');
  h.reject(() => h.authority.publish(attested), /invalid-signature:registrar-certificate/);
  before = h.snapshot();
  const certified = { ...attested, certificate: h.registrar.certify(attested) };
  assertOnlyChanged(h, before, 'registrar');
  assert.equal(h.authority.snapshot().state.nonces[nonce], undefined);
  assert.equal(h.witness.snapshot().state.nonces[nonce], undefined);
  before = h.snapshot();
  const published = h.authority.publish(certified);
  assertOnlyChanged(h, before, 'authority');
  assert.equal(h.authority.snapshot().state.nonces[nonce].status, 'issued');
  assert.ok(published.publication);
  before = h.snapshot();
  h.witness.reconcile(certified);
  assertOnlyChanged(h, before, 'witness');
});

test('report consumes a finalized nonce once and requires the complete chain for the consumer', () => {
  const h = harness();
  h.enroll();
  const issuance = h.publish(h.issue());
  const before = h.snapshot();
  const report = h.publish(h.report());
  assert.deepEqual(h.consumer.snapshot(), before.consumer);
  for (const role of ['authority', 'witness', 'registrar']) {
    assert.equal(h.snapshot()[role].state.nonces[nonce].status, 'consumed');
  }
  h.reject(() => h.authority.begin(h.report('synthetic-replay')), /nonce-unavailable/);
  h.reject(() => h.consumer.observe([report]), /stale-predecessor/);
  for (const part of ['request', 'proposal', 'attestation', 'certificate', 'publication']) {
    h.reject(() => h.consumer.observe([issuance, { ...report, [part]: undefined }]),
      /not-a-request|invalid-signature/);
  }
  const tampered = structuredClone(report);
  tampered.request.message.body.reportDigest = '7'.repeat(64);
  h.reject(() => h.consumer.observe([issuance, tampered]), /invalid-signature:report-submission/);
  const afterPublication = h.snapshot();
  assert.deepEqual(h.consumer.observe([issuance, report]), report.publication.message.body.successor);
  assertOnlyChanged(h, afterPublication, 'consumer');
  h.reject(() => h.consumer.observe([tampered]), /invalid-signature:report-submission/);
});

test('fresh challenge gives current status once; old receipts stay historical after activation', () => {
  const h = harness();
  h.enroll();
  const issuance = h.publish(h.issue());
  const report = h.publish(h.report());
  const preChallenge = h.snapshot();
  const challenge = h.consumer.challenge();
  assertOnlyChanged(h, preChallenge, 'consumer');
  const before = h.snapshot();
  const response = h.registrar.respond(challenge);
  assertOnlyChanged(h, before, 'registrar');
  const beforeClaim = h.snapshot();
  const evidence = { response, publications: [issuance, report], reportTxId: 'synthetic-report' };
  assert.equal(h.consumer.current(evidence), 'current-synthetic');
  assertOnlyChanged(h, beforeClaim, 'consumer');
  let afterClaim = h.snapshot();
  assert.equal(h.consumer.current(evidence), 'historical');
  assert.deepEqual(h.snapshot(), afterClaim);
  const pending = h.consumer.challenge();
  afterClaim = h.snapshot();
  assert.equal(h.consumer.current(evidence), 'historical');
  assert.deepEqual(h.snapshot(), afterClaim);
  const stale = h.registrar.respond(pending);
  const activation = h.publish(h.activation());
  h.reject(() => h.consumer.current({ ...evidence, response: stale, publications: [] }), /head-mismatch/);
  const fresh = h.consumer.challenge();
  const afterActivation = h.snapshot();
  const freshResponse = h.registrar.respond(fresh);
  assertOnlyChanged(h, afterActivation, 'registrar');
  const beforeHistoricalClaim = h.snapshot();
  assert.equal(h.consumer.current({
    response: freshResponse, publications: [activation], reportTxId: 'synthetic-report',
  }), 'historical');
  assertOnlyChanged(h, beforeHistoricalClaim, 'consumer');
});

test('identical completed retries preserve all four stores and exact signed outputs', () => {
  const h = harness();
  h.enroll();
  const request = h.issue();
  const publication = h.publish(request);
  const before = h.snapshot();
  assert.deepEqual(h.authority.begin(request), publication);
  assert.deepEqual(h.witness.attest(publication), publication.attestation);
  assert.deepEqual(h.registrar.certify(publication), publication.certificate);
  assert.deepEqual(h.witness.reconcile(publication), publication.certificate);
  assert.deepEqual(h.authority.publish(publication), publication);
  assert.deepEqual(h.snapshot(), before);
});

test('changed transaction ID and stale predecessor fail without mutating any store', () => {
  const h = harness();
  h.enroll();
  const issuance = h.issue();
  const stale = h.activation();
  h.publish(issuance);
  h.reject(() => h.authority.begin(stale), /stale-predecessor/);
  const changed = h.request('nonce-issuance', 'synthetic-issuance', {
    nonce: '9'.repeat(32), generation: '1', policyDigest: initialPolicyDigest, bindings,
  });
  h.reject(() => h.authority.begin(changed), /transaction-id-conflict/);
});

test('witness and registrar reject wrong-purpose evidence and missing attestations', () => {
  const h = harness();
  const pending = h.authority.begin(h.enrollment());
  const wrongRole = { ...pending.proposal, proof: pending.request.proof };
  h.reject(() => h.witness.attest({ ...pending, proposal: wrongRole }), /invalid-signature:witness-proposal/);
  const wrongPurpose = { ...pending.proposal, message: { ...pending.proposal.message,
    type: 'registrar-certificate' } };
  h.reject(() => h.witness.attest({ ...pending, proposal: wrongPurpose }), /invalid-signature:witness-proposal/);
  h.reject(() => h.registrar.certify(pending), /invalid-signature:witness-attestation/);
  const attestation = h.witness.attest(pending);
  h.reject(() => h.registrar.certify({ ...pending, proposal: wrongRole, attestation }),
    /invalid-signature:witness-proposal/);
  h.reject(() => h.registrar.certify({ ...pending, attestation: { ...attestation, proof: pending.proposal.proof } }),
    /invalid-signature:witness-attestation/);
  const differentPurpose = { ...attestation, message: { ...attestation.message, type: 'witness-proposal' } };
  h.reject(() => h.registrar.certify({ ...pending, attestation: differentPurpose }),
    /invalid-signature:witness-attestation/);
});

test('witness recomputes successor instead of accepting a correctly signed false proposal', () => {
  const h = harness();
  const pending = h.authority.begin(h.enrollment());
  const forged = signMessage('witness-proposal',
    { ...pending.proposal.message.body, stateDigest: '9'.repeat(64) }, h.signers['witness-proposal']);
  h.reject(() => h.witness.attest({ ...pending, proposal: forged }), /incorrect-transition/);
});

test('witness rejects competing pending append and registrar rejects a competing predecessor', () => {
  const h = harness();
  const other = harness();
  const proposal = h.authority.begin(h.enrollment());
  const competing = other.authority.begin(other.enrollment('competing-enrollment'));
  const attestation = h.witness.attest(proposal);
  const snapshot = h.snapshot();
  assert.deepEqual(h.witness.attest(proposal), attestation);
  assert.deepEqual(h.snapshot(), snapshot);
  h.reject(() => h.authority.begin(other.enrollment('competing-enrollment')), /successor-pending/);
  h.reject(() => h.witness.attest(competing), /competing-successor/);
  const simultaneous = { ...competing, attestation: other.witness.attest(competing) };
  h.registrar.certify({ ...proposal, attestation });
  h.reject(() => h.registrar.certify(simultaneous), /stale-predecessor/);
});

test('consumer rejects a valid but conflicting receipt at a retained sequence', () => {
  const h = harness();
  const other = harness();
  h.enroll();
  const conflict = other.publish(other.enrollment('different-enrollment'));
  h.reject(() => h.consumer.observe([conflict]), /stale-predecessor/);
});

test('producer revocation prevents a new report and invalidates current status for earlier reports', () => {
  const h = harness();
  h.enroll();
  const issuance = h.publish(h.issue());
  const reportRequest = h.report();
  const report = h.publish(reportRequest);
  const anotherNonce = 'a'.repeat(32);
  const another = h.publish(h.request('nonce-issuance', 'synthetic-second-issuance', {
    nonce: anotherNonce, generation: '1', policyDigest: initialPolicyDigest, bindings,
  }));
  const revocation = h.publish(h.request('revocation', 'synthetic-revocation', {
    target: { kind: 'producer', id: bindings.producerId }, reason: 'synthetic-key-compromise',
  }));
  const fields = { ...reportRequest.message.body, nonce: anotherNonce,
    txId: 'synthetic-new-report', predecessor: h.authority.snapshot().head };
  const later = signMessage('report-submission', fields, h.signers['report-submission']);
  h.reject(() => h.authority.begin(later), /producer-revoked/);
  const challenge = h.consumer.challenge();
  const beforeResponse = h.snapshot();
  const response = h.registrar.respond(challenge);
  assertOnlyChanged(h, beforeResponse, 'registrar');
  const beforeClaim = h.snapshot();
  assert.equal(h.consumer.current({ response,
    publications: [issuance, report, another, revocation], reportTxId: 'synthetic-report' }), 'historical');
  assertOnlyChanged(h, beforeClaim, 'consumer');
});

test('registrar rejects an independently signed attestation for a false state digest', () => {
  const h = harness();
  const pending = h.authority.begin(h.enrollment());
  const proposal = signMessage('witness-proposal',
    { ...pending.proposal.message.body, stateDigest: '9'.repeat(64) }, h.signers['witness-proposal']);
  const proposalDigest = digestSyntheticRecord({
    messageDigest: sha256(encodeCanonical(proposal.message)), proof: proposal.proof,
  });
  const attestation = signMessage('witness-attestation',
    { ...proposal.message.body, proposalDigest }, h.signers['witness-attestation']);
  h.reject(() => h.registrar.certify({ request: pending.request, proposal, attestation }), /incorrect-transition/);
});

test('registrar rejects altered content under an already certified transaction ID', () => {
  const h = harness();
  const other = harness();
  const initial = h.authority.begin(h.enrollment());
  h.registrar.certify({ ...initial, attestation: h.witness.attest(initial) });
  const changed = other.request('enrollment', 'synthetic-enrollment', {
    ...other.enrollment().message.body, initialPolicyDigest: nextPolicyDigest,
  });
  const proposal = other.authority.begin(changed);
  const attestation = other.witness.attest(proposal);
  h.reject(() => h.registrar.certify({ ...proposal, attestation }), /transaction-id-conflict/);
});

function fault(h, role, operation, boundary, failure, action, changed = false) {
  const before = h.snapshot();
  const expectedDurableState = changed ? 'only ' + role + ' changed' : 'all stores unchanged';
  const description = { role, operation, boundary, failure, expectedDurableState };
  h.injectOnce(description);
  assert.throws(action, error => {
    assert.deepEqual(error.fault, description);
    return true;
  });
  if (changed) assertOnlyChanged(h, before, role);
  else assert.deepEqual(h.snapshot(), before);
}

test('06-07 Authority crash before and after pending write preserves exact transaction', () => {
  for (const boundary of ['before-write', 'after-write']) {
    const h = harness();
    h.enroll();
    const request = h.issue();
    const changed = boundary === 'after-write';
    fault(h, 'authority', 'begin', boundary, 'crash', () => h.authority.begin(request), changed);
    const saved = h.snapshot();
    assert.equal(saved.authority.pending !== null, changed);
    assert.equal(saved.authority.state.nonces[nonce], undefined);
    const restored = h.restore(saved);
    assert.deepEqual(restored.snapshot(), saved);
    const resumed = restored.authority.begin(request);
    if (changed) assert.deepEqual(resumed, saved.authority.pending.bundle);
    assert.equal(restored.publish(request).request.message.body.txId, request.message.body.txId);
  }
});

test('08 Witness crash after append retains its original attestation without certification', () => {
  const h = harness();
  h.enroll();
  const proposal = h.authority.begin(h.issue());
  fault(h, 'witness', 'attest', 'before-write', 'crash', () => h.witness.attest(proposal));
  fault(h, 'witness', 'attest', 'after-write', 'crash', () => h.witness.attest(proposal), true);
  const saved = h.snapshot();
  assert.equal(saved.witness.head.sequence, '1');
  assert.equal(saved.registrar.head.sequence, '1');
  const restored = h.restore(saved);
  assert.deepEqual(restored.witness.attest(proposal), saved.witness.pending.bundle.attestation);
  assert.deepEqual(restored.snapshot(), saved);
  assert.equal(restored.publish(proposal.request).proposal.message.body.successor.sequence, '2');
});

test('09-10 Registrar CAS survives crash and certification alone publishes nothing', () => {
  const h = harness();
  h.enroll();
  const proposal = h.authority.begin(h.issue());
  const attested = { ...proposal, attestation: h.witness.attest(proposal) };
  fault(h, 'registrar', 'certify', 'before-write', 'crash', () => h.registrar.certify(attested));
  fault(h, 'registrar', 'certify', 'after-write', 'crash', () => h.registrar.certify(attested), true);
  const before = h.snapshot();
  const certificate = before.registrar.transactions['synthetic-issuance'].bundle.certificate;
  assert.deepEqual(h.registrar.certify(attested), certificate);
  assert.deepEqual(h.snapshot(), before);
  fault(h, 'authority', 'publish', 'before-write', 'crash',
    () => h.authority.publish({ ...attested, certificate }));
  const restored = h.restore(h.snapshot());
  assert.equal(restored.hold(), 'certified-history-pending');
  assert.equal(restored.authority.snapshot().state.nonces[nonce], undefined);
  assert.equal(restored.authority.snapshot().transactions['synthetic-issuance'], undefined);
  restored.reject(() => restored.authority.begin(proposal.request), /recovery-hold/);
  assert.equal(restored.reconcile(), null);
  assert.deepEqual(restored.authority.begin(proposal.request).certificate, certificate);
  assert.equal(restored.authority.snapshot().state.nonces[nonce].status, 'issued');
});

test('11 lost responses at all four roles return original outcomes without duplicate writes', () => {
  const h = harness();
  h.enroll();
  const issuance = h.publish(h.issue());
  const request = h.report();
  const proposal = h.authority.begin(request);
  fault(h, 'witness', 'attest', 'after-write', 'lost-response', () => h.witness.attest(proposal), true);
  let before = h.snapshot();
  const attestation = h.witness.attest(proposal);
  assert.deepEqual(attestation, before.witness.pending.bundle.attestation);
  assert.deepEqual(h.snapshot(), before);
  const attested = { ...proposal, attestation };
  fault(h, 'registrar', 'certify', 'after-write', 'lost-response', () => h.registrar.certify(attested), true);
  before = h.snapshot();
  const certificate = h.registrar.certify(attested);
  assert.deepEqual(certificate, before.registrar.transactions['synthetic-report'].bundle.certificate);
  assert.deepEqual(h.snapshot(), before);
  const certified = { ...attested, certificate };
  h.witness.reconcile(certified);
  fault(h, 'authority', 'publish', 'after-write', 'lost-response', () => h.authority.publish(certified), true);
  before = h.snapshot();
  const published = h.authority.begin(request);
  assert.deepEqual(published, before.authority.transactions['synthetic-report'].bundle);
  assert.deepEqual(h.snapshot(), before);
  fault(h, 'consumer', 'observe', 'before-write', 'crash', () => h.consumer.observe([issuance, published]));
  fault(h, 'consumer', 'observe', 'after-write', 'lost-response', () => h.consumer.observe([issuance, published]), true);
  const restored = h.restore(h.snapshot());
  before = restored.snapshot();
  assert.deepEqual(restored.consumer.observe([issuance, published]), before.consumer.head);
  assert.deepEqual(restored.snapshot(), before);
  assert.equal(before.authority.state.nonces[nonce].status, 'consumed');
  assert.equal(restored.authority.begin(request).publication.message.body.successor.sequence, '3');
});

test('12-14 asymmetric restores hold until exact reconciliation or block it if Registrar is behind', () => {
  const h = harness();
  h.enroll();
  const older = h.snapshot();
  h.publish(h.issue());
  const full = h.snapshot();
  for (const role of ['authority', 'witness', 'registrar']) {
    const restored = h.restore({ ...full, [role]: older[role] });
    assert.equal(restored.hold(), role === 'registrar' ? 'registrar-behind-retained-evidence' :
      'certified-history-pending');
    restored.reject(() => restored.authority.begin(h.activation()), /recovery-hold/);
    restored.reject(() => restored.consumer.challenge(), /recovery-hold/);
    if (role === 'registrar') {
      restored.reject(() => restored.registrar.certify(full.witness.transactions['synthetic-issuance'].bundle),
        /recovery-hold/);
      restored.reject(() => restored.reconcile(), /reconciliation-unavailable/);
    } else {
      assert.equal(restored.reconcile(), null);
      assert.deepEqual(restored.snapshot(), full);
    }
  }
});

test('15 restored Consumer requires fresh evidence and cannot reuse an answered challenge', () => {
  const h = harness();
  h.enroll();
  const prior = h.snapshot();
  const priorRecovery = h.consumerRecoveryPoint();
  const issued = h.publish(h.issue());
  const receipt = h.publish(h.report());
  const challenge = h.consumer.challenge();
  const response = h.registrar.respond(challenge);
  const pending = h.snapshot();
  const pendingRecovery = h.consumerRecoveryPoint();
  const evidence = { response, publications: [issued, receipt], reportTxId: 'synthetic-report' };
  assert.equal(h.consumer.current(evidence), 'current-synthetic');
  const full = h.snapshot();
  const staleExchange = h.restore(pending, { consumerRecovery: pendingRecovery });
  staleExchange.reject(() => staleExchange.consumer.current(evidence), /no-pending-challenge/);
  const restored = h.restore({ ...full, consumer: prior.consumer }, { consumerRecovery: priorRecovery });
  restored.reject(() => restored.consumer.current(evidence), /no-pending-challenge/);
  const fresh = restored.consumer.challenge();
  assert.notEqual(fresh.message.body.challenge, challenge.message.body.challenge);
  restored.reject(() => restored.consumer.current(evidence), /freshness-mismatch/);
  assert.equal(restored.consumer.current({ ...evidence, response: restored.registrar.respond(fresh) }),
    'current-synthetic');
  assert.equal(restored.consumer.snapshot().head.sequence, '3');
  const after = restored.restore(restored.snapshot());
  after.reject(() => after.consumer.current(evidence), /no-pending-challenge/);
});

test('16-17 unavailable Witness or Registrar withholds publication until exact retry', () => {
  const h = harness();
  h.enroll();
  const request = h.issue();
  const pending = h.authority.begin(request);
  fault(h, 'witness', 'attest', 'before-request', 'unavailable', () => h.witness.attest(pending));
  h.reject(() => h.witness.attest(pending), /role-unavailable:witness/);
  h.setAvailable('witness', true);
  const attested = { ...pending, attestation: h.witness.attest(pending) };
  h.setAvailable('registrar', false);
  h.reject(() => h.registrar.certify(attested), /role-unavailable:registrar/);
  h.setAvailable('registrar', true);
  fault(h, 'registrar', 'certify', 'after-write', 'unavailable', () => h.registrar.certify(attested), true);
  h.reject(() => h.registrar.certify(attested), /role-unavailable:registrar/);
  h.reject(() => h.authority.publish(attested), /invalid-signature:registrar-certificate/);
  assert.equal(h.authority.snapshot().state.nonces[nonce], undefined);
  h.setAvailable('registrar', true);
  assert.equal(h.publish(request).proposal.message.body.successor.sequence, '2');
});

test('19-20 activation and revocation serialize with acceptance in both orders', () => {
  for (const type of ['activation', 'revocation']) {
    for (const reportFirst of [false, true]) {
      const h = harness();
      h.enroll();
      const issuance = h.publish(h.issue());
      const policy = () => type === 'activation' ? h.activation() :
        h.request('revocation', 'synthetic-revocation', {
          target: { kind: 'producer', id: bindings.producerId }, reason: 'synthetic-key-compromise',
        });
      if (reportFirst) {
        const report = h.publish(h.report());
        const change = h.publish(policy());
        const response = h.registrar.respond(h.consumer.challenge());
        assert.equal(h.consumer.current({ response, publications: [issuance, report, change],
          reportTxId: 'synthetic-report' }), 'historical');
        assert.equal(h.authority.snapshot().state.nonces[nonce].status, 'consumed');
      } else {
        h.publish(policy());
        h.reject(() => h.authority.begin(h.report()), /inactive-policy|producer-revoked/);
        assert.equal(h.authority.snapshot().state.nonces[nonce].status, 'issued');
      }
    }
  }
});

test('restore rejects malformed, truncated, reordered, duplicate or conflicting signed history', () => {
  const h = harness();
  h.enroll();
  const issued = h.publish(h.issue());
  h.consumer.observe([issued]);
  const saved = h.snapshot();
  for (const role of Object.keys(saved)) {
    for (const mutate of [
      x => { x.state = null; },
      x => { delete x.transactions['synthetic-enrollment']; },
      x => { x.transactions['duplicate-entry'] = x.transactions['synthetic-enrollment']; },
      x => { x.transactions = Object.fromEntries(Object.entries(x.transactions).reverse()); },
      x => { x.transactions['synthetic-issuance'].bundle.proposal.message.body.predecessor.digest = '7'.repeat(64); },
      x => { x.transactions['synthetic-issuance'].requestDigest = '8'.repeat(64); },
    ]) {
      const broken = structuredClone(saved);
      mutate(broken[role]);
      assert.throws(() => h.restore(broken), new RegExp('invalid-snapshot:' + role));
      assert.deepEqual(h.snapshot(), saved);
    }
  }
  assert.throws(() => h.restore({ ...saved, witness: null }), /invalid-snapshot:witness/);
});

test('snapshot isolation, repeated restore, changed pending request and genesis replay', () => {
  const h = harness();
  const genesis = h.enroll();
  const pending = h.authority.begin(h.issue());
  const saved = h.snapshot();
  const copy = structuredClone(saved);
  const restored = h.restore(copy);
  assert.deepEqual(h.restore(saved).snapshot(), restored.snapshot());
  copy.authority.pending.bundle.request.message.body.nonce = '5'.repeat(32);
  assert.deepEqual(restored.snapshot(), saved);
  assert.throws(() => h.restore(copy), /invalid-snapshot:authority/);
  const changed = restored.request('nonce-issuance', 'synthetic-issuance',
    { nonce: '5'.repeat(32), generation: '1', policyDigest: initialPolicyDigest, bindings });
  restored.reject(() => restored.authority.begin(changed), /transaction-id-conflict/);
  assert.deepEqual(restored.authority.begin(pending.request), pending);
  restored.publish(pending.request);
  assert.deepEqual(restored.authority.begin(genesis.request), genesis);
  restored.reject(() => restored.authority.begin(restored.enrollment('new-genesis')), /already-enrolled/);
});

test('each role can restart unavailable without partially changing retained records', () => {
  const h = harness();
  const genesis = h.enroll();
  const request = h.issue();
  const challenge = h.consumer.challenge();
  const saved = h.snapshot();
  const actions = {
    authority: r => r.authority.begin(request),
    witness: r => r.witness.attest(genesis),
    registrar: r => r.registrar.respond(challenge),
    consumer: r => r.consumer.challenge(),
  };
  for (const [role, action] of Object.entries(actions)) {
    const r = h.restore(saved, { unavailable: [role] });
    assert.deepEqual(r.snapshot(), saved);
    r.reject(() => action(r), new RegExp('role-unavailable:' + role));
  }
});

test('coordinated rollback of all four stores is indistinguishable from the earlier state', () => {
  const h = harness();
  h.enroll();
  const older = h.snapshot();
  const olderRecovery = h.consumerRecoveryPoint();
  const issued = h.publish(h.issue());
  h.consumer.observe([issued]);
  const restored = h.restore(older, { consumerRecovery: olderRecovery });
  assert.equal(restored.hold(), null);
  assert.deepEqual(restored.snapshot(), older);
  assert.notDeepEqual(restored.snapshot(), h.snapshot());
  assert.deepEqual(restored.publish(issued.request), issued);
});

test('conflicting valid pending work blocks recovery of the mixed snapshot set', () => {
  const h = harness();
  const branch = harness();
  h.enroll();
  branch.enroll();
  h.authority.begin(h.issue());
  branch.witness.attest(branch.authority.begin(branch.activation()));
  const restored = h.restore({ ...h.snapshot(), witness: branch.witness.snapshot() });
  assert.equal(restored.hold(), 'history-conflict');
  restored.reject(() => restored.authority.begin(h.issue()), /recovery-hold/);
  restored.reject(() => restored.reconcile(), /reconciliation-unavailable/);
});

test('signed ingress rejects changing getters, inherited fields, symbols and Proxies without executing them', () => {
  const h = harness();
  const request = h.enrollment();
  let calls = 0;
  const alternating = { proof: request.proof, get message() {
    calls++;
    return calls === 1 ? request.message : h.enrollment('alternate').message;
  } };
  const body = { ...request.message.body };
  Object.defineProperty(body, 'txId', { enumerable: true, get() {
    calls++;
    return request.message.body.txId;
  } });
  const nested = { ...request, message: { ...request.message, body } };
  const inherited = Object.create({ message: request.message, proof: request.proof });
  const symbol = { ...request, [Symbol('unsigned')]: 'extra' };
  const proxied = new Proxy(request, {
    get() { calls++; throw new Error('proxy read'); },
    getOwnPropertyDescriptor() { calls++; throw new Error('proxy descriptor'); },
    getPrototypeOf() { calls++; throw new Error('proxy prototype'); },
  });
  const setter = { message: request.message };
  Object.defineProperty(setter, 'proof', { enumerable: true, set(value) { calls++; } });
  for (const input of [alternating, nested, inherited, symbol, proxied, setter,
    { ...request, unsigned: 'extra' }, { ...request, message: { ...request.message, body: [] } }]) {
    h.reject(() => h.authority.begin(input), /expected-|unexpected-/);
  }
  assert.equal(calls, 0);
});

test('the role chain rejects hostile proposals, attestations, certificates, receipts and freshness evidence', () => {
  const h = harness();
  const hostile = payload => ({ ...payload, get message() { assert.fail('getter executed'); } });
  const proposal = h.authority.begin(h.enrollment());
  h.reject(() => h.witness.attest({ ...proposal, proposal: hostile(proposal.proposal) }), /invalid-signature/);
  const attested = { ...proposal, attestation: h.witness.attest(proposal) };
  h.reject(() => h.registrar.certify({ ...attested, attestation: hostile(attested.attestation) }), /invalid-signature/);
  const certified = { ...attested, certificate: h.registrar.certify(attested) };
  h.reject(() => h.authority.publish({ ...certified, certificate: hostile(certified.certificate) }), /invalid-signature/);
  h.reject(() => h.witness.reconcile({ ...certified, certificate: hostile(certified.certificate) }), /invalid-signature/);
  h.witness.reconcile(certified);
  const published = h.authority.publish(certified);
  h.reject(() => h.consumer.enroll({ ...published, publication: hostile(published.publication) },
    enrollmentCheckpoint), /invalid-signature/);
  h.consumer.enroll(published, enrollmentCheckpoint);
  const challenge = h.consumer.challenge();
  h.reject(() => h.registrar.respond(hostile(challenge)), /invalid-signature/);
  const response = h.registrar.respond(challenge);
  h.reject(() => h.consumer.current({ response: hostile(response), publications: [],
    reportTxId: 'synthetic-report' }), /invalid-signature/);
});

test('store rejects nested-write and throwing getters before any writes and detects stale references', () => {
  const scratch = createSimulatedStore({ sequence: '1' });
  const first = scratch.read();
  let getterCalls = 0;
  for (const throwing of [false, true]) {
    assert.throws(() => scratch.install(first, { get sequence() {
      getterCalls++;
      scratch.install(scratch.read(), { sequence: '2' });
      if (throwing) throw new Error('after nested write');
      return '3';
    } }), /expected-data-property/);
    assert.equal(scratch.read(), first);
  }
  assert.equal(getterCalls, 0);
  const second = scratch.install(first, { sequence: '2' });
  assert.throws(() => scratch.install(first, { sequence: '3' }), /store-conflict/);
  assert.equal(scratch.read(), second);
  const h = harness();
  h.enroll();
  h.reject(() => h.authority.begin({ get message() {
    h.authority.begin(h.issue());
    throw new Error('after role write');
  }, proof: h.issue().proof }), /expected-data-property/);
});

test('same-head Registrar response rollback holds until the exact surviving answer is reinstalled', () => {
  const h = harness();
  h.enroll();
  const issuance = h.publish(h.issue());
  const report = h.publish(h.report());
  const challenge = h.consumer.challenge();
  const beforeAnswer = h.snapshot();
  const response = h.registrar.respond(challenge);
  const evidence = { response, publications: [issuance, report], reportTxId: 'synthetic-report' };
  assert.equal(h.consumer.current(evidence), 'current-synthetic');
  const after = h.snapshot();
  const restored = h.restore({ ...after, registrar: beforeAnswer.registrar });
  assert.deepEqual(beforeAnswer.registrar.head, after.registrar.head);
  assert.equal(restored.hold(), 'registrar-freshness-history-pending');
  restored.reject(() => restored.consumer.current(evidence), /recovery-hold/);
  restored.reject(() => restored.consumer.challenge(), /recovery-hold/);
  restored.reject(() => restored.registrar.respond(challenge), /recovery-hold/);
  assert.equal(restored.reconcile(), null);
  assert.deepEqual(restored.snapshot(), after);
  assert.equal(restored.consumer.current(evidence), 'historical');
  assert.deepEqual(restored.snapshot(), after);
});

test('delayed observation retry returns its original checkpoint without rewinding', () => {
  const h = harness();
  h.enroll();
  const issuance = h.publish(h.issue());
  const report = h.publish(h.report());
  const original = h.consumer.observe([issuance], 'observe-issuance');
  const latest = h.consumer.observe([report], 'observe-report');
  assert.notDeepEqual(original, latest);
  const restored = h.restore(h.snapshot());
  const before = restored.snapshot();
  assert.deepEqual(restored.consumer.observe([issuance], 'observe-issuance'), original);
  assert.deepEqual(restored.snapshot(), before);
  restored.reject(() => restored.consumer.observe([report], 'observe-issuance'), /operation-id-conflict/);
});

test('lost current response is recoverable as history without issuing or answering a challenge again', () => {
  const h = harness();
  h.enroll();
  const issuance = h.publish(h.issue());
  const report = h.publish(h.report());
  const challenge = h.consumer.challenge('report-challenge');
  const response = h.registrar.respond(challenge);
  const evidence = { response, publications: [issuance, report], reportTxId: 'synthetic-report',
    operationId: 'current-report' };
  fault(h, 'consumer', 'current', 'after-write', 'lost-response', () => h.consumer.current(evidence), true);
  const restored = h.restore(h.snapshot());
  const before = restored.snapshot();
  assert.equal(restored.consumer.current(evidence), 'historical');
  assert.deepEqual(restored.consumer.historicalOutcome('current-report'), {
    status: 'historical', originalOutcome: 'current-synthetic', head: before.consumer.head,
  });
  assert.deepEqual(restored.consumer.challenge('report-challenge'), challenge);
  assert.deepEqual(restored.snapshot(), before);
  restored.reject(() => restored.consumer.current({ ...evidence, reportTxId: 'other-report' }),
    /operation-id-conflict/);
});

test('roles pin their fixture signer and trust maps when constructed', () => {
  const h = harness();
  const request = h.enrollment();
  const issuance = h.signers['nonce-issuance'];
  for (const purpose of Object.keys(h.trust)) delete h.trust[purpose];
  for (const purpose of Object.keys(h.signers)) delete h.signers[purpose];
  const genesis = h.publish(request);
  h.consumer.enroll(genesis, enrollmentCheckpoint);
  const signed = signMessage('nonce-issuance', { enrollmentId, epoch, txId: 'pinned-issuance',
    predecessor: h.authority.snapshot().head,
    nonce, generation: '1', policyDigest: initialPolicyDigest, bindings }, issuance);
  assert.equal(h.publish(signed).publication.message.body.successor.sequence, '2');
  const challenge = h.consumer.challenge();
  assert.equal(h.registrar.respond(challenge).message.body.head.sequence, '2');
});

test('Consumer enrollment verifies an independent fixed checkpoint and rejects inconsistent references', () => {
  const h = harness();
  const genesis = h.publish(h.enrollment());
  h.reject(() => h.consumer.enroll(genesis, { ...enrollmentCheckpoint, digest: '9'.repeat(64) }),
    /checkpoint-mismatch/);
  h.reject(() => h.consumer.enroll(genesis, { ...enrollmentCheckpoint, sequence: '2' }),
    /checkpoint-mismatch/);
  assert.deepEqual(h.consumer.enroll(genesis, enrollmentCheckpoint), {
    sequence: enrollmentCheckpoint.sequence, digest: enrollmentCheckpoint.digest,
  });
});

test('Consumer normalizes peer evidence and rejects changing wrappers, nested accessors and proxies', () => {
  const h = harness();
  const genesis = h.enroll();
  const issuance = h.publish(h.issue());
  const report = h.publish(h.report());
  const genuine = h.authority.headEvidence();
  let reads = 0;
  let authorityEvidence = genuine;
  let witnessEvidence = h.witness.headEvidence();
  let registrarEvidence = h.registrar.headEvidence();
  const consumer = createConsumer('peer-ingress-audit', h.signers['consumer-freshness-challenge'], h.trust, {
    authority: { headEvidence: () => authorityEvidence },
    witness: { headEvidence: () => witnessEvidence },
    authoritativeRegistrar: h.registrar,
    registrar: {
      headEvidence: () => registrarEvidence,
      answerEvidence: challenge => h.registrar.answerEvidence(challenge),
      hasResponse: challenge => h.registrar.hasResponse(challenge),
    },
  });
  consumer.enroll(genesis, enrollmentCheckpoint);
  const challenge = consumer.challenge();
  const response = h.registrar.respond(challenge);
  const input = { response, publications: [issuance, report], reportTxId: 'synthetic-report' };
  const stores = h.snapshot();
  const checkpoint = consumer.snapshot();
  const changingWrapper = { ...genuine.publication, get message() {
    reads++;
    return reads === 1 ? genuine.publication.message : issuance.publication.message;
  } };
  authorityEvidence = { ...genuine, publication: changingWrapper };
  assert.throws(() => consumer.current(input), /invalid-signature:authority-publication-receipt/);
  authorityEvidence = genuine;
  const witnessBundle = witnessEvidence;
  const body = { ...witnessBundle.attestation.message.body };
  Object.defineProperty(body, 'stateDigest', { enumerable: true, get() {
    reads++;
    return witnessBundle.attestation.message.body.stateDigest;
  } });
  witnessEvidence = { ...witnessBundle, attestation: {
    ...witnessBundle.attestation, message: { ...witnessBundle.attestation.message, body },
  } };
  assert.throws(() => consumer.current(input), /invalid-signature:witness-attestation/);
  witnessEvidence = witnessBundle;
  const registrarBundle = registrarEvidence;
  registrarEvidence = new Proxy(registrarBundle, {
    get() { reads++; throw new Error('proxy read'); },
    getPrototypeOf() { reads++; throw new Error('proxy prototype'); },
    ownKeys() { reads++; throw new Error('proxy keys'); },
  });
  assert.throws(() => consumer.current(input), /expected-plain-record/);
  registrarEvidence = registrarBundle;
  assert.equal(reads, 0);
  assert.deepEqual(h.snapshot(), stores);
  assert.deepEqual(consumer.snapshot(), checkpoint);
  assert.equal(consumer.current(input), 'current-synthetic');
});

test('Consumer restore rejects unsigned archive fields and a changed transaction index at the same head', () => {
  const h = harness();
  h.enroll();
  const issued = h.publish(h.issue());
  h.consumer.observe([issued]);
  const saved = h.snapshot();
  for (const tamper of [
    transactions => { transactions['synthetic-issuance'].bundle.unsigned = 'extra'; },
    transactions => { transactions['synthetic-issuance'].bundle.publication.unsigned = 'extra'; },
    transactions => {
      transactions['aliased-issuance'] = transactions['synthetic-issuance'];
      delete transactions['synthetic-issuance'];
    },
    transactions => { transactions['synthetic-issuance'].requestDigest = 'f'.repeat(64); },
  ]) {
    const copy = structuredClone(saved);
    tamper(copy.consumer.transactions);
    assert.deepEqual(copy.consumer.head, saved.consumer.head);
    assert.throws(() => h.restore(copy), /invalid-snapshot:consumer/);
    assert.deepEqual(h.snapshot(), saved);
  }
  assert.deepEqual(h.restore(saved).snapshot(), saved);
});

test('Consumer restore binds the original operation IDs to their records and preserves delayed outcomes', () => {
  const h = harness();
  h.enroll();
  const issued = h.publish(h.issue());
  const first = h.consumer.observe([issued], 'first-checkpoint');
  const report = h.publish(h.report());
  const latest = h.consumer.observe([report], 'latest-checkpoint');
  const saved = h.snapshot();
  assert.notDeepEqual(first, latest);
  for (const tamper of [
    records => {
      records['explicit:renamed'] = records['explicit:first-checkpoint'];
      delete records['explicit:first-checkpoint'];
    },
    records => { records['explicit:latest-checkpoint'].operationId = 'first-checkpoint'; },
    records => { records['explicit:latest-checkpoint'].operationId = 'other-checkpoint'; },
    records => { records['explicit:latest-checkpoint'].kind = 'challenge'; },
  ]) {
    const copy = structuredClone(saved);
    tamper(copy.consumer.operations);
    assert.throws(() => h.restore(copy), /invalid-snapshot:consumer/);
  }
  const restored = h.restore(saved);
  assert.deepEqual(restored.consumer.observe([issued], 'first-checkpoint'), first);
  assert.deepEqual(restored.consumer.observe([report], 'latest-checkpoint'), latest);
  assert.deepEqual(restored.snapshot(), saved);
  restored.reject(() => restored.consumer.observe([report], 'first-checkpoint'), /operation-id-conflict/);
});

test('a recreated challenge cannot use an old answer absent from the live Registrar', () => {
  const h = harness();
  h.enroll();
  const issued = h.publish(h.issue());
  const report = h.publish(h.report());
  h.consumer.observe([issued, report]);
  const beforeExchange = h.snapshot();
  const beforeExchangeRecovery = h.consumerRecoveryPoint();
  const original = h.consumer.challenge();
  const oldAnswer = h.registrar.respond(original);
  const archived = h.snapshot();
  const restored = h.restore({ ...archived, consumer: beforeExchange.consumer, registrar: beforeExchange.registrar },
    { consumerRecovery: beforeExchangeRecovery });
  assert.equal(restored.hold(), null);
  assert.deepEqual(restored.registrar.snapshot().head, archived.registrar.head);
  const recreated = restored.consumer.challenge();
  assert.deepEqual(recreated, original);
  const input = { response: oldAnswer, publications: [], reportTxId: 'synthetic-report' };
  restored.reject(() => restored.consumer.current(input), /registrar-answer-missing/);

  const liveResponse = restored.registrar.respond(recreated);
  assert.deepEqual(liveResponse, oldAnswer);
  const withAnswer = restored.snapshot();
  assert.deepEqual(restored.registrar.respond(recreated), liveResponse);
  assert.deepEqual(restored.snapshot(), withAnswer);
  assert.equal(restored.consumer.current({ ...input, response: liveResponse }), 'current-synthetic');
  const after = restored.snapshot();
  assert.equal(restored.consumer.current(input), 'historical');
  assert.deepEqual(restored.snapshot(), after);
});

test('Consumer rejects live Registrar evidence with different challenge or response contents', () => {
  const h = harness();
  const genesis = h.enroll();
  const issued = h.publish(h.issue());
  const report = h.publish(h.report());
  let retained;
  const consumer = createConsumer('registrar-agreement-audit', h.signers['consumer-freshness-challenge'], h.trust, {
    authority: h.authority, witness: h.witness,
    authoritativeRegistrar: h.registrar,
    registrar: { ...h.registrar, answerEvidence: () => retained },
  });
  consumer.enroll(genesis, enrollmentCheckpoint);
  const challenge = consumer.challenge();
  const response = h.registrar.respond(challenge);
  const input = { response, publications: [issued, report], reportTxId: 'synthetic-report' };
  const checkpoint = consumer.snapshot();
  const alteredChallenge = signMessage('consumer-freshness-challenge', {
    ...challenge.message.body, challenge: 'a'.repeat(32),
  }, h.signers['consumer-freshness-challenge']);
  const alteredResponse = signMessage('registrar-freshness-response', {
    ...response.message.body, stateDigest: 'a'.repeat(64),
  }, h.signers['registrar-freshness-response']);
  for (const answer of [{ challenge: alteredChallenge, response }, { challenge, response: alteredResponse }]) {
    retained = answer;
    assert.throws(() => consumer.current(input), /registrar-answer-mismatch/);
    assert.deepEqual(consumer.snapshot(), checkpoint);
  }
  retained = h.registrar.answerEvidence(challenge);
  assert.equal(consumer.current(input), 'current-synthetic');
});

test('configuration rejects shared Ed25519 material across purposes despite distinct IDs and roles', () => {
  const h = harness();
  const authorityPurpose = 'witness-proposal';
  const registrarPurpose = 'registrar-certificate';
  const privateKey = h.signers[authorityPurpose].privateKey;
  const publicKey = createPublicKey(privateKey);
  const registrarSigner = h.signers[registrarPurpose];
  const registrarTrust = h.trust[registrarPurpose];
  assert.notEqual(h.trust[authorityPurpose].keyId, registrarTrust.keyId);
  assert.notEqual(h.trust[authorityPurpose].role, registrarTrust.role);
  assert.notEqual(publicKey, h.trust[authorityPurpose].publicKey);
  assert.throws(() => harness({ signers: { ...h.signers,
    [registrarPurpose]: { ...registrarSigner, privateKey } } }), /signing-key-purpose-reuse/);
  assert.throws(() => harness({ trust: { ...h.trust,
    [registrarPurpose]: { ...registrarTrust, publicKey } } }), /signing-key-purpose-reuse/);
  assert.equal(h.enroll().publication.message.body.successor.sequence, '1');
});

test('historical freshness lookup returns only retained current operations', () => {
  const h = harness();
  const genesis = h.publish(h.enrollment());
  h.consumer.enroll(genesis, enrollmentCheckpoint, 'enrollment-outcome');
  const issued = h.publish(h.issue());
  const report = h.publish(h.report());
  h.consumer.observe([issued, report], 'observation-outcome');
  const challenge = h.consumer.challenge('challenge-outcome');
  const response = h.registrar.respond(challenge);
  const input = { response, publications: [], reportTxId: 'synthetic-report', operationId: 'current-outcome' };
  assert.equal(h.consumer.current(input), 'current-synthetic');
  const restored = h.restore(h.snapshot());
  const before = restored.snapshot();
  for (const id of ['enrollment-outcome', 'observation-outcome', 'challenge-outcome', 'missing-outcome']) {
    assert.equal(restored.consumer.historicalOutcome(id), null);
  }
  assert.equal(restored.consumer.historicalOutcome('current-outcome').originalOutcome, 'current-synthetic');
  assert.equal(restored.consumer.current(input), 'historical');
  assert.deepEqual(restored.snapshot(), before);
});

test('independent Consumer recovery rejects an omitted same-head operation and preserves its original ID', () => {
  const h = harness();
  h.enroll();
  const issued = h.publish(h.issue());
  h.consumer.observe([issued], 'first-observation');
  const olderPoint = h.consumerRecoveryPoint();
  const sameHead = h.consumer.observe([issued], 'repeated-observation');
  const report = h.publish(h.report());
  const laterHead = h.consumer.observe([report], 'later-observation');
  const saved = h.snapshot();
  const recovery = h.consumerRecoveryPoint();

  const truncated = structuredClone(saved);
  delete truncated.consumer.operations['explicit:repeated-observation'];
  assert.deepEqual(truncated.consumer.head, saved.consumer.head);
  assert.deepEqual(truncated.consumer.transactions, saved.consumer.transactions);
  assert.throws(() => h.restore(truncated), error => error.cause?.message === 'consumer-recovery-record-mismatch');

  const reordered = structuredClone(saved);
  const observations = Object.entries(reordered.consumer.operations);
  [observations[1], observations[2]] = [observations[2], observations[1]];
  reordered.consumer.operations = Object.fromEntries(observations);
  assert.throws(() => h.restore(reordered), error => error.cause?.message === 'consumer-recovery-record-mismatch');
  assert.throws(() => h.restore(saved, { consumerRecovery: olderPoint }),
    error => error.cause?.message === 'consumer-recovery-record-mismatch');
  assert.throws(() => h.restore(saved, { consumerRecovery: structuredClone(recovery) }),
    /consumer-recovery-point-required/);
  assert.throws(() => harness({ snapshots: saved }), /consumer-recovery-point-required/);

  const restored = h.restore(saved, { consumerRecovery: recovery });
  assert.deepEqual(restored.consumer.observe([issued], 'repeated-observation'), sameHead);
  assert.deepEqual(restored.consumer.snapshot().head, laterHead);
  restored.reject(() => restored.consumer.observe([report], 'repeated-observation'), /operation-id-conflict/);
  assert.deepEqual(restored.snapshot(), saved);
  assert.deepEqual(h.snapshot(), saved);
});

test('an injected activation or revocation cannot make a genuine old answer current', () => {
  for (const type of ['activation', 'revocation']) {
    const h = harness();
    const genesis = h.enroll();
    const issued = h.publish(h.issue());
    const report = h.publish(h.report());
    let changed = null;
    let intervene = true;
    const consumer = createConsumer('freshness-race-consumer', h.signers['consumer-freshness-challenge'], h.trust, {
      authority: h.authority,
      witness: h.witness,
      authoritativeRegistrar: h.registrar,
      registrar: {
        headEvidence: h.registrar.headEvidence,
        answerEvidence(challenge) {
          if (intervene) {
            intervene = false;
            changed = h.publish(type === 'activation' ? h.activation() :
              h.request('revocation', 'synthetic-revocation', {
                target: { kind: 'producer', id: bindings.producerId }, reason: 'synthetic-key-compromise',
              }));
          }
          return h.registrar.answerEvidence(challenge);
        },
      },
    });
    consumer.enroll(genesis, enrollmentCheckpoint);
    const challenge = consumer.challenge();
    const response = h.registrar.respond(challenge);
    const oldAnswer = h.registrar.answerEvidence(challenge);
    const before = consumer.snapshot();
    const request = { response, publications: [issued, report], reportTxId: 'synthetic-report' };
    assert.throws(() => consumer.current(request), /registrar-head-mismatch/);
    assert.deepEqual(consumer.snapshot(), before);
    assert.deepEqual(h.registrar.answerEvidence(challenge), oldAnswer);
    assert.notDeepEqual(h.registrar.snapshot().head, response.message.body.head);
    assert.deepEqual(h.authority.snapshot().head, h.registrar.snapshot().head);

    const fresh = consumer.challenge();
    const historical = { ...request, response: h.registrar.respond(fresh),
      publications: [issued, report, changed] };
    assert.equal(consumer.current(historical), 'historical');
    const after = consumer.snapshot();
    const peers = h.snapshot();
    assert.equal(consumer.current(historical), 'historical');
    assert.deepEqual(consumer.snapshot(), after);
    assert.deepEqual(h.snapshot(), peers);
  }
});

test('Registrar hints cannot substitute for a missing or inconsistent authoritative observation', () => {
  const h = harness();
  const older = harness();
  const genesis = h.enroll();
  older.enroll();
  const issued = h.publish(h.issue());
  const report = h.publish(h.report());
  const adapter = { ...h.registrar };
  const signer = h.signers['consumer-freshness-challenge'];
  assert.throws(() => createConsumer('unbound-consumer', signer, h.trust,
    { authority: h.authority, witness: h.witness, registrar: adapter }), /authoritative-registrar-required/);
  for (const [trusted, reason] of [[harness().registrar, /missing-head-evidence/],
    [older.registrar, /registrar-head-mismatch/]]) {
    const consumer = createConsumer('inconsistent-anchor-consumer', signer, h.trust, {
      authority: h.authority, witness: h.witness, registrar: adapter, authoritativeRegistrar: trusted,
    });
    consumer.enroll(genesis, enrollmentCheckpoint);
    const response = h.registrar.respond(consumer.challenge());
    const before = consumer.snapshot();
    const registrarBefore = trusted.snapshot();
    assert.throws(() => consumer.current({ response, publications: [issued, report],
      reportTxId: 'synthetic-report' }), reason);
    assert.deepEqual(consumer.snapshot(), before);
    assert.deepEqual(trusted.snapshot(), registrarBefore);
  }
});

test('public factories reject preloaded stores while validated restore retains freshness history', () => {
  const h = harness();
  h.enroll();
  const issued = h.publish(h.issue());
  const report = h.publish(h.report());
  const challenge = h.consumer.challenge();
  const response = h.registrar.respond(challenge);
  const evidence = { response, publications: [issued, report], reportTxId: 'synthetic-report',
    operationId: 'current-outcome' };
  assert.equal(h.consumer.current(evidence), 'current-synthetic');
  const saved = h.snapshot();
  for (const tamper of [
    record => { record.operations['explicit:current-outcome'].outcome = 'fabricated'; },
    record => { delete record.freshness[record.challengeCounter].challenge; },
    record => { record.freshness[record.challengeCounter].response.proof.signature = '0'.repeat(128); },
  ]) {
    const candidate = structuredClone(saved.consumer);
    tamper(candidate);
    const store = createSimulatedStore(candidate);
    const runtime = { store, enter() { assert.fail('untrusted runtime executed'); },
      write() { assert.fail('untrusted store was written'); } };
    assert.throws(() => createConsumer('synthetic-consumer', h.signers['consumer-freshness-challenge'],
      h.trust, { authority: h.authority, witness: h.witness, registrar: h.registrar }, runtime),
    /external-runtime-not-supported/);
    assert.throws(() => createRegistrar(h.signers, h.trust, runtime), /external-runtime-not-supported/);
    assert.deepEqual(store.snapshot(), candidate);
    assert.deepEqual(h.snapshot(), saved);
    assert.throws(() => h.restore({ ...saved, consumer: candidate }), /invalid-snapshot:consumer/);
  }
  const restored = h.restore(saved);
  assert.equal(restored.consumer.historicalOutcome('current-outcome').originalOutcome, 'current-synthetic');
  assert.equal(restored.consumer.current(evidence), 'historical');
  assert.deepEqual(restored.snapshot(), saved);
});

test('Consumer constructors reject getter and Proxy identities without executing callbacks or writing stores', () => {
  const h = harness();
  h.enroll();
  const before = h.snapshot();
  const recoveryPoint = h.consumerRecoveryPoint();
  const issuance = h.issue();
  let callbacks = 0;
  function tryWrite() {
    callbacks++;
    h.authority.begin(issuance);
    return 'synthetic-consumer';
  }
  const getterIdentity = { get name() { return tryWrite(); } };
  const proxyIdentity = new Proxy({}, {
    get: tryWrite,
    ownKeys() { tryWrite(); return []; },
    getOwnPropertyDescriptor() { tryWrite(); return undefined; },
    getPrototypeOf() { tryWrite(); return Object.prototype; },
  });
  const peers = { get authority() { tryWrite(); return h.authority; }, registrar: h.registrar };
  const signer = h.signers['consumer-freshness-challenge'];

  for (const consumerId of [getterIdentity, proxyIdentity, new String('synthetic-consumer'),
    undefined, null, 1, Symbol('consumer'), '', '1consumer', 'Consumer', 'a'.repeat(49), 'a\n']) {
    assert.throws(() => createConsumer(consumerId, signer, h.trust, peers), /invalid-consumer-id/);
    assert.throws(() => createSyntheticSimulation({
      consumerId, get signers() { tryWrite(); return h.signers; }, trust: h.trust,
    }), /invalid-consumer-id/);
  }
  assert.throws(() => createSyntheticSimulation({
    signers: h.signers, trust: h.trust, get consumerId() { return tryWrite(); },
  }), /invalid-consumer-id/);
  const optionsProxy = new Proxy({ consumerId: 'synthetic-consumer' }, {
    get: tryWrite,
    ownKeys() { tryWrite(); return []; },
    getPrototypeOf() { tryWrite(); return Object.prototype; },
  });
  assert.throws(() => createSyntheticSimulation(optionsProxy), /expected-plain-record/);
  assert.equal(callbacks, 0);
  assert.deepEqual(h.snapshot(), before);
  assert.deepEqual(h.restore(h.snapshot(), { consumerRecovery: recoveryPoint }).snapshot(), before);
});
