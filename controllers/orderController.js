const { pool } = require('../config/database');
const { validationResult } = require('express-validator');

function handleValidation(req, res) {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({
      success: false,
      message: 'Validasi gagal',
      errors: errors.array().map((e) => ({ field: e.path || e.param, message: e.msg })),
    });
  }
  return null;
}

// Amankan 2 desimal: harga disimpan DECIMAL(12,2), dan perkalian float bisa
// menghasilkan 0.30000000000000004 yang lalu ditolak kolom.
function toMoney(value) {
  return Math.round(Number(value) * 100) / 100;
}

function makeInvoiceNo(id) {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const ymd = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
  return `INV-${ymd}-${String(id).padStart(5, '0')}`;
}

async function fetchOrder(orderId, conn) {
  const db = conn || pool;
  const [orders] = await db.query(
    `SELECT o.*, u.name AS customer_name, u.email AS customer_email
     FROM orders o
     JOIN users u ON u.id = o.user_id
     WHERE o.id = ?`,
    [orderId]
  );
  if (orders.length === 0) return null;

  const [items] = await db.query(
    `SELECT oi.id, oi.product_id, oi.product_name, oi.price, oi.quantity, oi.subtotal,
            p.image_url AS product_image_url, p.stock AS current_stock
     FROM order_items oi
     LEFT JOIN products p ON p.id = oi.product_id
     WHERE oi.order_id = ?
     ORDER BY oi.id ASC`,
    [orderId]
  );

  return { ...orders[0], items };
}

/**
 * POST /api/orders
 * Body: { items: [{ product_id, quantity }], note? }
 *
 * Checkout dijalankan dalam satu transaksi:
 *  1. Produk dikunci FOR UPDATE supaya dua checkout bersamaan tidak bisa
 *     menjual stok yang sama dua kali.
 *  2. Stok diperiksa lalu dikurangi di dalam transaksi yang sama.
 *  3. Pesanan dan itemnya disimpan; bila satu langkah gagal, semuanya batal.
 */
exports.create = async (req, res) => {
  const v = handleValidation(req, res);
  if (v) return;

  const note = (req.body.note || '').toString().trim().slice(0, 500);

  // Gabungkan baris dengan produk yang sama, supaya "2x pulpen" + "3x pulpen"
  // tidak menghasilkan dua baris terpisah dengan stok yang diperiksa keliru.
  const merged = new Map();
  for (const raw of req.body.items) {
    const productId = Number(raw.product_id);
    const qty = Number(raw.quantity);
    merged.set(productId, (merged.get(productId) || 0) + qty);
  }
  const lines = [...merged.entries()].map(([productId, quantity]) => ({
    productId,
    quantity,
  }));

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const ids = lines.map((l) => l.productId);
    // ORDER BY id memberi urutan penguncian yang konsisten di semua request.
    // Tanpa urutan tetap, dua checkout yang menyentuh produk berlawanan bisa
    // saling menunggu (deadlock).
    const [products] = await conn.query(
      `SELECT id, name, price, stock FROM products WHERE id IN (?) ORDER BY id FOR UPDATE`,
      [ids]
    );
    const byId = new Map(products.map((p) => [p.id, p]));

    for (const line of lines) {
      const product = byId.get(line.productId);
      if (!product) {
        await conn.rollback();
        return res.status(404).json({
          success: false,
          message: `Produk dengan id ${line.productId} tidak ditemukan`,
        });
      }
      if (product.stock < line.quantity) {
        await conn.rollback();
        return res.status(409).json({
          success: false,
          message: `Stok "${product.name}" tidak cukup. Tersedia ${product.stock}, diminta ${line.quantity}.`,
        });
      }
    }

    let total = 0;
    const prepared = lines.map((line) => {
      const product = byId.get(line.productId);
      const price = toMoney(product.price);
      const subtotal = toMoney(price * line.quantity);
      total = toMoney(total + subtotal);
      return {
        productId: line.productId,
        name: product.name,
        price,
        quantity: line.quantity,
        subtotal,
      };
    });

    const [orderResult] = await conn.query(
      `INSERT INTO orders (user_id, invoice_no, total_amount, payment_method, status, note)
       VALUES (?, ?, ?, 'cash', 'pending', ?)`,
      [req.user.id, 'TEMP', total, note || null]
    );
    const orderId = orderResult.insertId;
    const invoiceNo = makeInvoiceNo(orderId);
    await conn.query('UPDATE orders SET invoice_no = ? WHERE id = ?', [invoiceNo, orderId]);

    const values = prepared.map((p) => [
      orderId,
      p.productId,
      p.name,
      p.price,
      p.quantity,
      p.subtotal,
    ]);
    await conn.query(
      `INSERT INTO order_items (order_id, product_id, product_name, price, quantity, subtotal)
       VALUES ?`,
      [values]
    );

    for (const p of prepared) {
      // Kondisi stok >= quantity diulang di sini sebagai jaring pengaman:
      // bila baris berubah di antara pemeriksaan dan UPDATE, affectedRows = 0.
      const [upd] = await conn.query(
        'UPDATE products SET stock = stock - ? WHERE id = ? AND stock >= ?',
        [p.quantity, p.productId, p.quantity]
      );
      if (upd.affectedRows === 0) {
        await conn.rollback();
        return res.status(409).json({
          success: false,
          message: `Stok "${p.name}" berubah saat checkout. Silakan coba lagi.`,
        });
      }
    }

    await conn.commit();
    const order = await fetchOrder(orderId);
    return res.status(201).json({
      success: true,
      message: 'Pesanan berhasil dibuat',
      data: order,
    });
  } catch (error) {
    await conn.rollback();
    console.error(error);
    return res.status(500).json({ success: false, message: 'Terjadi kesalahan pada server' });
  } finally {
    conn.release();
  }
};

