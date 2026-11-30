const express = require('express');
const router = express.Router();
const productController = require('../controllers/productController');
const authMiddleware = require('../middleware/authMiddleware');

// Sisa stok diperlukan aplikasi setelah checkout untuk menyelaraskan keranjang.
// Hanya angka stok yang dikirim, bukan seluruh baris produk.
router.get('/:id/stock', authMiddleware, productController.getStock);

module.exports = router;
