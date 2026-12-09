const mongoose = require("mongoose");

const orderHistorySchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "userModel" },
    type: { type: String, enum: ["UGC", "VOICE", "SIMPLE", "IMAGE"] },
    orderdDetail: {},
    // What the order cost and the wallet debit that paid for it (orderHistoryController.createOrderHistory).
    amount: { type: Number, default: 0 },
    transactionId: { type: mongoose.Schema.Types.ObjectId, ref: "transtionModel", default: null },
    status: {
      type: String,
      enum: ["PENDING", "COMPLETED", "CANCELLED", "INPROCESS", "START"],
      default: "PENDING",
    },
  },
  { timestamps: true }
);

module.exports = mongoose.model("OrderHistory", orderHistorySchema);
