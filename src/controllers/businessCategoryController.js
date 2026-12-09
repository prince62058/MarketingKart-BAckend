const {
  statusCodes,
  defaultResponseMessage,
  apiResponseStatusCode,
} = require("../Message/defaultMessage");
const { deleteFileFromObjectStorage } = require("../middlewares/multer");
const categoryService = require("../services/businessCategoryService");
const responseBuilder = require("../utils/responseBuilder");
const categoryModel = require("../models/businessCategoryModel");

// A finite orderNumber from the body (a JSON number or a form-data string), otherwise null.
const toOrderNumber = (value) => {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string" || !value.trim()) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

exports.createCategory = async (req, res) => {
  const { title, categoryId } = req.body;
  if (!title) {
    return res
      .status(statusCodes["Bad Request"])
      .json(responseBuilder(apiResponseStatusCode[400], "title is required"));
  }

  // A position only when the admin picked one. Without a number the category sorts first in the
  // ascending orderNumber list, where new ones have always appeared, so it is on the first page.
  const orderNumber = toOrderNumber(req.body.orderNumber);

  const data = await categoryService.createCategory({
    title,
    icon: req.file ? req.file.location : req.body.icon,
    categoryId: categoryId,
    disable: req.body.disable === true || req.body.disable === "true",
    ...(orderNumber !== null ? { orderNumber } : {}),
  });

  return res
    .status(statusCodes.Created)
    .json(
      responseBuilder(
        apiResponseStatusCode[201],
        defaultResponseMessage?.CREATED,
        data
      )
    );
};

exports.getAllPCategory = async (req, res) => {
  const { page, disable, title } = req.query;

  const skip = (page - 1) * 20;
  let obj = {};
  obj.categoryId = null;
  if (disable) {
    obj.disable = disable;
  }
  if (title) {
    obj.title = new RegExp(title, "i");
  }

  const data = await categoryService.getAllCategory(obj, skip);
  const totalCount = await categoryModel.countDocuments(obj)
  const pageCount = Math.ceil(totalCount / 20);

  return res
    .status(statusCodes.OK)
    .json(
      responseBuilder(
        apiResponseStatusCode[200],
        defaultResponseMessage?.FETCHED,
        data,
        pageCount
      )
    );
};

exports.getAllCategory = async (req, res) => {
  const { title, page, categoryId, disable, type, sort, limit: reqLimit } = req.query;
  const limit = reqLimit ? parseInt(reqLimit, 10) : (page ? 20 : 100);
  const skip = page ? (parseInt(page, 10) - 1) * limit : 0;
  const obj = {};
  const obj1 = { orderNumber: 1, createdAt: -1 };
  if (title) {
    obj.title = new RegExp(title, "i");
  }
  if (sort == 1) {
    obj1.orderNumber = 1;
  } else if (sort == -1) {
    obj1.orderNumber = -1;
  }

  if (categoryId) {
    obj.categoryId = categoryId;
  }
  if (disable !== undefined) {
    obj.disable = disable === "true" || disable === true;
  }
  if (type === "category") {
    obj.categoryId = null;
  } else if (type === "service" && !obj.categoryId) {
    delete obj.categoryId; // Ensure servicesId is not null when type is "service"
  }

  // Fetch the data with pagination
  const data = await categoryService.getAllCategory(obj, skip, obj1, limit);

  // Fetch the total count
  const totalCount = await categoryModel.countDocuments(obj);
  const pageCount = Math.ceil(totalCount / limit);

  return res
    .status(statusCodes.OK)
    .json(
      responseBuilder(
        apiResponseStatusCode[200],
        defaultResponseMessage?.FETCHED,
        data,
        pageCount,
      ),
    );
};

exports.getCategoryById = async (req, res) => {
  const getCategoryById = req.category;
  return res
    .status(statusCodes.OK)
    .json(
      responseBuilder(
        apiResponseStatusCode[200],
        defaultResponseMessage?.FETCHED,
        getCategoryById
      )
    );
};

exports.updateCategory = async (req, res) => {
  const getCategoryById = req.category;
  const { title, categoryId, icon: bodyIcon } = req.body;
  const orderNumber = toOrderNumber(req.body.orderNumber);
  let icon = req.file ? req.file.location : (bodyIcon !== undefined ? bodyIcon : getCategoryById.icon);
  if (req.file && getCategoryById?.icon != null) {
    deleteFileFromObjectStorage(getCategoryById?.icon);
  }
  // Swap positions only when the admin moved this category to a new number. Without a number,
  // { orderNumber: undefined } would match an unnumbered category and copy this one's number onto it.
  const currentOrderNumber = getCategoryById?.orderNumber;
  if (orderNumber !== null && orderNumber !== currentOrderNumber && Number.isFinite(currentOrderNumber)) {
    await categoryModel.findOneAndUpdate(
      { orderNumber: orderNumber },
      {
        $set: {
          orderNumber: currentOrderNumber,
        },
      },
      { new: true }
    );
  }
  const updateCategory = await categoryService.updateCategory(
    req.params.categoryId,
    {
      title,
      icon,
      categoryId,
      ...(orderNumber !== null ? { orderNumber } : {}),
    }
  );

  return res
    .status(statusCodes.OK)
    .json(
      responseBuilder(
        apiResponseStatusCode[200],
        defaultResponseMessage?.UPDATED,
        updateCategory
      )
    );
};

exports.disableCategory = async (req, res) => {
  const getCategoryById = req.category;
  // The panel sends the state it wants ({ disable: true | false }), also after every edit, so honour
  // it; a toggle there would flip the category on each save. Without a value this still toggles.
  const wanted = req.body?.disable;
  const updateDisable =
    wanted === true || wanted === false || wanted === "true" || wanted === "false"
      ? await categoryService.updateCategory(getCategoryById._id, { disable: wanted === true || wanted === "true" })
      : await categoryService.disableCategory(getCategoryById);
  let message = updateDisable.disable
    ? defaultResponseMessage?.DISABLED
    : defaultResponseMessage?.ENABLED;

  return res
    .status(statusCodes.OK)
    .json(responseBuilder(apiResponseStatusCode[200], message));
};
