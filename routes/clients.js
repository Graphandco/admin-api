/**
 * Routes CRUD pour les clients
 */
const express = require('express');
const { getPool } = require('../lib/db');
const { logAction } = require('../lib/activity-log');

const router = express.Router();

const FIELDS = [
  'name', 'company', 'email', 'website', 'phone', 'adresse',
  'post_code', 'city',
  'payment_date', 'annual_cost', 'creation_cost', 'invoice',
];

/** Limites de taille (caractères) pour les champs texte clients */
const MAX_LENGTH = {
  name: 200,
  company: 200,
  email: 255,
  website: 500,
  phone: 50,
  adresse: 500,
  post_code: 20,
  city: 255,
};

function truncate(str, maxLen) {
  if (str == null || typeof str !== 'string') return str;
  if (str.length <= maxLen) return str;
  return str.slice(0, maxLen);
}

function formatDateForApi(val) {
  if (!val) return null;
  if (typeof val === 'string' && /^\d{4}-\d{2}-\d{2}/.test(val)) return val.slice(0, 10);
  const d = val instanceof Date ? val : new Date(val);
  if (isNaN(d.getTime())) return null;
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function rowToClient(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name ?? '',
    company: row.company ?? '',
    email: row.email ?? '',
    website: row.website ?? '',
    phone: row.phone ?? '',
    adresse: row.adresse ?? '',
    post_code: row.post_code ?? '',
    city: row.city ?? '',
    payment_date: formatDateForApi(row.payment_date),
    annual_cost: row.annual_cost != null ? Number(row.annual_cost) : null,
    creation_cost: row.creation_cost != null ? Number(row.creation_cost) : null,
    invoice: Boolean(row.invoice),
  };
}

/**
 * GET /clients - Liste tous les clients avec leurs sites (non backoffice)
 */
router.get('/', async (req, res) => {
  try {
    const pool = getPool();
    const [rows] = await pool.query(
      'SELECT id, name, company, email, website, phone, adresse, post_code, city, payment_date, annual_cost, creation_cost, invoice FROM clients ORDER BY name ASC'
    );
    const [webRows] = await pool.query(
      'SELECT client_id, address FROM websites ORDER BY address ASC'
    );
    const websitesByClient = {};
    for (const w of webRows) {
      if (!websitesByClient[w.client_id]) websitesByClient[w.client_id] = [];
      websitesByClient[w.client_id].push(w.address ?? '');
    }
    const clients = rows.map((r) => {
      const client = rowToClient(r);
      client.websites = websitesByClient[r.id] || [];
      return client;
    });
    res.json({ success: true, clients });
  } catch (err) {
    console.error('clients list error:', err.message);
    res.status(500).json({
      success: false,
      error: err.message || 'Erreur lors de la récupération des clients',
    });
  }
});

/**
 * GET /clients/:id - Détail d'un client
 */
router.get('/:id', async (req, res) => {
  try {
    const pool = getPool();
    const [rows] = await pool.query(
      'SELECT id, name, company, email, website, phone, adresse, post_code, city, payment_date, annual_cost, creation_cost, invoice FROM clients WHERE id = ?',
      [req.params.id]
    );
    const client = rows[0] ? rowToClient(rows[0]) : null;
    if (!client) {
      return res.status(404).json({ success: false, error: 'Client introuvable' });
    }
    res.json({ success: true, client });
  } catch (err) {
    console.error('clients get error:', err.message);
    res.status(500).json({
      success: false,
      error: err.message || 'Erreur lors de la récupération du client',
    });
  }
});

/**
 * POST /clients - Créer un client
 */
