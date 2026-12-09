const {
  apiResponseStatusCode,
  statusCodes,
  defaultResponseMessage,
} = require("../Message/defaultMessage");
const { deleteFileFromObjectStorage } = require("../middlewares/multer");
const { keyFromUrl } = require("../utils/spacesClient");
const advertisementService = require("../services/advertisementService");
const responseBuilder = require("../utils/responseBuilder");
const advertisementModel = require("../models/advertisementModel");

// 409 with the usual error body (success: false), so the panel shows the message as an error.
const conflict = (res, message) =>
  res
    .status(409)
    .json({ ...responseBuilder(apiResponseStatusCode[400], message), status: "Conflict" });

const typeTaken = (advertisementType) =>
  `An objective for ${advertisementType} already exists. Edit that one instead.`;

const EMOJI = /\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20E3/u;

const isHttpsUrl = (value) => {
  if (value.length > 2048 || !/^https:\/\/\S+$/i.test(value)) return false;
  try {
    return Boolean(new URL(value).hostname);
  } catch (error) {
    return false;
  }
};

// keyFromUrl decodes the path, which throws on a malformed escape; such a link is in the bucket.
const inOurStorage = (url) => {
  try {
    return Boolean(keyFromUrl(url));
  } catch (error) {
    return true;
  }
};

/**
 * The icon the panel sends without a file: "" resets it to the objective's default icon (stored as
 * null), a preset emoji, or an https image link. Returns undefined for anything else, which is ignored.
 *
 * A link into our own storage bucket is ignored too: replacing or deleting the objective removes its
 * stored image from storage, so a pasted link to another record's file (another objective's icon, a
 * banner) would delete that file. Uploads come in as a file instead; the panel also sends the
 * objective's current link back on every edit, and ignoring it keeps that icon as it is.
 */
const iconFromBody = (value) => {
  if (typeof value !== "string") return undefined;
  const icon = value.trim();
  if (!icon) return null;
  if (icon.length <= 8 && !/[\s/]/.test(icon) && EMOJI.test(icon)) return icon;
  if (isHttpsUrl(icon) && !inOurStorage(icon)) return icon;
  return undefined;
};

// Create a new advertisement
exports.createAdvertisement = async (req, res) => {
  const {
    title,
    isInstagram,
    isFacebook,
    isGoogle,
    advertisementType,
    minimumBudget,
  } = req.body;
  // The schema field is `description`; older panel builds send only the `discription` spelling.
  const description = req.body.description ?? req.body.discription;
  let image = req?.file ? req.file.location : iconFromBody(req.body.image) ?? null;
  const advertisementData = {
    image,
    title,
    description,
    isInstagram,
    isFacebook,
    isGoogle,
    advertisementType,
    minimumBudget,
  };
  const check = advertisementType
    ? await advertisementService.getAdvertisementsByType(advertisementType)
    : null;
  if (check) {
    if (req.file) deleteFileFromObjectStorage(req.file.location);
    return conflict(res, typeTaken(advertisementType));
  }
  const createData = await advertisementService.createAdvertisement(
    advertisementData
  );
  return res
    .status(statusCodes.Created)
    .json(
      responseBuilder(
        apiResponseStatusCode[201],
        defaultResponseMessage?.CREATED,
        createData
      )
    );
};

// Get all advertisements
exports.getAllAdvertisements = async (req, res) => {
  const { page = 1 ,search ,disable} = req.query;
  const skip = (page - 1) * 20;
  
  // Fetch the total count
  let query = {}
  if (search) {
    query.title = new RegExp(search, "i");
  }
  if(disable){
    query.disable = disable
  }
  const findAll = await advertisementService.getAllAdvertisements(query,skip);
  const totalCount = await advertisementModel.countDocuments(query)
  const pageCount = Math.ceil(totalCount / 20);
  if (!findAll?.length) {
    return res
      .status(statusCodes["Not Found"])
      .json(
        responseBuilder(
          apiResponseStatusCode[404],
          defaultResponseMessage?.NOT_FOUND,
          findAll
        )
      );
  }
  return res
    .status(statusCodes.OK)
    .json(
      responseBuilder(
        apiResponseStatusCode[200],
        defaultResponseMessage?.FETCHED,
        findAll,
        pageCount
      )
    );
};

// Get a single advertisement
exports.getSingleAdvertisement = async (req, res) => {
  return res
    .status(statusCodes.OK)
    .json(
      responseBuilder(
        apiResponseStatusCode[200],
        defaultResponseMessage?.FETCHED,
        req.advertisement
      )
    );
};

