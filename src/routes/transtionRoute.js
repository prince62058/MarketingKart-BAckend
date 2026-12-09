const express = require("express");
const router = express.Router();
const { authUser } = require("../middlewares/authMidd");
const { staffPermission } = require("../middlewares/adminPermission");
const asyncHandler = require("../utils/asyncHandler");
const {
  getTransactionById,
  createTransactions,
  listTransactions,
  createOrder
} = require("../controllers/transtionController");

// Transaction routes
router.post("/createOrder", asyncHandler(authUser), createOrder);
router.post("/transactions", asyncHandler(authUser), createTransactions);
// Customers only ever see their own rows; a staff account sees everyone's, so it needs TRANSACTION.
router.get("/transactions", asyncHandler(authUser), staffPermission("TRANSACTION"), listTransactions);
router.get("/transactionsById", asyncHandler(authUser), staffPermission("TRANSACTION"), getTransactionById);

module.exports = router;
