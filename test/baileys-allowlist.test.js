import test from 'node:test';
import assert from 'node:assert/strict';
import { createSenderFilter, parseAllowedNumbers } from '../src/baileys-allowlist.js';

test('empty or missing list means everyone is allowed', () => {
  for (const value of [undefined, '', '  ', 'abc', '123']) assert.equal(parseAllowedNumbers(value), null, String(value));
  assert.equal(createSenderFilter(null), null);
});

test('parses separators and formatting', () => {
  const set = parseAllowedNumbers('+60 12-345 6789, 60198765432;601122334455');
  assert.deepEqual([...set], ['60123456789', '60198765432', '601122334455']);
});

test('phone JIDs are matched directly', async () => {
  const filter = createSenderFilter(parseAllowedNumbers('60123456789'));
  assert.equal(await filter({}, {}, '60123456789@s.whatsapp.net'), true);
  assert.equal(await filter({}, {}, '60111111111@s.whatsapp.net'), false);
});

test('LIDs resolve through remoteJidAlt or the LID mapping', async () => {
  const filter = createSenderFilter(parseAllowedNumbers('60123456789'));
  assert.equal(await filter({}, { remoteJidAlt: '60123456789@s.whatsapp.net' }, '111@lid'), true);
  assert.equal(await filter({}, { remoteJidAlt: '60999999999@s.whatsapp.net' }, '111@lid'), false);
  const sock = { signalRepository: { lidMapping: { getPNForLID: async () => '60123456789@s.whatsapp.net' } } };
  assert.equal(await filter(sock, {}, '111@lid'), true);
});

test('unresolved or failing LID lookups are denied', async () => {
  const filter = createSenderFilter(parseAllowedNumbers('60123456789'));
  assert.equal(await filter({}, {}, '111@lid'), false);
  const sock = { signalRepository: { lidMapping: { getPNForLID: async () => { throw new Error('x'); } } } };
  assert.equal(await filter(sock, {}, '111@lid'), false);
});

test('a LID can be listed directly and unresolved LIDs report no phone', async () => {
  const set = parseAllowedNumbers('60123456789, lid:123456789012345');
  assert.ok(set.has('lid:123456789012345'));
  const filter = createSenderFilter(set);
  assert.equal(await filter({}, {}, '123456789012345@lid'), true);
  assert.equal(await filter({}, {}, '999999999999999@lid'), false);
  assert.deepEqual(await filter.resolve({}, {}, '999999999999999@lid'), { phone: '', lid: '999999999999999' });
});