// Update an advertisement
exports.updateAdvertisement = async (req, res) => {
  let advertisemen = req.advertisement;
  const {
    title,
    isInstagram,
    isFacebook,
    isGoogle,
    advertisementType,
    minimumBudget,
  } = req.body;
  const description = req.body.description ?? req.body.discription;
  if (advertisementType && advertisementType !== advertisemen?.advertisementType) {
    const taken = await advertisementService.getAdvertisementsByType(
      advertisementType,
      advertisemen?._id
    );
    if (taken) {
      if (req.file) deleteFileFromObjectStorage(req.file.location);
      return conflict(res, typeTaken(advertisementType));
    }
  }
  const updateData = {
    title,
    description,
    isInstagram,
    isFacebook,
    isGoogle,
    advertisementType,
    minimumBudget,
  };
  // The icon changes only when a file or a valid body image was sent.
  if (req.file) {
    updateData.image = req.file.location;
  } else {
    const icon = iconFromBody(req.body.image);
    if (icon !== undefined) updateData.image = icon;
  }
  const updateAdvertisement = await advertisementService.updateAdvertisement(
    req.advertisement?._id,
    updateData
  );
  // The old file goes only once the objective points at the new one, so a failed save keeps its icon.
  if (req.file && advertisemen?.image && advertisemen.image !== req.file.location) {
    deleteFileFromObjectStorage(advertisemen?.image);
  }
  return res
    .status(statusCodes.OK)
    .json(
      responseBuilder(
        apiResponseStatusCode[200],
        defaultResponseMessage?.UPDATED,
        updateAdvertisement
      )
    );
};

// Disable an advertisement
exports.disableAdvertisement = async (req, res) => {
  const getAdvertisement = req.advertisement;
  const updateDisable = await advertisementService.disableAdvertisement(
    getAdvertisement?._id,
    getAdvertisement
  );
  let message = updateDisable?.disable
    ? defaultResponseMessage?.DISABLED
    : defaultResponseMessage?.ENABLED;
  return res
    .status(statusCodes.OK)
    .json(responseBuilder(apiResponseStatusCode[200], message));
};

exports.getEstimates = async (req, res) => {
  const getAdvertisement = req.advertisement;
  const { instaBudget, fbBudget } = req.query;
  let obj = {};
  if (getAdvertisement?.advertisementType == "LEADS") {
    let reach = Number(instaBudget) * 6.5 + Number(fbBudget) * 8;
    let leads = Number(instaBudget) * 0.0135 + Number(fbBudget) * 0.014;
    obj = {
      totalLeads: Math.ceil(leads),
      totalReach: Math.ceil(reach),
    };
  }
  else if (getAdvertisement?.advertisementType == "WHATSAPP_MESSAGES") {
    let reach = Number(instaBudget) * 8 + Number(fbBudget) * 8;
    let leads = Number(instaBudget) *  0.0185 + Number(fbBudget) * 0.0215;
    obj = {
      totalLeads: Math.ceil(leads),
      totalReach: Math.ceil(reach),
    };
  }
  else if (getAdvertisement?.advertisementType == "CALLS") {
    let reach = Number(instaBudget) * 9 + Number(fbBudget) * 9;
    let leads = Number(instaBudget) * 0.0225 + Number(fbBudget) * 0.0315;
    obj = {
      totalLeads: Math.ceil(leads),
      totalReach: Math.ceil(reach),
    };
  }
  else if (getAdvertisement?.advertisementType == "WEBSITE_VISITORS") {
    let reach = Number(instaBudget) * 13 + Number(fbBudget) * 12.9;
    let leads = Number(instaBudget) *  0.775 + Number(fbBudget) * 0.865;
    obj = {
      totalLeads: Math.ceil(leads),
      totalReach: Math.ceil(reach),
    };
  }
  else if (getAdvertisement?.advertisementType == "APP_INSTALLS") {
    let reach = Number(instaBudget) * 7.7 + Number(fbBudget) * 8.4;
    let leads = Number(instaBudget) * 0.029 + Number(fbBudget) * 0.04;
    obj = {
      totalLeads: Math.ceil(leads),
      totalReach: Math.ceil(reach),
    };
  }

  return res
    .status(statusCodes.OK)
    .json(responseBuilder(apiResponseStatusCode[200], "Estimates Fatch Successfully",obj));
};

// Delete an advertisement
exports.deleteAdvertisement = async (req, res) => {
  const getAdvertisement = req.advertisement;

  // Packages, campaigns and their invoices keep pointing at the objective, so one in use is
  // disabled (hidden from the app) rather than removed.
  const { packages, campaigns } = await advertisementService.countAdvertisementUsage(
    getAdvertisement?._id
  );
  if (packages || campaigns) {
    return conflict(
      res,
      `Used by ${packages} ${packages === 1 ? "package" : "packages"} and ${campaigns} ${
        campaigns === 1 ? "campaign" : "campaigns"
      }. Disable it instead.`
    );
  }

  await advertisementService.deleteAdvertisement(getAdvertisement?._id);

  if (getAdvertisement?.image) {
    deleteFileFromObjectStorage(getAdvertisement?.image);
  }

  return res
    .status(statusCodes.OK)
    .json(responseBuilder(apiResponseStatusCode[200], defaultResponseMessage?.DELETED));
};
