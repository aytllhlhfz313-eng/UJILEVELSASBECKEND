const { body, param } = require('express-validator');

// Checkout pertama dan terutama soal stok: item wajib minimal satu baris,
// quantity bilangan bulat positif, dan jumlah baris dibatasi supaya satu
// request tidak bisa mengunci ratusan produk sekaligus.
const createOrderValidator = [
  body('items')
    .isArray({ min: 1, max: 50 })
    .withMessage('Pesanan minimal berisi satu produk (maksimal 50 baris)'),
  body('items.*.product_id')
    .isInt({ min: 1 })
    .withMessage('product_id harus angka bulat positif'),
  body('items.*.quantity')
    .isInt({ min: 1, max: 999 })
    .withMessage('Jumlah harus antara 1 dan 999'),
  body('note')
    .optional({ values: 'falsy' })
    .isString()
    .withMessage('Catatan harus berupa teks')
    .isLength({ max: 500 })
    .withMessage('Catatan maksimal 500 karakter'),
];

const updateStatusValidator = [
  param('id').isInt({ min: 1 }).withMessage('ID tidak valid'),
  body('status')
    .isIn(['completed', 'cancelled'])
    .withMessage('Status hanya boleh completed atau cancelled'),
];

const idParamValidator = [param('id').isInt({ min: 1 }).withMessage('ID tidak valid')];

module.exports = { createOrderValidator, updateStatusValidator, idParamValidator };
