'use strict';

// Post-quantum TLS: the runtime must link OpenSSL 3.5+ and a default client
// (like fetch to Replicate, Stripe, YooKassa, BytePlus, Resend) must be able to
// agree on the hybrid group X25519MLKEM768. Node 22.0–22.19 ship OpenSSL 3.0
// and fail here; package.json engines requires >=22.20.0 for that reason.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const tls = require('node:tls');

test('runtime links OpenSSL 3.5 or newer', () => {
  const [major, minor] = process.versions.openssl.split('.').map(Number);
  assert.ok(major > 3 || (major === 3 && minor >= 5), `OpenSSL ${process.versions.openssl} has no X25519MLKEM768`);
});

test('a default TLS client completes a handshake with a server that accepts only X25519MLKEM768', async () => {
  // Throwaway self-signed key generated in the test; never written to disk.
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const cert = selfSigned(privateKey, publicKey);
  const server = tls.createServer({ key: privateKey.export({ type: 'pkcs8', format: 'pem' }), cert, ecdhCurve: 'X25519MLKEM768', minVersion: 'TLSv1.3' }, (socket) => socket.end('ok'));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const reply = await new Promise((resolve, reject) => {
      const socket = tls.connect({ host: '127.0.0.1', port: server.address().port, rejectUnauthorized: false }, () => {
        assert.equal(socket.getProtocol(), 'TLSv1.3');
      });
      let data = '';
      socket.on('data', (chunk) => { data += chunk; });
      socket.on('end', () => resolve(data));
      socket.on('error', reject);
    });
    assert.equal(reply, 'ok');
  } finally {
    server.close();
  }
});

// Minimal X.509 v3 self-signed certificate (DER by hand) so the test needs no
// openssl binary and no fixture key.
function selfSigned(privateKey, publicKey) {
  const len = (n) => (n < 128 ? Buffer.from([n]) : n < 256 ? Buffer.from([0x81, n]) : Buffer.from([0x82, n >> 8, n & 255]));
  const tlv = (tag, body) => Buffer.concat([Buffer.from([tag]), len(body.length), body]);
  const seq = (...items) => tlv(0x30, Buffer.concat(items));
  const oid = (hex) => tlv(0x06, Buffer.from(hex, 'hex'));
  const utc = (d) => tlv(0x17, Buffer.from(d.toISOString().replace(/[-:T]/g, '').slice(2, 14) + 'Z'));
  const name = seq(tlv(0x31, seq(oid('550403'), tlv(0x0c, Buffer.from('localhost')))));
  const ecdsaSha256 = seq(oid('2a8648ce3d040302'));
  const now = Date.now();
  const tbs = seq(
    tlv(0xa0, tlv(0x02, Buffer.from([2]))),
    tlv(0x02, Buffer.from([1])),
    ecdsaSha256,
    name,
    seq(utc(new Date(now - 60000)), utc(new Date(now + 3600000))),
    name,
    publicKey.export({ type: 'spki', format: 'der' }),
  );
  const sig = crypto.sign('sha256', tbs, privateKey);
  const der = seq(tbs, ecdsaSha256, tlv(0x03, Buffer.concat([Buffer.from([0]), sig])));
  return `-----BEGIN CERTIFICATE-----\n${der.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n`;
}