router.post('/', async (req, res) => {
  try {
    const body = req.body || {};
    const pool = getPool();
    const [result] = await pool.query(
      `INSERT INTO clients (name, company, email, website, phone, adresse, post_code, city, payment_date, annual_cost, creation_cost, invoice)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        truncate(body.name ?? '', MAX_LENGTH.name),
        truncate(body.company ?? '', MAX_LENGTH.company),
        truncate(body.email ?? '', MAX_LENGTH.email),
        truncate(body.website ?? '', MAX_LENGTH.website),
        truncate(body.phone ?? '', MAX_LENGTH.phone),
        truncate(body.adresse ?? '', MAX_LENGTH.adresse),
        truncate(body.post_code ?? '', MAX_LENGTH.post_code),
        truncate(body.city ?? '', MAX_LENGTH.city),
        body.payment_date || null,
        body.annual_cost != null ? Number(body.annual_cost) : null,
        body.creation_cost != null ? Number(body.creation_cost) : null,
        Boolean(body.invoice),
      ]
    );
    const [rows] = await pool.query(
      'SELECT id, name, company, email, website, phone, adresse, post_code, city, payment_date, annual_cost, creation_cost, invoice FROM clients WHERE id = ?',
      [result.insertId]
    );
    const client = rowToClient(rows[0]);
    await logAction({
      category: 'clients',
      action: 'client.create',
      target: client.name || String(client.id),
      summary: `Client créé « ${client.name || client.id} »`,
      detail: { id: client.id },
    });
    res.status(201).json({ success: true, client });
  } catch (err) {
    console.error('clients create error:', err.message);
    await logAction({
      category: 'clients',
      action: 'client.create',
      status: 'error',
      summary: 'Échec création client',
      error: err.message,
    });
    res.status(500).json({
      success: false,
      error: err.message || 'Erreur lors de la création du client',
    });
  }
});

/**
 * PUT /clients/:id - Modifier un client
 */
router.put('/:id', async (req, res) => {
  try {
    const body = req.body || {};
    const pool = getPool();
    const [result] = await pool.query(
      `UPDATE clients SET
        name = ?, company = ?, email = ?, website = ?, phone = ?, adresse = ?,
        post_code = ?, city = ?,
        payment_date = ?, annual_cost = ?, creation_cost = ?, invoice = ?
       WHERE id = ?`,
      [
        truncate(body.name ?? '', MAX_LENGTH.name),
        truncate(body.company ?? '', MAX_LENGTH.company),
        truncate(body.email ?? '', MAX_LENGTH.email),
        truncate(body.website ?? '', MAX_LENGTH.website),
        truncate(body.phone ?? '', MAX_LENGTH.phone),
        truncate(body.adresse ?? '', MAX_LENGTH.adresse),
        truncate(body.post_code ?? '', MAX_LENGTH.post_code),
        truncate(body.city ?? '', MAX_LENGTH.city),
        body.payment_date || null,
        body.annual_cost != null ? Number(body.annual_cost) : null,
        body.creation_cost != null ? Number(body.creation_cost) : null,
        Boolean(body.invoice),
        req.params.id,
      ]
    );
    if (result.affectedRows === 0) {
      return res.status(404).json({ success: false, error: 'Client introuvable' });
    }
    const [rows] = await pool.query(
      'SELECT id, name, company, email, website, phone, adresse, post_code, city, payment_date, annual_cost, creation_cost, invoice FROM clients WHERE id = ?',
      [req.params.id]
    );
    const client = rowToClient(rows[0]);
    await logAction({
      category: 'clients',
      action: 'client.update',
      target: client.name || String(client.id),
      summary: `Client modifié « ${client.name || client.id} »`,
      detail: { id: client.id },
    });
    res.json({ success: true, client });
  } catch (err) {
    console.error('clients update error:', err.message);
    await logAction({
      category: 'clients',
      action: 'client.update',
      status: 'error',
      target: String(req.params.id),
      summary: 'Échec modification client',
      error: err.message,
    });
    res.status(500).json({
      success: false,
      error: err.message || 'Erreur lors de la modification du client',
    });
  }
});

/**
 * DELETE /clients/:id - Supprimer un client
 */
router.delete('/:id', async (req, res) => {
  try {
    const pool = getPool();
    const [existing] = await pool.query(
      'SELECT id, name FROM clients WHERE id = ?',
      [req.params.id],
    );
    const [result] = await pool.query('DELETE FROM clients WHERE id = ?', [req.params.id]);
    if (result.affectedRows === 0) {
      return res.status(404).json({ success: false, error: 'Client introuvable' });
    }
    const name = existing[0]?.name || req.params.id;
    await logAction({
      category: 'clients',
      action: 'client.delete',
      target: name,
      summary: `Client supprimé « ${name} »`,
      detail: { id: req.params.id },
    });
    res.json({ success: true });
  } catch (err) {
    console.error('clients delete error:', err.message);
    await logAction({
      category: 'clients',
      action: 'client.delete',
      status: 'error',
      target: String(req.params.id),
      summary: 'Échec suppression client',
      error: err.message,
    });
    res.status(500).json({
      success: false,
      error: err.message || 'Erreur lors de la suppression du client',
    });
  }
});

module.exports = router;
