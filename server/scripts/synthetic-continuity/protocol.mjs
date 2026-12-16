import { createHash, sign, verify } from 'node:crypto';

export const PROTOCOL = 'resolveiq.synthetic.continuity';
export const VERSION = 1;
export const MAX_BYTES = 4096;
export const MAX_DEPTH = 6;

const purposes = Object.freeze({
  enrollment: 'policy-approver',
  activation: 'policy-approver',
  'nonce-issuance': 'authority',
  'report-submission': 'producer',
  revocation: 'policy-approver',
  'witness-proposal': 'authority',
  'witness-attestation': 'witness',
  'registrar-certificate': 'registrar',
  'authority-publication-receipt': 'authority',
  'consumer-freshness-challenge': 'consumer',
  'registrar-freshness-response': 'registrar',
});

const identifier = value => typeof value === 'string' && /^[a-z][a-z0-9-]{0,47}$/.test(value);
export { identifier as isProtocolIdentifier };
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const nonce = value => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);
const counter = value => typeof value === 'string' &&
  /^(0|[1-9][0-9]{0,19})$/.test(value) && BigInt(value) <= 18446744073709551615n;
const positiveCounter = value => counter(value) && value !== '0';
const equals = expected => value => value === expected;
const choice = (...values) => value => values.includes(value);
const purpose = value => typeof value === 'string' && Object.hasOwn(purposes, value);

function reject(reason) {
  throw new Error(reason);
}

function requireRecord(value, fields) {
  if (typeof value !== 'object' || value === null ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    reject('expected-record');
  }
  const keys = Reflect.ownKeys(value);
  if (keys.length !== fields.length || keys.some(key => !fields.includes(key))) {
    reject('unexpected-fields');
  }
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) reject('invalid-field');
  }
}

function validate(value, schema) {
  if (typeof schema === 'function') {
    if (!schema(value)) reject('invalid-field');
    return;
  }
  requireRecord(value, Object.keys(schema));
  for (const [field, rule] of Object.entries(schema)) validate(value[field], rule);
}

const common = {
  enrollmentId: identifier,
  epoch: positiveCounter,
  txId: identifier,
  predecessor: { sequence: counter, digest },
};

const bindings = {
  producerId: identifier,
  sourceSnapshotDigest: digest,
  verifierReleaseDigest: digest,
  runtimeDigest: digest,
  analyzerDependencyGraphDigest: digest,
  metadataReferenceDigest: digest,
};

const approvedKeyIds = {
  enrollment: identifier,
  activation: identifier,
  nonceIssuance: identifier,
  reportSubmission: identifier,
  revocation: identifier,
  witness: identifier,
  registrar: identifier,
};

const enrollmentRef = { enrollmentId: identifier, epoch: positiveCounter };
const head = { sequence: counter, digest };
const transition = { ...common, requestDigest: digest, successor: head, stateDigest: digest };
const challengeRef = { ...enrollmentRef, consumerId: identifier, challenge: nonce };

const schemas = {
  enrollment: {
    ...common,
    initialPolicyDigest: digest,
    bindings,
    approvedKeyIds,
  },
  activation: {
    ...common,
    nextGeneration: positiveCounter,
    policyDigest: digest,
    bindings,
  },
  'nonce-issuance': {
    ...common,
    nonce,
    generation: positiveCounter,
    policyDigest: digest,
    bindings,
  },
  'report-submission': {
    ...common,
    nonce,
    generation: positiveCounter,
    policyDigest: digest,
    bindings,
    producerKeyId: identifier,
    reportDigest: digest,
  },
  'witness-proposal': transition,
  'witness-attestation': { ...transition, proposalDigest: digest },
  'registrar-certificate': { ...transition, attestationDigest: digest },
  'authority-publication-receipt': { ...transition, certificateDigest: digest },
  'consumer-freshness-challenge': { ...challengeRef, checkpoint: head },
  'registrar-freshness-response': { ...challengeRef, challengeDigest: digest, head, stateDigest: digest },
  revocation: {
    ...common,
    target: { kind: choice('producer', 'nonce'), id: value => identifier(value) || nonce(value) },
    reason: choice('synthetic-key-loss', 'synthetic-key-compromise', 'synthetic-request-cancelled'),
  },
};

function validateMessage(message) {
  validate(message, {
    protocol: equals(PROTOCOL), version: equals(VERSION), type: purpose, body: () => true,
  });
  validate(message.body, schemas[message.type]);
  if (message.type === 'enrollment') {
    const ids = Object.values(message.body.approvedKeyIds);
    if (new Set(ids).size !== ids.length) reject('duplicate-key-id');
  }
  if (message.type === 'revocation') {
    const { kind, id } = message.body.target;
    if (!(kind === 'nonce' ? nonce(id) : identifier(id))) reject('invalid-revocation-target');
  }
}

function canonicalText(value) {
  if (typeof value === 'string' || typeof value === 'number') return JSON.stringify(value);
  const members = Object.keys(value).sort().map(key =>
    JSON.stringify(key) + ':' + canonicalText(value[key]));
  return '{' + members.join(',') + '}';
}

/** Validate a version-1 request object and encode its canonical UTF-8 bytes. */
export function encodeCanonical(message) {
  validateMessage(message);
  const bytes = Buffer.from(canonicalText(message), 'utf8');
  if (bytes.length > MAX_BYTES) reject('input-too-large');
  return bytes;
}

