const Advertisement = require("../models/advertisementModel");
const planModel = require("../models/planModel");
const internalCampaignModel = require("../models/internalCampiagnModel");

// Create a new advertisement
exports.createAdvertisement = async (advertisementData) => {
  const advertisement = new Advertisement(advertisementData);
  return await advertisement.save();
};

exports.getAllAdvertisements = async (query,skip) => {
  return await Advertisement.find(query).skip(skip).sort({createdAt:-1}).limit(20).exec();
};


// The objective already set up for an ad type, other than excludeId. There is one objective per
// type: the app picks the objective for a campaign by its advertisementType.
exports.getAdvertisementsByType = async (advertisementType, excludeId) => {
  const query = { advertisementType };
  if (excludeId) query._id = { $ne: excludeId };
  return await Advertisement.findOne(query);
};

// How many packages and app campaigns point at an objective.
exports.countAdvertisementUsage = async (id) => {
  const [packages, campaigns] = await Promise.all([
    planModel.countDocuments({ advertisementTypeId: id }),
    internalCampaignModel.countDocuments({ addTypeId: id }),
  ]);
  return { packages, campaigns };
};

// Update an advertisement by ID
exports.updateAdvertisement = async (id, updateData) => {
  return await Advertisement.findByIdAndUpdate(id, updateData, { new: true });
};

// Disable an advertisement by ID
exports.disableAdvertisement = async (id, getAdvertisement) => {
  return await Advertisement.findByIdAndUpdate(
    id,
    { $set: { disable: !getAdvertisement?.disable } },
    { new: true }
  );
};

// Delete an advertisement by ID
exports.deleteAdvertisement = async (id) => {
  return await Advertisement.findByIdAndDelete(id);
};
