import assert from 'node:assert/strict';
import test from 'node:test';
import { createPublicKey, sign } from 'node:crypto';
import { createSyntheticIdentities } from './fixtures.mjs';
import {
  encodeCanonical, MAX_BYTES, MAX_DEPTH, parseCanonical, PROTOCOL, sha256,
  signCanonical, verifyCanonical, VERSION,
} from './protocol.mjs';

const { signers, trust } = createSyntheticIdentities();
const policyDigest = '1'.repeat(64);
const nonce = '3'.repeat(32);
const common = {
  enrollmentId: 'synthetic-demo', epoch: '1', txId: 'synthetic-transaction',
  predecessor: { sequence: '0', digest: '0'.repeat(64) },
};
const bindings = {
  producerId: 'synthetic-producer',
  sourceSnapshotDigest: '1'.repeat(64),
  verifierReleaseDigest: '2'.repeat(64),
  runtimeDigest: '3'.repeat(64),
  analyzerDependencyGraphDigest: '4'.repeat(64),
  metadataReferenceDigest: '5'.repeat(64),
};
const bodies = {
  enrollment: {
    initialPolicyDigest: policyDigest, bindings,
    approvedKeyIds: {
      enrollment: trust.enrollment.keyId,
      activation: trust.activation.keyId,
      nonceIssuance: trust['nonce-issuance'].keyId,
      reportSubmission: trust['report-submission'].keyId,
      revocation: trust.revocation.keyId,
      witness: trust['witness-proposal'].keyId,
      registrar: trust['registrar-certification'].keyId,
    },
  },
  activation: { nextGeneration: '2', policyDigest, bindings },
  'nonce-issuance': { nonce, generation: '1', policyDigest, bindings },
  'report-submission': {
    nonce, generation: '1', policyDigest, bindings,
    producerKeyId: trust['report-submission'].keyId, reportDigest: '6'.repeat(64),
  },
  revocation: { target: { kind: 'producer', id: bindings.producerId }, reason: 'synthetic-key-loss' },
};

function request(type = 'activation') {
  return structuredClone({ protocol: PROTOCOL, version: VERSION, type,
    body: { ...common, ...bodies[type] } });
}

for (const type of Object.keys(bodies)) {
  test(type + ' round trips and verifies for its approved purpose', () => {
    const message = request(type);
    const bytes = encodeCanonical(message);
    assert.deepEqual(encodeCanonical(parseCanonical(bytes)), bytes);
    assert.deepEqual(JSON.parse(bytes), message);
    const proof = signCanonical(bytes, type, signers[type]);
    assert.equal(verifyCanonical(bytes, type, proof, trust), true);
  });
}

test('rejects unsupported version and type, non-records and wrong field types', () => {
  for (const message of [
    null, [], { ...request(), version: 2 }, { ...request(), version: '1' },
    { ...request(), protocol: 'other' }, { ...request(), type: '__proto__' },
    { ...request(), body: [] }, { ...request(), body: { ...request().body, epoch: 1 } },
  ]) assert.throws(() => encodeCanonical(message));
});

test('rejects an unknown or missing field at every record level of every schema', () => {
  function check(record, checkMessage) {
    for (const field of Object.keys(record)) {
      const missing = { ...record };
      delete missing[field];
      assert.throws(() => checkMessage(missing), /unexpected-fields/);
      if (typeof record[field] === 'object') {
        check(record[field], changed => checkMessage({ ...record, [field]: changed }));
      }
    }
    assert.throws(() => checkMessage({ ...record, extra: 'unknown' }), /unexpected-fields/);
  }
  for (const type of Object.keys(bodies)) {
    check(request(type), message => parseCanonical(Buffer.from(JSON.stringify(message))));
  }
});

test('rejects duplicate keys in the root and nested records before schema validation', () => {
  const bytes = encodeCanonical(request());
  for (const input of [
    '{"version":1,' + bytes.toString().slice(1),
    bytes.toString().replace('"epoch":"1"', '"epoch":"1","epoch":"2"'),
    bytes.toString().replace('"digest":', '"digest":"obsolete","\\u0064igest":'),
    '{"__proto__":"one","__proto__":"two"}',
  ]) assert.throws(() => parseCanonical(Buffer.from(input)), /duplicate-object-key/);
});

