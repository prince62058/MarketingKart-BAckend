// The public landing page's content, edited on the admin "Landing Page" screen.
// One document (key "default"); `content` holds only what the admin changed (see landingDefaults).
const mongoose = require("mongoose");

const landingPageSchema = new mongoose.Schema(
  {
    key: { type: String, default: "default", unique: true },
    content: { type: mongoose.Schema.Types.Mixed, default: {} },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "userModel", default: null },
  },
  { timestamps: true, minimize: false }
);

module.exports = mongoose.models.landingPage || mongoose.model("landingPage", landingPageSchema);