// Only records, strings and safe integers are needed by this protocol. JSON.parse is
// used for an isolated, lexed string token. It never constructs a record.
function parseRecordText(source) {
  const stringToken = /"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/y;
  const integerToken = /-?(?:0|[1-9][0-9]*)/y;
  let offset = 0;

  function skipWhitespace() {
    while (offset < source.length && ' \n\r\t'.includes(source[offset])) offset++;
  }

  function consume(character) {
    skipWhitespace();
    if (source[offset] !== character) return false;
    offset++;
    return true;
  }

  function readString() {
    stringToken.lastIndex = offset;
    const match = stringToken.exec(source);
    if (!match) reject('invalid-json');
    offset = stringToken.lastIndex;
    return JSON.parse(match[0]);
  }

  function readRecord(depth) {
    if (depth > MAX_DEPTH) reject('nesting-too-deep');
    if (!consume('{')) reject('invalid-json');
    const record = Object.create(null);
    if (consume('}')) return record;
    do {
      skipWhitespace();
      const key = readString();
      if (Object.hasOwn(record, key)) reject('duplicate-object-key');
      if (!consume(':')) reject('invalid-json');
      record[key] = readValue(depth);
    } while (consume(','));
    if (!consume('}')) reject('invalid-json');
    return record;
  }

  function readValue(depth) {
    skipWhitespace();
    if (source[offset] === '{') return readRecord(depth + 1);
    if (source[offset] === '"') return readString();
    integerToken.lastIndex = offset;
    const match = integerToken.exec(source);
    if (!match) reject('invalid-json');
    offset = integerToken.lastIndex;
    const value = Number(match[0]);
    if (!Number.isSafeInteger(value)) reject('invalid-json');
    return value;
  }

  const value = readRecord(1);
  skipWhitespace();
  if (offset !== source.length) reject('invalid-json');
  return value;
}

/** Accept only canonical UTF-8 request bytes. Returned records have null prototypes. */
export function parseCanonical(input) {
  if (!(input instanceof Uint8Array)) reject('expected-bytes');
  if (input.byteLength > MAX_BYTES) reject('input-too-large');
  const bytes = Buffer.from(input);
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) reject('utf8-bom');
  let source;
  try {
    source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    reject('invalid-utf8');
  }
  const value = parseRecordText(source);
  if (!encodeCanonical(value).equals(bytes)) reject('noncanonical-bytes');
  return value;
}

/** Compute the lowercase SHA-256 digest of bytes, without implicit text conversion. */
export function sha256(bytes) {
  if (!(bytes instanceof Uint8Array)) reject('expected-bytes');
  return createHash('sha256').update(bytes).digest('hex');
}

function signatureInput(type, keyId, canonical) {
  const domain = Buffer.from([PROTOCOL, String(VERSION), type, keyId, ''].join('\0'), 'ascii');
  return Buffer.concat([domain, canonical]);
}

function matchesPurpose(message, expectedType, identity) {
  return purpose(expectedType) && message.type === expectedType &&
    identity?.purpose === expectedType && identity?.role === purposes[expectedType] &&
    identifier(identity.keyId) &&
    (expectedType !== 'report-submission' || message.body.producerKeyId === identity.keyId);
}

// Internal state is made only of protocol strings and plain records. Reuse the
// canonical writer for these digests without treating internal state as a wire message.
export function digestSyntheticRecord(record) {
  return sha256(Buffer.from(canonicalText(record), 'utf8'));
}

/** Sign exact canonical bytes with the key for one explicitly expected request purpose. */
export function signCanonical(input, expectedType, signer) {
  if (!(input instanceof Uint8Array) || input.byteLength > MAX_BYTES) reject('invalid-input');
  const canonical = Buffer.from(input);
  const message = parseCanonical(canonical);
  if (!matchesPurpose(message, expectedType, signer) || signer.privateKey?.type !== 'private' ||
      signer.privateKey.asymmetricKeyType !== 'ed25519') reject('invalid-signer');
  const signature = sign(null, signatureInput(expectedType, signer.keyId, canonical), signer.privateKey);
  return { keyId: signer.keyId, signature: signature.toString('hex') };
}

/** Verify exact bytes against the trust-map entry for the expected purpose. Fails closed. */
export function verifyCanonical(input, expectedType, proof, trust) {
  try {
    if (!(input instanceof Uint8Array) || input.byteLength > MAX_BYTES) return false;
    const canonical = Buffer.from(input);
    const message = parseCanonical(canonical);
    validate(proof, {
      keyId: identifier,
      signature: value => typeof value === 'string' && /^[a-f0-9]{128}$/.test(value),
    });
    if (!Object.hasOwn(trust, expectedType)) return false;
    const identity = trust[expectedType];
    if (!matchesPurpose(message, expectedType, identity) || proof.keyId !== identity.keyId ||
        identity.publicKey?.type !== 'public' || identity.publicKey.asymmetricKeyType !== 'ed25519') {
      return false;
    }
    return verify(null, signatureInput(expectedType, proof.keyId, canonical),
      identity.publicKey, Buffer.from(proof.signature, 'hex'));
  } catch {
    return false;
  }
}