test('rejects invalid UTF-8 and a UTF-8 BOM explicitly', () => {
  const bytes = encodeCanonical(request());
  const invalid = Buffer.from(bytes);
  invalid[invalid.indexOf('synthetic-demo')] = 0xff;
  assert.throws(() => parseCanonical(invalid), /invalid-utf8/);
  assert.throws(() => parseCanonical(Buffer.concat([Buffer.from('efbbbf', 'hex'), bytes])), /utf8-bom/);
});

test('rejects noncanonical whitespace, key ordering and string escapes', () => {
  const message = request();
  const bytes = encodeCanonical(message);
  for (const input of [' ' + bytes.toString(), bytes.toString() + '\n', JSON.stringify(message),
    bytes.toString().replace('synthetic-demo', '\\u0073ynthetic-demo'),
    bytes.toString().replace('"epoch":', '"epoch": '),
  ]) assert.throws(() => parseCanonical(Buffer.from(input)), /noncanonical-bytes/);
});

test('rejects invalid, oversized or wrong-case identifiers and digests', () => {
  for (const value of ['Synthetic-demo', 'synthetic.demo', 'a'.repeat(49), 'a\n', '']) {
    const message = request();
    message.body.enrollmentId = value;
    assert.throws(() => encodeCanonical(message), /invalid-field/);
  }
  for (const value of ['F'.repeat(64), 'g'.repeat(64), 'a'.repeat(63), 'a'.repeat(64) + '\n']) {
    const message = request();
    message.body.bindings.sourceSnapshotDigest = value;
    assert.throws(() => encodeCanonical(message), /invalid-field/);
  }
  const issuance = request('nonce-issuance');
  issuance.body.nonce = 'A'.repeat(32);
  assert.throws(() => encodeCanonical(issuance), /invalid-field/);
});

test('enforces unsigned decimal counter encoding and uint64 boundaries', () => {
  for (const value of ['00', '01', '+1', '-1', '1.0', '1e1', ' 1', '1\n',
    '18446744073709551616', '0', 1, 1.5]) {
    const message = request();
    message.body.epoch = value;
    assert.throws(() => encodeCanonical(message), /invalid-field/);
  }
  const message = request();
  message.body.epoch = '18446744073709551615';
  assert.equal(parseCanonical(encodeCanonical(message)).body.epoch, message.body.epoch);
  const floatingVersion = encodeCanonical(message).toString().replace('"version":1', '"version":1.0');
  assert.throws(() => parseCanonical(Buffer.from(floatingVersion)), /invalid-json/);
});

test('bounds total input bytes and object nesting and rejects malformed JSON', () => {
  assert.throws(() => parseCanonical(Buffer.alloc(MAX_BYTES + 1)), /input-too-large/);
  const deep = '{"x":'.repeat(MAX_DEPTH + 1) + '"v"' + '}'.repeat(MAX_DEPTH + 1);
  assert.throws(() => parseCanonical(Buffer.from(deep)), /nesting-too-deep/);
  for (const input of ['{"x":true}', '{"x":[]}', '{"x":"\\z"}', '{"x":1,}', '{}{}', '{']) {
    assert.throws(() => parseCanonical(Buffer.from(input)), /invalid-json/);
  }
});

test('enforces closed revocation enums and kind-specific target IDs', () => {
  const message = request('revocation');
  message.body.target = { kind: 'nonce', id: nonce };
  assert.equal(parseCanonical(encodeCanonical(message)).body.target.id, nonce);
  message.body.target.id = 'synthetic-producer';
  assert.throws(() => encodeCanonical(message), /invalid-revocation-target/);
  message.body.target.kind = 'all';
  assert.throws(() => encodeCanonical(message), /invalid-field/);
  message.body.target = { kind: 'producer', id: bindings.producerId };
  message.body.reason = 'anything';
  assert.throws(() => encodeCanonical(message), /invalid-field/);
});

