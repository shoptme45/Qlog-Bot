#!/usr/bin/env node
'use strict';

const crypto = require('crypto');

const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519', {
  publicKeyEncoding: { type: 'spki', format: 'der' },
  privateKeyEncoding: { type: 'pkcs8', format: 'der' },
});

console.log('=== Qlog Zero-Knowledge Backup Keypair (X25519) ===');
console.log('');
console.log('1) Put THIS in your hosting .env (safe to store on Wispbyte):');
console.log(`BACKUP_PUBLIC_KEY=${publicKey.toString('base64')}`);
console.log('');
console.log('2) Keep THIS private key OFFLINE (password manager). NEVER put it on the host:');
console.log(privateKey.toString('base64'));