/**
 * GET /api/orders
 * User biasa hanya melihat pesanannya sendiri; admin melihat semua pesanan.
 */
exports.getAll = async (req, res) => {
  try {
    const isAdmin = req.user.role === 'admin';
    const [rows] = await pool.query(
      `SELECT o.id, o.invoice_no, o.user_id, o.total_amount, o.payment_method, o.status,
              o.note, o.created_at, u.name AS customer_name,
              (SELECT COUNT(*) FROM order_items oi WHERE oi.order_id = o.id) AS item_count
       FROM orders o
       JOIN users u ON u.id = o.user_id
       ${isAdmin ? '' : 'WHERE o.user_id = ?'}
       ORDER BY o.created_at DESC, o.id DESC`,
      isAdmin ? [] : [req.user.id]
    );
    return res.status(200).json({
      success: true,
      message: 'Data pesanan berhasil ditampilkan',
      data: rows,
    });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ success: false, message: 'Terjadi kesalahan pada server' });
  }
};

exports.getById = async (req, res) => {
  const v = handleValidation(req, res);
  if (v) return;
  try {
    const order = await fetchOrder(req.params.id);
    // Pesanan milik orang lain dijawab 404, bukan 403, supaya tidak bisa dipakai
    // menebak pesanan mana yang ada.
    if (!order) {
      return res.status(404).json({ success: false, message: 'Pesanan tidak ditemukan' });
    }
    if (req.user.role !== 'admin' && order.user_id !== req.user.id) {
      return res.status(404).json({ success: false, message: 'Pesanan tidak ditemukan' });
    }
    return res.status(200).json({ success: true, message: 'Detail pesanan', data: order });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ success: false, message: 'Terjadi kesalahan pada server' });
  }
};

/**
 * PATCH /api/orders/:id/status  (admin)
 * Body: { status: 'completed' | 'cancelled' }
 * Membatalkan pesanan mengembalikan stok produk ke jumlah semula.
 */
exports.updateStatus = async (req, res) => {
  const v = handleValidation(req, res);
  if (v) return;
  const status = req.body.status;
  const id = req.params.id;

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [rows] = await conn.query('SELECT * FROM orders WHERE id = ? FOR UPDATE', [id]);
    if (rows.length === 0) {
      await conn.rollback();
      return res.status(404).json({ success: false, message: 'Pesanan tidak ditemukan' });
    }
    const order = rows[0];

    if (order.status !== 'pending') {
      await conn.rollback();
      return res.status(409).json({
        success: false,
        message: `Pesanan berstatus "${order.status}" tidak bisa diubah lagi`,
      });
    }

    if (status === 'cancelled') {
      const [items] = await conn.query(
        'SELECT product_id, quantity FROM order_items WHERE order_id = ? ORDER BY product_id',
        [id]
      );
      for (const item of items) {
        await conn.query('UPDATE products SET stock = stock + ? WHERE id = ?', [
          item.quantity,
          item.product_id,
        ]);
      }
    }

    await conn.query('UPDATE orders SET status = ? WHERE id = ?', [status, id]);
    await conn.commit();

    const updated = await fetchOrder(id);
    return res.status(200).json({
      success: true,
      message: status === 'cancelled' ? 'Pesanan dibatalkan' : 'Pesanan diselesaikan',
      data: updated,
    });
  } catch (error) {
    await conn.rollback();
    console.error(error);
    return res.status(500).json({ success: false, message: 'Terjadi kesalahan pada server' });
  } finally {
    conn.release();
  }
};