test('rejects enrollment key ID reuse and report signer ID disagreement', () => {
  const enrollment = request('enrollment');
  enrollment.body.approvedKeyIds.witness = enrollment.body.approvedKeyIds.registrar;
  assert.throws(() => encodeCanonical(enrollment), /duplicate-key-id/);
  const report = request('report-submission');
  report.body.producerKeyId = trust.activation.keyId;
  assert.throws(() => signCanonical(encodeCanonical(report), report.type, signers[report.type]),
    /invalid-signer/);
});

test('hashes byte-identical canonical requests identically regardless of input field insertion order', () => {
  const message = request();
  const reversed = Object.fromEntries(Object.entries(message).reverse());
  assert.deepEqual(encodeCanonical(message), encodeCanonical(reversed));
  assert.equal(sha256(encodeCanonical(message)), sha256(encodeCanonical(reversed)));
  assert.equal(sha256(Buffer.from('abc')),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.throws(() => sha256('abc'), /expected-bytes/);
});

test('rejects wrong-role, wrong-purpose and changed-body signatures', () => {
  const original = encodeCanonical(request());
  const proof = signCanonical(original, 'activation', signers.activation);
  assert.throws(() => signCanonical(original, 'activation', signers['nonce-issuance']), /invalid-signer/);
  assert.throws(() => signCanonical(original, 'activation', signers.enrollment), /invalid-signer/);
  assert.equal(verifyCanonical(original, 'enrollment', proof, trust), false);
  assert.equal(verifyCanonical(original, 'activation', proof, {
    ...trust, activation: { ...trust.activation, role: 'producer' },
  }), false);
  const changed = request();
  changed.body.nextGeneration = '3';
  assert.equal(verifyCanonical(encodeCanonical(changed), 'activation', proof, trust), false);
});

test('cryptographic domain rejects raw, wrong-version and wrong-purpose signatures with the right key', () => {
  const bytes = encodeCanonical(request());
  const identity = signers.activation;
  for (const input of [
    bytes,
    Buffer.concat([Buffer.from([PROTOCOL, '2', 'activation', identity.keyId, ''].join('\0')), bytes]),
    Buffer.concat([Buffer.from([PROTOCOL, '1', 'enrollment', identity.keyId, ''].join('\0')), bytes]),
  ]) {
    const proof = { keyId: identity.keyId,
      signature: sign(null, input, identity.privateKey).toString('hex') };
    assert.equal(verifyCanonical(bytes, 'activation', proof, trust), false);
  }
});

test('rejects malformed signatures, unknown key IDs and substituted public keys', () => {
  const bytes = encodeCanonical(request());
  const proof = signCanonical(bytes, 'activation', signers.activation);
  for (const input of [null, { ...proof, signature: 'a'.repeat(127) },
    { ...proof, signature: 'G'.repeat(128) }, { ...proof, signature: '0'.repeat(128) },
    { ...proof, keyId: 'unlisted-test-key' }, { ...proof, extra: true },
  ]) assert.equal(verifyCanonical(bytes, 'activation', input, trust), false);
  assert.equal(verifyCanonical(bytes, 'activation', proof, Object.create(null)), false);
  assert.equal(verifyCanonical(bytes, 'activation', proof, {
    ...trust, activation: { ...trust.activation, publicKey: createPublicKey(signers.enrollment.privateKey) },
  }), false);
});

test('fixture derivation yields seven distinct keys and stable canonical bytes and signatures', () => {
  const fresh = createSyntheticIdentities();
  const publicKeys = [];
  for (const key of Object.keys(fresh.trust)) {
    const previous = trust[key];
    const current = fresh.trust[key];
    const encoded = current.publicKey.export({ format: 'der', type: 'spki' });
    assert.equal(current.keyId, previous.keyId);
    assert.equal(current.role, previous.role);
    assert.deepEqual(encoded, previous.publicKey.export({ format: 'der', type: 'spki' }));
    publicKeys.push(sha256(encoded));
  }
  assert.equal(new Set(Object.values(fresh.trust).map(key => key.keyId)).size, 7);
  assert.equal(new Set(publicKeys).size, 7);
  const bytes = encodeCanonical(request());
  assert.deepEqual(bytes, encodeCanonical(request()));
  assert.deepEqual(signCanonical(bytes, 'activation', fresh.signers.activation),
    signCanonical(bytes, 'activation', signers.activation));
});
