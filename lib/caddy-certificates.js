/**
 * Lecture des certificats TLS depuis le volume data Caddy (CADDY_DATA_DIR).
 * Structure typique : …/caddy/certificates/<issuer>/<domain>/<domain>.crt
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function dnField(dn, key) {
  if (!dn) return null;
  const re = new RegExp(`(?:^|\\n)${key}=([^\\n]+)`, 'i');
  const m = String(dn).match(re);
  return m ? m[1].trim() : null;
}

function parseSans(subjectAltName) {
  if (!subjectAltName) return [];
  return String(subjectAltName)
    .split(',')
    .map((p) => p.trim())
    .filter((p) => /^DNS:/i.test(p))
    .map((p) => p.replace(/^DNS:/i, '').trim())
    .filter(Boolean);
}

function toIso(dateStr) {
  if (!dateStr) return null;
  const d = new Date(dateStr);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function classify(daysLeft) {
  if (daysLeft == null || Number.isNaN(daysLeft)) return { status: 'ok', daysLeft: null };
  if (daysLeft < 0) return { status: 'expired', daysLeft };
  if (daysLeft <= 14) return { status: 'critical', daysLeft };
  if (daysLeft <= 30) return { status: 'warning', daysLeft };
  return { status: 'ok', daysLeft };
}

async function walkCrtFiles(dir, out = []) {
  let entries;
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      await walkCrtFiles(full, out);
    } else if (ent.isFile() && ent.name.endsWith('.crt')) {
      out.push(full);
    }
  }
  return out;
}

function parseCertificateFile(filePath, dataRoot) {
  const pem = fs.readFileSync(filePath);
  const x = new crypto.X509Certificate(pem);
  const subjectCn = dnField(x.subject, 'CN');
  const issuerCn = dnField(x.issuer, 'CN');
  const sans = parseSans(x.subjectAltName);
  const folderDomain = path.basename(path.dirname(filePath));
  const domain = folderDomain || subjectCn || sans[0] || path.basename(filePath, '.crt');

  const validFrom = toIso(x.validFrom);
  const validTo = toIso(x.validTo);
  const msLeft = validTo ? new Date(validTo).getTime() - Date.now() : null;
  const daysLeft = msLeft == null ? null : Math.floor(msLeft / 86_400_000);
  const { status } = classify(daysLeft);

  let rel = filePath;
  try {
    rel = path.relative(dataRoot, filePath);
  } catch {
    /* keep absolute */
  }

  return {
    domain,
    subjectCn,
    issuerCn,
    issuer: x.issuer,
    sans,
    validFrom,
    validTo,
    daysLeft,
    status,
    serialNumber: x.serialNumber || null,
    path: rel,
  };
}

/**
 * @param {string} dataDir - racine volume (ex. /caddy-data)
 */
async function listCaddyCertificates(dataDir) {
  const root = path.resolve(dataDir || '/caddy-data');
  const certsRoot = path.join(root, 'caddy', 'certificates');
  const files = await walkCrtFiles(certsRoot);

  const byKey = new Map();
  for (const file of files) {
    try {
      const cert = parseCertificateFile(file, root);
      const key = `${cert.domain}|${cert.serialNumber || cert.validTo}`;
      const prev = byKey.get(key);
      if (!prev || (cert.validTo && prev.validTo && cert.validTo > prev.validTo)) {
        byKey.set(key, cert);
      }
    } catch (e) {
      console.warn('caddy cert parse skip:', file, e.message);
    }
  }

  const certificates = [...byKey.values()].sort((a, b) => {
    const ta = a.validTo ? new Date(a.validTo).getTime() : Infinity;
    const tb = b.validTo ? new Date(b.validTo).getTime() : Infinity;
    return ta - tb;
  });

  const summary = { total: 0, ok: 0, warning: 0, critical: 0, expired: 0 };
  for (const c of certificates) {
    summary.total += 1;
    if (summary[c.status] != null) summary[c.status] += 1;
  }

  return {
    checkedAt: new Date().toISOString(),
    dataDir: root,
    certificates,
    summary,
  };
}

module.exports = { listCaddyCertificates };
