const faqModel = require("../models/faqModel");

exports.createFaq = async (data) => {
  return await faqModel.create(data);
};

exports.getAllFaq = async (query, skip = 0, limit = 100) => {
  let q = faqModel.find(query).sort({ createdAt: -1 });
  if (skip) q = q.skip(skip);
  if (limit) q = q.limit(limit);
  return await q.exec();
};

exports.countFaqs = async (query = {}) => {
  return await faqModel.countDocuments(query).exec();
};

exports.updateFaq = async (id, data) => {
  // The panel's blank "Select Category / Type" option sends "": keep the saved type instead of storing
  // a value outside the list, and let the schema refuse any other unknown type.
  const update = { ...data };
  if (update.type === "" || update.type === null) delete update.type;
  try {
    return await faqModel.findByIdAndUpdate(id, update, { new: true, runValidators: true }).exec();
  } catch (error) {
    if (error?.name === "ValidationError" || error?.name === "CastError") error.status = 400;
    throw error;
  }
};

exports.disableFaq = async (getFaqById) => {
  return await faqModel
    .findByIdAndUpdate(
      getFaqById?._id,
      { disable: !getFaqById.disable },
      { new: true }
    )
    .exec();
};



exports.deleteOneFaq = async (query) => {
  return await faqModel.findByIdAndDelete(query).exec();
};