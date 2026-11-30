const express = require('express');
const router = express.Router();
const orderController = require('../controllers/orderController');
const authMiddleware = require('../middleware/authMiddleware');
const roleMiddleware = require('../middleware/roleMiddleware');
const {
  createOrderValidator,
  updateStatusValidator,
  idParamValidator,
} = require('../validators/orderValidator');
const { validationResult } = require('express-validator');

function validate(req, res, next) {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({
      success: false,
      message: 'Validasi gagal',
      errors: errors.array().map((e) => ({ field: e.path, message: e.msg })),
    });
  }
  next();
}

// Checkout terbuka untuk semua user yang login.
router.post('/', authMiddleware, createOrderValidator, validate, orderController.create);
router.get('/', authMiddleware, orderController.getAll);
router.get('/:id', authMiddleware, idParamValidator, validate, orderController.getById);
// Mengubah status (lunas / batal) hanya admin, karena membatalkan mengubah stok.
router.patch(
  '/:id/status',
  authMiddleware,
  roleMiddleware('admin'),
  updateStatusValidator,
  validate,
  orderController.updateStatus
);

module.exports = router;
