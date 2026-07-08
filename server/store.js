'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = path.join(__dirname, '..', 'data');
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const KEY_FILE = path.join(DATA_DIR, '.key');

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
}

function loadKey() {
  ensureDataDir();
  if (process.env.COPIER_SECRET && process.env.COPIER_SECRET.trim()) {
    return crypto.scryptSync(process.env.COPIER_SECRET.trim(), 'lucid-copier-v1', 32);
  }
  if (fs.existsSync(KEY_FILE)) {
    return Buffer.from(fs.readFileSync(KEY_FILE, 'utf8').trim(), 'hex');
  }
  const key = crypto.randomBytes(32);
  fs.writeFileSync(KEY_FILE, key.toString('hex'), { mode: 0o600 });
  return key;
}

const KEY = loadKey();

function encrypt(obj) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', KEY, iv);
  const ct = Buffer.concat([cipher.update(JSON.stringify(obj), 'utf8'), cipher.final()]);
  return [iv.toString('hex'), cipher.getAuthTag().toString('hex'), ct.toString('hex')].join('.');
}

function decrypt(blob) {
  const [ivHex, tagHex, ctHex] = blob.split('.');
  const decipher = crypto.createDecipheriv('aes-256-gcm', KEY, Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
  const pt = Buffer.concat([decipher.update(Buffer.from(ctHex, 'hex')), decipher.final()]);
  return JSON.parse(pt.toString('utf8'));
}

const DEFAULTS = {
  connections: [], // { id, label, broker, env, credentialsEnc, accounts: [{id, name, enabled, multiplier, leader}] }
  risk: {
    tradingEnabled: true,
    maxOrderQty: 10,      // max contracts per master order (before multipliers)
    maxAccountQty: 30,    // max contracts a single account order may reach after multiplier
    confirmLive: true,    // UI double-confirm on live accounts
  },
};

class Store {
  constructor() {
    ensureDataDir();
    this.state = this._load();
  }

  _load() {
    if (!fs.existsSync(CONFIG_FILE)) return JSON.parse(JSON.stringify(DEFAULTS));
    try {
      const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
      return { ...JSON.parse(JSON.stringify(DEFAULTS)), ...raw, risk: { ...DEFAULTS.risk, ...(raw.risk || {}) } };
    } catch (err) {
      console.error('[store] failed to read config, starting fresh:', err.message);
      return JSON.parse(JSON.stringify(DEFAULTS));
    }
  }

  save() {
    ensureDataDir();
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(this.state, null, 2), { mode: 0o600 });
  }

  encryptCredentials(creds) { return encrypt(creds); }
  decryptCredentials(blob) { return decrypt(blob); }
}

module.exports = { Store };
