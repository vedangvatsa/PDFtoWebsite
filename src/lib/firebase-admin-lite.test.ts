import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, createVerify } from 'node:crypto';
import {
  createFirebaseCustomToken,
  generateLinkToken,
  generateNumericOtp,
  sha256Hex,
  timingSafeEqualStr,
} from './firebase-admin-lite';

describe('firebase-admin-lite', () => {
  it('generates numeric OTPs and URL-safe link tokens of expected format', () => {
    const otp = generateNumericOtp(8);
    assert.match(otp, /^\d{8}$/);
    const link = generateLinkToken();
    assert.ok(link.length >= 42);
    assert.match(link, /^[A-Za-z0-9_-]+$/);
  });

  it('hashes consistently and compares strings in constant time', async () => {
    const h1 = await sha256Hex('salt:code:a@b.com:12345678');
    const h2 = await sha256Hex('salt:code:a@b.com:12345678');
    const h3 = await sha256Hex('salt:code:a@b.com:87654321');
    assert.equal(h1.length, 64);
    assert.equal(timingSafeEqualStr(h1, h2), true);
    assert.equal(timingSafeEqualStr(h1, h3), false);
    assert.equal(timingSafeEqualStr('abc', 'abcd'), false);
  });

  it('mints verifiable RS256 Firebase custom tokens using Web Crypto', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const prev = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    process.env.FIREBASE_SERVICE_ACCOUNT_JSON = JSON.stringify({
      project_id: 'web3-jobs-aggregator',
      client_email: 'test@web3-jobs-aggregator.iam.gserviceaccount.com',
      private_key: privateKey,
    });
    try {
      const jwt = await createFirebaseCustomToken('0002d141-2f51-42b7-a826-524b7918b32b', {
        email_verified: true,
      });
      const [h, p, s] = jwt.split('.');
      assert.ok(h && p && s);
      const header = JSON.parse(Buffer.from(h, 'base64url').toString('utf8'));
      const payload = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
      assert.equal(header.alg, 'RS256');
      assert.equal(payload.uid, '0002d141-2f51-42b7-a826-524b7918b32b');
      assert.equal(payload.iss, 'test@web3-jobs-aggregator.iam.gserviceaccount.com');
      assert.equal(payload.sub, payload.iss);
      assert.equal(
        payload.aud,
        'https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit',
      );
      const verifier = createVerify('RSA-SHA256');
      verifier.update(`${h}.${p}`);
      assert.equal(verifier.verify(publicKey, Buffer.from(s, 'base64url')), true);
    } finally {
      if (prev === undefined) delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
      else process.env.FIREBASE_SERVICE_ACCOUNT_JSON = prev;
    }
  });
});
