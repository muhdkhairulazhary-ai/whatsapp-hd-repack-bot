import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { verifyMetaSignature, isAllowedMediaUrl, parseAllowedNumbers, isAllowedSender } from '../src/security.js';

test('accepts a valid Meta HMAC signature', () => {
  const body = Buffer.from('{"object":"whatsapp_business_account"}');
  const secret = 'test-secret';
  const signature = 'sha256=' + crypto.createHmac('sha256', secret).update(body).digest('hex');
  assert.equal(verifyMetaSignature(body, signature, secret), true);
});

test('rejects invalid signatures and malformed headers', () => {
  assert.equal(verifyMetaSignature(Buffer.from('x'), 'sha256=bad', 'secret'), false);
  assert.equal(verifyMetaSignature(Buffer.from('x'), null, 'secret'), false);
  assert.equal(verifyMetaSignature(Buffer.from('x'), 'sha256=' + '0'.repeat(64), 'secret'), false);
});

test('allows HTTPS Meta media hosts only', () => {
  assert.equal(isAllowedMediaUrl('https://lookaside.fbsbx.com/media'), true);
  assert.equal(isAllowedMediaUrl('https://scontent.xx.fbcdn.net/media'), true);
  assert.equal(isAllowedMediaUrl('http://lookaside.fbsbx.com/media'), false);
  assert.equal(isAllowedMediaUrl('https://example.com/media'), false);
});

test('allow-list accepts only listed numbers, ignoring formatting', () => {
  const allowed = parseAllowedNumbers('+60 12-345 6789, 60198765432,,');
  assert.deepEqual([...allowed], ['60123456789', '60198765432']);
  assert.equal(isAllowedSender('60123456789', allowed), true);
  assert.equal(isAllowedSender('60198765432', allowed), true);
  assert.equal(isAllowedSender('60111111111', allowed), false);
  assert.equal(isAllowedSender(undefined, allowed), false);
});

test('an empty allow-list keeps the bot open to everyone', () => {
  assert.equal(isAllowedSender('60111111111', parseAllowedNumbers('')), true);
  assert.equal(isAllowedSender('60111111111', parseAllowedNumbers(undefined)), true);
});
