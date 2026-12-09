const {
  statusCodes,
  defaultResponseMessage,
  apiResponseStatusCode,
} = require("../Message/defaultMessage");
const { deleteFileFromObjectStorage } = require("../middlewares/multer");
const businessService = require("../services/businessService");
const userService = require("../services/userService");
const responseBuilder = require("../utils/responseBuilder");
const axios = require("axios");
const mongoose = require("mongoose");
const userModel = require("../models/userModel");
const businessCategoryModel = require("../models/businessCategoryModel");
const permissionModel = require("../models/permissionModel");
require("../models/staffModel"); // Added to fix Schema hasn't been registered for model "staff" error
const businessModel = require("../models/businessModel");
const { assignBusinessToStaff } = require("../services/autoAssignService");
const internalCampaignModel = require("../models/internalCampiagnModel");
const { uploadUrlToBucket } = require("../utils/bucketHelper");
const { AD_KIND, findAdTypeIdByKind } = require("../helpers/adTypeHelper");
const { canAccessBusiness } = require("../helpers/businessAccess");
const escapeRegex = require("../helpers/escapeRegex");

exports.createBusiness = async (req, res) => {
  const {
    businessName,
    userId,
    businessCategoryId,
    servicesId,
    businessContact,
    whatsappNumber,
    stateId,
    cityId,
    countryId,
    websiteLink,
    businessEmail,
    instagramLink,
    twitterLink,
    youtubeLink,
    facebookLink,
    address,
    tagline,
  } = req.body;

  if (!businessName) {
    return res
      .status(statusCodes["Bad Request"])
      .json(
        responseBuilder(apiResponseStatusCode[400], "businessName is required"),
      );
  }

  if (!userId) {
    return res
      .status(statusCodes["Bad Request"])
      .json(responseBuilder(apiResponseStatusCode[400], "userId is required"));
  }
  // Only an admin may create a business for someone else.
  const creator = req.authUser || req.user;
  if (creator?.userType !== "ADMIN" && String(userId) !== String(creator?._id)) {
    return res.status(403).json(responseBuilder(apiResponseStatusCode[401], "You can only create a business for your own account"));
  }

  let resolvedCategoryId = businessCategoryId;
  if (!resolvedCategoryId || !mongoose.Types.ObjectId.isValid(resolvedCategoryId)) {
    const found = await businessCategoryModel.findOne({ disable: false }).sort({ orderNumber: 1, createdAt: 1 });
    if (found) resolvedCategoryId = found._id;
  }

  const validServices = Array.isArray(servicesId)
    ? servicesId.filter(id => mongoose.Types.ObjectId.isValid(id))
    : (mongoose.Types.ObjectId.isValid(servicesId) ? [servicesId] : (resolvedCategoryId ? [resolvedCategoryId] : []));

  try {
    await userService.updateUser(userId, { roleId: "66ae0d19a1432b1bddd15b0f" });
  } catch (_) {}

  let dataObj = {
    businessName,
    userId,
    businessCategoryId: resolvedCategoryId,
    servicesId: validServices,
    businessContact,
    whatsappNumber,
    stateId,
    cityId,
    countryId,
    websiteLink,
    instagramLink,
    twitterLink,
    youtubeLink,
    facebookLink,
    address,
    businessEmail,
    tagline,
    businessImage: req.file?.location,
  };
  const createData = await businessService.createBusiness(dataObj);

  // Link business to user record
  await userModel.findByIdAndUpdate(userId, {
    $addToSet: { businessId: createData._id },
    ...(businessName ? { name: businessName } : {}),
  });

  // Auto assignment
  // await assignBusinessToStaff(createData._id);

  await permissionModel.create({
    businessId: createData._id,
    userId: userId,
    accessLevel: "ADMIN",
    permissions: [],
  });

  return res
    .status(statusCodes.Created)
    .json(
      responseBuilder(
        apiResponseStatusCode[201],
        defaultResponseMessage?.CREATED,
        createData,
      ),
    );
};

exports.getAllBusiness = async (req, res) => {
  try {
    const {
      page = 1,
      search,
      disable,
      isBmAccessProvidedToAdminBm,
      type,
      staffId,
    } = req.query;

    const limit = 20;
    const skip = (page - 1) * limit;
    let query = {};

    if (search) query.businessName = new RegExp(require("../helpers/escapeRegex")(String(search).slice(0, 80)), "i");
    if (disable) query.disable = disable;
    if (type) query.type = type;
    if (isBmAccessProvidedToAdminBm)
      query.isBmAccessProvidedToAdminBm = isBmAccessProvidedToAdminBm;
      
    if (staffId) query.assignedStaff = staffId;

    const businesses = await businessService.getAllBusiness(query, skip, limit);
    const totalCount = await businessService.getBusinessCount(query);

    const pageCount = Math.ceil(totalCount / limit);

    return res
      .status(statusCodes.OK)
      .json(
        responseBuilder(
          apiResponseStatusCode[200],
          defaultResponseMessage.FETCHED,
          businesses,
          pageCount,
        ),
      );
  } catch (error) {
    console.error("getAllBusiness Error:", error);
    return res
      .status(statusCodes.INTERNAL_ERROR)
      .json(
        responseBuilder(
          apiResponseStatusCode[500],
          defaultResponseMessage.ERROR,
          error.message,
        ),
      );
  }
};

exports.updateBusiness = async (req, res) => {
  try {
    const business = req.bussiness;
    const businessImage = req.file
      ? req.file.location
      : business?.businessImage;

    if (req.file && business?.businessImage) {
      await deleteFileFromObjectStorage(business.businessImage);
    }

    // A customer may not move the business to another owner or write Meta tokens / ad account
    // ids directly; those come from Meta below or from an admin.
    const callerIsAdmin = (req.authUser || req.user)?.userType === "ADMIN";
    if (!callerIsAdmin) {
      for (const k of ["userId", "pageAccessToken", "metaAdAccountId", "isFacebookPageLinked"]) delete req.body[k];
      if (req.body.pageId) {
        const pageId = String(req.body.pageId);
        if (!/^\d{5,25}$/.test(pageId)) return res.status(400).json({ success: false, message: "Invalid Facebook Page" });
        const taken = await businessModel.exists({ pageId, _id: { $ne: business._id } });
        if (taken) return res.status(409).json({ success: false, message: "This Facebook Page is already linked to another business" });
        if (!req.body.metaAccessToken) return res.status(400).json({ success: false, message: "Sign in with Facebook to link this Page" });
        // The Page must be one this Facebook login can manage.
        const owned = await resolvePageAccessToken(pageId, req.body.metaAccessToken).catch(() => null);
        if (!owned?.token) return res.status(403).json({ success: false, message: "This Facebook account cannot manage that Page" });
        req.body.pageId = pageId;
        req.body.pageAccessToken = owned.token;
      }
    }

    const updateData = extractUpdateData(req.body, businessImage);
    if (!callerIsAdmin) delete updateData.userId;

    // If pageId is provided, explicitly mark the business as Facebook page linked
    if (req.body.pageId) {
      updateData.isFacebookPageLinked = true;
      updateData.pageId = req.body.pageId;
      if (req.body.pageName) {
        updateData.pageName = req.body.pageName;
      }
    }

    // Handle Meta Access Token only when explicitly provided (don't wipe on name/contact edits)
    if (req.body.metaAccessToken) {
      const metaTokenResponse = await handleMetaAccessToken(
        req.body.metaAccessToken,
      );
      if (metaTokenResponse.error)
        return res.status(500).json(metaTokenResponse.error);
      updateData.metaAccessToken = metaTokenResponse.token;

    }

    // Resolve the Page access token whenever we have a page, not only when this
    // request carried a fresh user token. A business linked once without one
    // used to stay broken forever: no lead form, no webhook, no leads.
    if (req.body.pageId && !req.body.pageAccessToken) {
      const userToken =
        updateData.metaAccessToken ||
        req.body.metaAccessToken ||
        business.metaAccessToken;
      const resolved = await resolvePageAccessToken(req.body.pageId, userToken);
      if (resolved) {
        updateData.pageAccessToken = resolved.token;
        req.body.pageAccessToken = resolved.token;
        if (resolved.name && !updateData.pageName) {
          updateData.pageName = resolved.name;
        }
      }
    }

    // Update Business
    let updatedBusiness = await businessService.updateBusiness(
      { _id: business._id },
      updateData,
    );

    // Handle Page Subscription and Business Manager
    if (req.body.pageId && req.body.pageAccessToken) {
      const pageSubscriptionResponse = await handlePageSubscription(
        updatedBusiness,
        req.body.pageId,
        req.body.pageAccessToken,
      );
      if (pageSubscriptionResponse.error) {
        console.warn("⚠️ Page subscription failed (non-blocking):", pageSubscriptionResponse.error.message);
      }

      const businessManagerResponse = await handleBusinessManagerAccess(
        updatedBusiness,
        req.body.pageId,
        req.body.pageAccessToken,
      );

      // A Page token that is missing a permission still links fine and then
      // fails much later, deep inside ad creation. Say so now, by name.
      const missingScopes = await findMissingScopes(
        updateData.metaAccessToken || req.body.metaAccessToken || business.metaAccessToken,
      );

      const clientUserName = await fetchClientUserName(req.body.pageAccessToken).catch(() => null);

      if (businessManagerResponse.error) {
        // BM assign fail (pending request / #200) — page tokens + leadgen phir bhi kaam karte hain.
        // App pe "Something went wrong" mat dikhao; linked mark karo, BM baad me repair ho sakta hai.
        // Lekin pehle app ko bata do ki ads-side kya baaki hai — silently mat swallow karo.
        console.warn("⚠️ BM access failed (non-blocking):", businessManagerResponse.error.message);
        updatedBusiness = await businessService.updateBusiness(
          { _id: updatedBusiness._id },
          {
            isFacebookPageLinked: true,
            isBmAccessProvidedToAdminBm: false,
            pageName: req.body.pageName || clientUserName || updatedBusiness.pageName,
          },
        );
        return res.status(statusCodes.OK).json({
          ...responseBuilder(
            apiResponseStatusCode[200],
            defaultResponseMessage.UPDATED,
            updatedBusiness,
          ),
          pageLinkWarning:
            "Page linked, but it could not be connected for ads yet: " +
            businessManagerResponse.error.message +
            " Try re-linking the page, or contact support if this keeps happening.",
        });
      }

      updatedBusiness = await businessService.updateBusiness(
        { _id: businessManagerResponse.updatedBusiness._id },
        {
          isFacebookPageLinked: true,
          pageName: req.body.pageName || clientUserName || businessManagerResponse.updatedBusiness.pageName,
        }
      );

      // Meta ne page ko MarketingKart BM me daalne ki request accept kar li,
      // lekin auto-approve nahi hui — Page ka admin khud Facebook pe jaake
      // approve kare tab tak ye page ads ke liye usable nahi hai.
      if (businessManagerResponse.pending) {
        return res.status(statusCodes.OK).json({
          ...responseBuilder(
            apiResponseStatusCode[200],
            defaultResponseMessage.UPDATED,
            updatedBusiness,
          ),
          pageLinkWarning: businessManagerResponse.pendingMessage,
        });
      }

      if (missingScopes.length) {
        console.warn(
          `⚠️ Business ${business._id}: Page linked without ${missingScopes.join(", ")}`,
        );
        return res.status(statusCodes.OK).json({
          ...responseBuilder(
            apiResponseStatusCode[200],
            defaultResponseMessage.UPDATED,
            updatedBusiness,
          ),
          pageLinkWarning:
            "Page linked, but Facebook did not grant " +
            missingScopes.map((s) => REQUIRED_PAGE_SCOPES[s]).join(", ") +
            ". Re-link the page and accept every permission, otherwise lead ads cannot run.",
          missingPermissions: missingScopes,
        });
      }
    } else if (req.body.pageId) {
      // Page is linked but we could not get a Page access token. Keep the link
      // (the user did connect the page) and say so, because in this state Lead
      // Form ads cannot be created and no lead webhook will ever fire.
      updatedBusiness = await businessService.updateBusiness(
        { _id: business._id },
        {
          isFacebookPageLinked: true,
          isPageSubscribe: false,
          pageId: req.body.pageId,
          pageName: req.body.pageName || updatedBusiness.pageName,
        }
      );
      console.warn(
        `⚠️ Business ${business._id}: page ${req.body.pageId} linked without a Page access token — lead forms and lead delivery are disabled until it is re-linked.`,
      );
      return res.status(statusCodes.OK).json({
        ...responseBuilder(
          apiResponseStatusCode[200],
          defaultResponseMessage.UPDATED,
          updatedBusiness,
        ),
        pageLinkWarning:
          "Page linked, but we could not get permission to manage it. Re-link the page and grant the Pages and Leads permissions, otherwise lead ads cannot run.",
      });
    }

    return res
      .status(statusCodes.OK)
      .json(
        responseBuilder(
          apiResponseStatusCode[200],
          defaultResponseMessage.UPDATED,
          updatedBusiness,
        ),
      );
  } catch (error) {
    console.error("Error updating business:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to update business",
      error: error.message,
    });
  }
};

function extractUpdateData(body, businessImage) {
  return {
    businessName: body.businessName,
    userId: body.userId,
    businessCategoryId: body.businessCategoryId,
    servicesId: body.servicesId,
    businessContact: body.businessContact,
    whatsappNumber: body.whatsappNumber,
    stateId: body.stateId,
    cityId: body.cityId,
    websiteLink: body.websiteLink,
    instagramLink: body.instagramLink,
    countryId: body.countryId,
    twitterLink: body.twitterLink,
    youtubeLink: body.youtubeLink,
    facebookLink: body.facebookLink,
    address: body.address,
    tagline: body.tagline,
    businessImage,
    businessEmail: body.businessEmail,
    metaAccessToken: body.metaAccessToken,
    pageId: body.pageId,
    pageName: body.pageName,
    isFacebookPageLinked: body.isFacebookPageLinked,
    pageAccessToken: body.pageAccessToken,
    metaAdAccountId: body.metaAdAccountId,
  };
}

async function handleMetaAccessToken(metaAccessToken) {
  if (!metaAccessToken) return { token: null };
  try {
    const { data } = await axios.get(
      `https://graph.facebook.com/v21.0/oauth/access_token`,
      {
        params: {
          client_id: process.env.clientId,
          client_secret: process.env.clientSecret,
          grant_type: "fb_exchange_token",
          fb_exchange_token: metaAccessToken,
        },
      },
    );
    return { token: data.access_token };
  } catch (error) {
    console.error("Error updating Meta Access Token:", error);
    return {
      error: {
        success: false,
        message: "Failed to update Meta Access Token",
        error: error.response?.data || error.message,
      },
    };
  }
}

/**
 * Permissions the Page token must carry for a Lead Form ad to work end to end.
 * Each one maps to a call the backend makes later; without it that call fails
 * with a Graph error the advertiser cannot act on.
 */
const REQUIRED_PAGE_SCOPES = {
  pages_show_list: "list your Pages",
  pages_read_engagement: "read the Page",
  pages_manage_metadata: "receive leads through the webhook",
  pages_manage_ads: "create the Instant Form",
  leads_retrieval: "read your leads",
};

/**
 * Which of the required permissions this token is actually missing.
 * Returns [] when the check itself could not run — never block a link on it.
 */
async function findMissingScopes(userAccessToken) {
  if (!userAccessToken) return [];
  try {
    const { data } = await axios.get(
      "https://graph.facebook.com/v22.0/debug_token",
      {
        params: { input_token: userAccessToken, access_token: userAccessToken },
        timeout: 8000,
      },
    );
    const granted = new Set(data?.data?.scopes || []);
    if (!granted.size) return [];
    return Object.keys(REQUIRED_PAGE_SCOPES).filter((s) => !granted.has(s));
  } catch (error) {
    console.warn("findMissingScopes failed:", error.message);
    return [];
  }
}

/**
 * Resolve a Page access token for `pageId` using the user's token.
 *
 * Without one the business can never create a Lead Form, subscribe to the
 * leadgen webhook, or receive a single lead — so this tries the direct page
 * read first and then /me/accounts, which returns page tokens for every page
 * the user manages and succeeds in cases where the direct read does not.
 */
async function resolvePageAccessToken(pageId, userAccessToken) {
  if (!pageId || !userAccessToken) return null;

  try {
    const direct = await axios.get(
      `https://graph.facebook.com/v21.0/${pageId}`,
      { params: { fields: "access_token,name", access_token: userAccessToken } },
    );
    if (direct.data?.access_token) {
      return { token: direct.data.access_token, name: direct.data.name || null };
    }
  } catch (error) {
    console.warn(
      `resolvePageAccessToken: direct read failed for ${pageId}:`,
      error.response?.data?.error?.message || error.message,
    );
  }

  try {
    const accounts = await axios.get(
      "https://graph.facebook.com/v21.0/me/accounts",
      { params: { fields: "id,name,access_token", limit: 200, access_token: userAccessToken } },
    );
    const page = (accounts.data?.data || []).find(
      (p) => String(p.id) === String(pageId),
    );
    if (page?.access_token) {
      return { token: page.access_token, name: page.name || null };
    }
    console.warn(
      `resolvePageAccessToken: ${pageId} not among the ${(accounts.data?.data || []).length} pages this user manages`,
    );
  } catch (error) {
    console.warn(
      "resolvePageAccessToken: /me/accounts failed:",
      error.response?.data?.error?.message || error.message,
    );
  }

  return null;
}

async function handlePageSubscription(business, pageId, pageAccessToken) {
  if (business.isPageSubscribe) return {};
  try {
    await axios.post(
      `https://graph.facebook.com/v21.0/${pageId}/subscribed_apps`,
      null,
      {
        params: {
          subscribed_fields: "leadgen",
          access_token: pageAccessToken,
        },
      },
    );
    await businessService.updateBusiness(
      { _id: business._id },
      { isPageSubscribe: true },
    );
    return {};
  } catch (error) {
    console.error("Error subscribing page for leadgen:", error);
    return {
      error: {
        success: false,
        message: "Failed to subscribe page for leadgen",
        error: error.response?.data || error.message,
      },
    };
  }
}

async function handleBusinessManagerAccess(business, pageId, pageAccessToken) {
  if (business.isBmAccessProvidedToAdminBm)
    return { updatedBusiness: business };

  let isCoreLinked = false;
  let isSystemUserAssigned = false;
  let metaManagerId = business.metaManagerId;

  try {
    const clientUserId = await fetchClientUserId(business.metaAccessToken);
    console.log("Client User ID:", clientUserId);
    const clientUserName = await fetchClientUserName(pageAccessToken);
    console.log("Client User Name:", clientUserName);
    const clientEmail = (await fetchClientEmail(business.metaAccessToken)) || business.businessEmail || "noemail@marketingkart.in";
    console.log("Client Email:", clientEmail);

    // Creating the client's OWN Business Manager is only a "nice to have": it is
    // used later to grant the app-owner BM cross-access. The page still runs ads
    // in-app through MarketingKart's own agency BM (process.env.businessId), which
    // Step 1 below assigns independently and does NOT need metaManagerId. Many
    // accounts simply cannot create a BM through the API — Meta returns a generic
    // code-1 "unknown error", or they are already at their Business Manager limit
    // — so this must never block the actual page link.
    try {
      metaManagerId = await ensureBusinessManagerExists(
        clientUserId,
        business.metaAccessToken,
        clientEmail
      );
      console.log("Meta Business Manager ID:", metaManagerId);
    } catch (bmCreateError) {
      console.warn(
        "⚠️ Could not create/fetch client Business Manager (non-blocking):",
        bmCreateError.response?.data?.error?.message || bmCreateError.message,
      );
      metaManagerId = business.metaManagerId || null;
    }

    // Step 1: Assign Page to Business Manager (Core requirement for Agency)
    let bmClaimStatus = "failed";
    try {
      bmClaimStatus = await assignPageToBusinessManager(metaManagerId, pageId, pageAccessToken);
      console.log(`✅ Page assign step done: status=${bmClaimStatus}`);
      isCoreLinked = bmClaimStatus === "linked";
    } catch (coreError) {
      console.error("❌ Core Link Error:", coreError.message);
      throw coreError; // Core step failed
    }

    // Step 2: Provide Access to App Owner Business Manager (Optional but helpful)
    try {
      await provideAccessToAppOwnerBusinessManager(
        metaManagerId,
        business.metaAccessToken,
        pageId
      );
      console.log("✅ Access provided to app owner's Business Manager.");
    } catch (optionalError) {
      console.warn("⚠️ BM access link warning (non-blocking):", optionalError.message);
    }

    // Step 3: Assign User to Page (needed for full BM / ads ops)
    try {
      await assignUserToPage(pageId, pageAccessToken);
      console.log("✅ User assigned to page.");
      isSystemUserAssigned = true;
    } catch (userError) {
      console.error("❌ User Assignment Error:", userError.message);
    }

    if (isCoreLinked && isSystemUserAssigned) {
      const updatedBusiness = await businessService.updateBusiness(
        { _id: business._id },
        {
          isBmAccessProvidedToAdminBm: true,
          metaMangerId: metaManagerId,
          isFacebookPageLinked: true,
          pageName: clientUserName,
        }
      );
      return { updatedBusiness };
    }

    // Core agency step ok (ya pending) lekin system-user assign nahi hua —
    // app ke liye page linked mark karo; BM flag false rahega for later repair.
    if (isCoreLinked) {
      const updatedBusiness = await businessService.updateBusiness(
        { _id: business._id },
        {
          isBmAccessProvidedToAdminBm: false,
          metaMangerId: metaManagerId,
          isFacebookPageLinked: true,
          pageName: clientUserName,
        }
      );
      return {
        updatedBusiness,
        pending: true,
        pendingMessage: "Page linked to the business, but the advertising user could not be assigned. Complete Page access in Meta Business Settings before using this Page in Ads Manager.",
      };
    }

    // Meta ne request accept kar li but abhi client_pages me nahi aaya — Page
    // admin ko khud Facebook Business Settings me approve karna hoga. Ye fatal
    // nahi hai: page link successful hai, sirf ek manual approval step baaki hai.
    if (bmClaimStatus === "pending") {
      const updatedBusiness = await businessService.updateBusiness(
        { _id: business._id },
        {
          isBmAccessProvidedToAdminBm: false,
          metaMangerId: metaManagerId,
          isFacebookPageLinked: true,
          pageName: clientUserName,
        }
      );
      return {
        updatedBusiness,
        pending: true,
        pendingMessage:
          "Page linked, but Facebook is holding it for manual approval before ads can run on it. Ask whoever manages this Page to open Facebook, go to the Page's settings (or Business Settings > Requests) and approve MarketingKart's access request.",
      };
    }

    throw new Error(`Integration partially failed: CoreLinked=${isCoreLinked}, SystemUserAssigned=${isSystemUserAssigned}`);
  } catch (error) {
    console.error("❌ Meta Integration Final Error:", JSON.stringify(error.response?.data || error.message, null, 2));
    return {
      error: {
        success: false,
        message: error.response?.data?.error?.message || "Failed to manage Business Manager access",
        error: error.response?.data || error.message,
      },
    };
  }
}

async function fetchClientUserId(accessToken) {
  const { data } = await axios.get(
    `https://graph.facebook.com/v21.0/me?access_token=${accessToken}`,
  );
  return data.id;
}

async function fetchClientUserName(accessToken) {
  const { data } = await axios.get(
    `https://graph.facebook.com/v21.0/me?access_token=${accessToken}`,
  );
  return data.name;
}

async function fetchClientEmail(accessToken) {
  try {
    const { data } = await axios.get(
      `https://graph.facebook.com/v21.0/me?fields=email&access_token=${accessToken}`,
    );
    return data.email || null;
  } catch (error) {
    console.warn("Could not fetch email from Graph API:", error.message);
    return null;
  }
}

async function ensureBusinessManagerExists(clientUserId, accessToken, email) {
  const { data } = await axios.get(
    `https://graph.facebook.com/v21.0/${clientUserId}/businesses?access_token=${accessToken}`,
  );
  if (data.data.length > 0) return data.data[0].id;
  const createPayload = {
    name: "MarketingKart Partnered BM",
    vertical: "ADVERTISING",
    timezone_id: 1,
    access_token: accessToken,
  };
  if (email) {
    createPayload.email = email;
  }
  const { data: createResponse } = await axios.post(
    `https://graph.facebook.com/v21.0/${clientUserId}/businesses`,
    createPayload,
  );
  return createResponse.id;
}

// Check karta hai ki page MarketingKart ke apne BM (process.env.businessId) me
// as a client page assigned hai ya nahi. Yahi wo list hai jo "Meta pe show"
// hone ka asli source of truth hai. Handles pagination.
async function isPageInMarketingKartBM(pageId) {
  const marketingKartBmId = process.env.businessId;
  let url = `https://graph.facebook.com/v21.0/${marketingKartBmId}/client_pages`;
  let params = { access_token: process.env.systemUserAccessToken, limit: 200 };
  // 3 page tak paginate karo (600 pages) — safety cap
  for (let i = 0; i < 3; i++) {
    const { data } = await axios.get(url, { params });
    if ((data.data || []).some((item) => String(item.id) === String(pageId))) {
      return true;
    }
    const next = data.paging?.next;
    if (!next) break;
    url = next; // next already includes access_token + cursor
    params = undefined;
  }
  return false;
}

// Marketing Kart BM ke pending_client_pages me page dhoondta hai — jab /agencies
// request Meta ne auto-approve nahi ki, page owner ko Business Settings me
// khud accept karna padta hai tab tak page yahi "pending" state me rehta hai.
async function isPageInMarketingKartPendingBM(pageId) {
  const marketingKartBmId = process.env.businessId;
  try {
    const { data } = await axios.get(
      `https://graph.facebook.com/v21.0/${marketingKartBmId}/pending_client_pages`,
      { params: { access_token: process.env.systemUserAccessToken, limit: 200 } },
    );
    return (data.data || []).some((p) => String(p.id) === String(pageId));
  } catch (pendingErr) {
    console.warn("pending_client_pages check failed:", pendingErr.message);
    return false;
  }
}

/**
 * Asks Meta to add the page to MarketingKart's BM as a client page.
 *
 * Meta auto-approves this when we already hold admin permission on the page;
 * otherwise it lands in pending_client_pages and the page owner has to accept
 * it manually in Business Settings before ads can actually run. This never
 * throws for that case — it returns "pending" so the caller can tell the user
 * exactly what is left to do, instead of the page silently not working later.
 *
 * @returns {Promise<"linked"|"pending">} — throws only for a genuine, unresolved failure.
 */
async function assignPageToBusinessManager(
  metaManagerId,
  pageId,
  pageAccessToken
) {
  try {
    // Idempotency: MarketingKart ke BM me pehle se hai to skip karo (correct BM check).
    if (await isPageInMarketingKartBM(pageId)) {
      console.log("✅ Page already in MarketingKart Business Manager.");
      return "linked";
    }

    console.log("Assigning page to MarketingKart Business Manager agency...", { pageId, metaManagerId });
    await axios.post(`https://graph.facebook.com/v21.0/${pageId}/agencies`, {
      business: process.env.businessId,
      permitted_tasks: ["MANAGE", "ADVERTISE", "ANALYZE"],
      access_token: pageAccessToken,
    });
    console.log("✅ Page /agencies request sent to MarketingKart BM.");
  } catch (error) {
    const errorData = error.response?.data?.error;
    // "Partner Already Has Access" (code 3989 / subcode 1690131) = effectively success
    if (errorData && (errorData.code === 3989 || errorData.error_subcode === 1690131)) {
      console.log("✅ Page already assigned (Meta 3989). Treating as success.");
      return "linked";
    }
    // Duplicate / already-pending request — MarketingKart BM me pehle se pending hai
    if (errorData && (errorData.error_subcode === 1752041 || errorData.code === 200)) {
      if (await isPageInMarketingKartPendingBM(pageId)) {
        console.log("✅ Page already in MarketingKart pending_client_pages — treating agency step as done.");
        return "pending";
      }
    }
    console.error("Error in assignPageToBusinessManager:", JSON.stringify(error.response?.data || error.message));
    throw error;
  }

  // VERIFY: assignment ke baad confirm karo ki page sach me MarketingKart BM me aaya.
  // Meta thoda async hota hai — chhota retry loop.
  for (let attempt = 1; attempt <= 3; attempt++) {
    if (await isPageInMarketingKartBM(pageId)) {
      console.log(`✅ Verified: page MarketingKart BM me show ho raha hai (attempt ${attempt}).`);
      return "linked";
    }
    await new Promise((r) => setTimeout(r, 1500));
  }

  // client_pages me abhi tak nahi aaya — check karo ki pending_client_pages me
  // hai (page owner ka approval baaki hai) ya request Meta ne bilkul drop ki.
  if (await isPageInMarketingKartPendingBM(pageId)) {
    console.warn(`⚠️ Page ${pageId} pending_client_pages me hai — page owner ko Business Settings > Requests me approve karna hoga.`);
    return "pending";
  }

  throw new Error(
    "The page was sent to Meta, but it is not showing in the MarketingKart Business Manager yet. The page owner has not accepted the request, or a permission is missing."
  );
}

async function provideAccessToAppOwnerBusinessManager(
  metaManagerId,
  accessToken,
  pageId,
) {
  try {
    const { data } = await axios.get(
      `https://graph.facebook.com/v21.0/${process.env.businessId}/client_pages`,
      {
        params: { access_token: accessToken },
      },
    );
    if (data.data.some((item) => item.id === pageId)) return;
    await axios.post(
      `https://graph.facebook.com/v21.0/${process.env.businessId}/managed_businesses`,
      {
        existing_client_business_id: metaManagerId,
        access_token: accessToken,
      },
    );
  } catch (error) {
    console.error("Error providing access to Business Manager:", error);
    throw error;
  }
}

async function assignUserToPage(pageId, pageAccessToken) {
  const { ensurePageAdvertisingAccess } = require("../helpers/pageAdvertisingAccess");
  // Approved operators for our agency. Environment overrides support other portfolios.
  const agencyDefaults = process.env.businessId === "1358761842252447"
    ? { systemUserId: "122094628869460187", advertiserIds: "122119306167405341" }
    : { systemUserId: process.env.assignUserId, advertiserIds: "" };
  return ensurePageAdvertisingAccess({
    pageId,
    pageAccessToken,
    systemUserAccessToken: process.env.systemUserAccessToken,
    businessId: process.env.businessId,
    userIds: [
      process.env.META_PAGE_SYSTEM_USER_ID || agencyDefaults.systemUserId,
      ...(process.env.META_PAGE_ADVERTISER_USER_IDS ?? agencyDefaults.advertiserIds).split(",").map(id => id.trim()).filter(Boolean),
    ],
  });
}

exports.getByIdBusiness = async (req, res) => {
  // const url = `https://graph.facebook.com/oauth/access_token_info?access_token=${req.bussiness?.metaAccessToken}`;

  // const response = await new Promise((resolve, reject) => {
  //   https
  //     .get(url, (resHttp) => {
  //       let data = "";
  //       resHttp.on("data", (chunk) => (data += chunk));
  //       resHttp.on("end", () => {
  //         try {
  //           const parsedData = JSON.parse(data);
  //           resolve(parsedData);
  //         } catch (error) {
  //           reject(error);
  //         }
  //       });
  //     })
  //     .on("error", (error) => reject(error));
  // });

  // if (req.bussiness.metaAccessToken) {
  //   console.log(req.bussiness.metaAccessToken);
  //   const response = await axios.post(
  //     `https://graph.facebook.com/v21.0/299039119952016/instagram_accounts?access_token=<removed>&fields=id,username,profile_pic`
  //   );
  //   console.log("Response Data:", response.data);
  // }

  // req.bussiness._doc.isPageAccessTokenActive = true;
  // req.bussiness._doc.isMetaAccessTokenActive = true;
  // if (response?.error) {
  //   req.bussiness._doc.isMetaAccessTokenActive = false;
  // }
  req.bussiness._doc.is_instagram_account_associates = null;
  return res
    .status(statusCodes.OK)
    .json(
      responseBuilder(
        apiResponseStatusCode[200],
        defaultResponseMessage?.FETCHED,
        req.bussiness,
      ),
    );
};

exports.disableBusiness = async (req, res) => {
  const getBusinessById = req.bussiness;
  const updateDisable = await businessService.disableBusiness(getBusinessById);
  let message = updateDisable.disable
    ? defaultResponseMessage?.DISABLED
    : defaultResponseMessage?.ENABLED;

  return res
    .status(statusCodes.OK)
    .json(responseBuilder(apiResponseStatusCode[200], message));
};

exports.getAllBusinessByUserId = async (req, res) => {
  const targetUserId = req.params?.userId || req.user?._id || req.query?.userId;
  const user = req.user || (await userModel.findById(targetUserId));
  const getAll = await businessService.getAllBusinessByUserId(user || { _id: targetUserId });

  // Auto-backfill pageName for any linked business that is missing it
  for (const b of getAll) {
    if (b.pageId && !b.pageName) {
      const token = b.pageAccessToken || b.metaAccessToken;
      if (token) {
        try {
          const { data } = await axios.get(
            `https://graph.facebook.com/v21.0/${b.pageId}?fields=name&access_token=${token}`,
            { timeout: 3000 }
          );
          if (data && data.name) {
            b.pageName = data.name;
            await businessModel.findByIdAndUpdate(b._id, { pageName: data.name });
          }
        } catch (_) {}
      }
    }
  }

  return res
    .status(statusCodes.OK)
    .json(
      responseBuilder(
        apiResponseStatusCode[200],
        defaultResponseMessage?.FETCHED,
        getAll,
      ),
    );
};

exports.getBusinessListForAdmin = async (req, res) => {
  const {
    page = 1,
    businessName,
    sort,
    disable,
    businessCategoryId,
    cityId,
    staffId,
    startDate,
    endDate,
    status
  } = req.query;
  const limit = 20;
  const skip = (page - 1) * limit;
  let query = {};

  if (businessName) {
    query.businessName = new RegExp(businessName, "i");
  }
  if (disable !== undefined) {
    query.disable = disable;
  }
  if (businessCategoryId) {
    query.businessCategoryId = businessCategoryId;
  }
  if (cityId) {
    query.cityId = cityId;
  }
  if (staffId) {
    query.assignedStaff = staffId;
  }
  if (status) {
    query.status = status;
  }
  if (startDate && endDate) {
    query.createdAt = {
      $gte: new Date(startDate),
      $lte: new Date(endDate),
    };
  }

  const getAll = await businessModel
    .find(query)
    .populate("userId")
    .populate({ path: "assignedStaff", populate: { path: "userId", select: "name email mobile" } })
    .populate("statusUpdatedBy", "name image mobile")
    .sort({ createdAt: parseInt(sort) || -1 })
    .skip(skip)
    .limit(limit);

  const totalCount = await businessModel.countDocuments(query);
  const pageCount = Math.ceil(totalCount / limit);

  return res
    .status(statusCodes.OK)
    .json(
      responseBuilder(
        apiResponseStatusCode[200],
        defaultResponseMessage?.FETCHED,
        getAll,
        pageCount,
      ),
    );
};

exports.getBusinessIdForAdmin = async (req, res) => {
  const { businessId } = req.query;
  let data = await businessService.getBusinessByIdForAdmin(businessId);
  return res
    .status(statusCodes.OK)
    .json(
      responseBuilder(
        apiResponseStatusCode[200],
        defaultResponseMessage?.FETCHED,
        data,
      ),
    );
};

exports.getUsersAllBusinessList = async (req, res) => {
  try {
    // const {page} = req.query
    // const skip = page?(page-1)*20:0
    console.log(req.user._id);
    const businessList = await permissionModel.aggregate([
      {
        $match: { userId: req.user._id },
      },
      {
        $lookup: {
          from: "businesses", // Replace 'businesses' with your actual business model collection name
          localField: "businessId",
          foreignField: "_id",
          as: "businessData",
        },
      },
      {
        $unwind: "$businessData",
      },
      {
        $addFields: {
          "businessData.roleName": "$roleName",
          "businessData.permissions": "$permissions",
        },
      },
      {
        $replaceRoot: { newRoot: "$businessData" },
      },
    ]);

    return res
      .status(statusCodes.OK)
      .json(
        responseBuilder(
          apiResponseStatusCode[200],
          defaultResponseMessage?.FETCHED,
          businessList,
        ),
      );
  } catch (error) {
    return res.status(500).send({ success: false, message: error.message });
  }
};

exports.unLinkPage = async (req, res) => {
  try {
    const { businessId } = req.body;
    // Unlinking wipes the page tokens, so it is the owner's (or an admin's) call, nobody else's.
    if (!(await canAccessBusiness(req.authUser || req.user, businessId, { ownerOnly: true }))) {
      return res.status(404).json({
        success: false,
        message: "Business not found",
      });
    }
    await businessModel.findByIdAndUpdate(
      {
        _id: businessId,
      },
      {
        pageId: "",
        pageAccessToken: "",
        pageName: "",
        metaAccessToken: "",
        isPageSubscribe: false,
        isBmAccessProvidedToAdminBm: false,
        isFacebookPageLinked: false,
      },
      { new: true },
    );
    return res.status(200).json({
      success: true,
      message: "unlink Page Successfully",
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

exports.updateBusinessStatus = async (req, res) => {
  // The admin panel sends businessId in the body; older callers put it in the query.
  const businessId = req.query.businessId || req.body.businessId;
  const { status } = req.body;
  try {
    const updatedBusiness = await businessModel.findByIdAndUpdate(
      businessId,
      { 
        status: status,
        ...(status && {
          statusUpdatedAt: new Date(),
          statusUpdatedBy: req.user?._id || req.body?.userId // fallback if user not in req
        })
      },
      { new: true },
    );
    if (!updatedBusiness) {
      return res.status(404).json({
        success: false,
        message: "Business not found",
      });
    }
    res.status(200).json({
      success: true,
      message: "Status updated successfully",
      data: updatedBusiness,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

exports.addBusinessFollowUp = async (req, res) => {
  const { id } = req.query;
  const { scheduledTime, notes } = req.body;

  try {
    const updatedBusiness = await businessModel.findByIdAndUpdate(
      id,
      {
        $push: {
          followUps: {
            scheduledTime,
            notes,
          },
        },
      },
      { new: true },
    );

    if (!updatedBusiness) {
      return res.status(404).json({
        success: false,
        message: "Business not found",
      });
    }

    res.status(200).json({
      success: true,
      message: "Note added successfully",
      data: updatedBusiness,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

exports.deleteBusinessFollowUp = async (req, res) => {
  const { businessId, noteId } = req.query;

  try {
    const updatedBusiness = await businessModel.findByIdAndUpdate(
      businessId,
      {
        $pull: {
          followUps: { _id: noteId },
        },
      },
      { new: true },
    );

    if (!updatedBusiness) {
      return res.status(404).json({
        success: false,
        message: "Business not found",
      });
    }

    res.status(200).json({
      success: true,
      message: "Note deleted successfully",
      data: updatedBusiness,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

exports.deleteBusiness = async (req, res) => {
  const { businessId } = req.query;

  try {
    const data = await businessModel.findByIdAndDelete(businessId);

    if (!data) {
      return res.status(404).json({
        success: false,
        message: "Business not found",
      });
    }

    res.status(200).json({
      success: true,
      message: "Business deleted successfully",
      data: data,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

exports.assignBusiness = async (req, res) => {
  const { businessId, staffId } = req.query;
  try {
    const updatedBusiness = await businessModel.findByIdAndUpdate(
      businessId,
      { assignedStaff: staffId || null },
      { new: true },
    ).populate('assignedStaff');

    if (!updatedBusiness) {
      return res.status(404).json({
        success: false,
        message: "Business not found",
      });
    }

    res.status(200).json({
      success: true,
      message: "Staff assigned successfully",
      data: updatedBusiness,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

exports.linkMetaAd = async (req, res) => {
  try {
    let { metaId, businessIdentifier, pageName } = req.body;

    console.log("linkMetaAd Request received:", { metaId, businessIdentifier, pageName });

    // Trim whitespace if they are strings
    if (typeof metaId === 'string') metaId = metaId.trim();
    if (typeof businessIdentifier === 'string') businessIdentifier = businessIdentifier.trim();
    if (typeof pageName === 'string') pageName = pageName.trim();

    if (!metaId || !businessIdentifier) {
      return res.status(statusCodes["Bad Request"]).json({
        success: false,
        message: `Missing required fields: ${!metaId ? 'metaId ' : ''}${!businessIdentifier ? 'businessIdentifier' : ''}`.trim(),
      });
    }

    const accessToken = process.env.systemUserAccessToken;
    if (!accessToken) {
      return res.status(500).json({
        success: false,
        message: "systemUserAccessToken is not configured on the server",
      });
    }

    // 1. Find the Business by phone number or name
    let business;
    if (/^\d+$/.test(businessIdentifier)) {
      const phoneNum = parseInt(businessIdentifier);
      business = await businessModel
        .findOne({
          $or: [{ businessContact: phoneNum }, { whatsappNumber: phoneNum }],
        })
        .sort({ createdAt: -1 });
    } else {
      business = await businessModel
        .findOne({
          businessName: new RegExp(businessIdentifier, "i"),
        })
        .sort({ createdAt: -1 });
    }

    if (!business) {
      return res.status(404).json({
        success: false,
        message: `Business not found with phone or name matching "${businessIdentifier}"`,
      });
    }

    // 2. Fetch the Meta ID to auto-detect creatives
    let videoId = null;
    let thumbnailUrl = null;
    let fullImageUrl = null;
    let campaignName = "Manually Linked Campaign";
    let isVideo = false;

    let metaRes;
    let adCreativeId = null;

    try {

      // Try as Campaign/AdSet first
      try {
        metaRes = await axios.get(
          `https://graph.facebook.com/v22.0/${metaId}?access_token=${accessToken}&fields=name,status,campaign_id,adset_id,ads{id,name,campaign_id,adset_id,creative{id,effective_object_story_id,video_id,image_url,image_hash,thumbnail_url,object_story_spec}}`,
        );
      } catch (err) {
        console.log("linkMetaAd: Not a campaign/adset, trying as Ad ID...", err?.response?.data?.error?.message || err.message);
      }

      if (
        metaRes &&
        metaRes.data &&
        metaRes.data.ads &&
        metaRes.data.ads.data &&
        metaRes.data.ads.data.length > 0
      ) {
        campaignName = metaRes.data.name || campaignName;
        const ad = metaRes.data.ads.data[0];
        if (ad.creative) {
          videoId = ad.creative.video_id;
          adCreativeId = ad.creative.id;
          fullImageUrl = ad.creative.image_url;
          thumbnailUrl = ad.creative.thumbnail_url;
        }
      } else if (metaRes && metaRes.data && metaRes.data.name) {
        // It's a valid campaign/adset but has no ads yet
        campaignName = metaRes.data.name;
      } else {
        // Try fetching as Ad directly
        try {
          const adRes = await axios.get(
            `https://graph.facebook.com/v22.0/${metaId}?access_token=${accessToken}&fields=name,campaign_id,adset_id,creative{id,effective_object_story_id,video_id,image_url,image_hash,thumbnail_url,object_story_spec}`,
          );
          metaRes = adRes;
          campaignName = adRes.data.name || campaignName;
          if (adRes.data.creative) {
            videoId = adRes.data.creative.video_id;
            adCreativeId = adRes.data.creative.id;
            fullImageUrl = adRes.data.creative.image_url;
            thumbnailUrl = adRes.data.creative.thumbnail_url;
          }
        } catch (adErr) {
          console.log("linkMetaAd: Could not fetch as Ad either:", adErr?.response?.data?.error?.message || adErr.message);
        }
      }

      // If we have full image URL, use it; otherwise try to get full image from creative
      if (!fullImageUrl && adCreativeId) {
        try {
          const creativeRes = await axios.get(
            `https://graph.facebook.com/v22.0/${adCreativeId}?access_token=${accessToken}&fields=image_url,thumbnail_url,object_story_spec`,
          );
          fullImageUrl = creativeRes.data.image_url || creativeRes.data.thumbnail_url;

          // Try to extract image from object_story_spec
          if (!fullImageUrl && creativeRes.data.object_story_spec) {
            const spec = creativeRes.data.object_story_spec;
            if (spec.link_data && spec.link_data.picture) {
              fullImageUrl = spec.link_data.picture;
            }
          }
        } catch (creativeErr) {
          // Ignore creative fetch errors
        }
      }

      // Final fallback: use thumbnail_url if no full image found
      if (!fullImageUrl) {
        fullImageUrl = thumbnailUrl;
      }
    } catch (apiError) {
      console.error("linkMetaAd Meta API error:", apiError?.response?.data || apiError.message);
      // Don't block linking - continue without image
    }

      // Extract real Meta AD id (webhook matches mainAdId === ad_id)
      let resolvedAdId = null;
      let adsetId = null;
      if (metaRes?.data?.ads?.data?.[0]?.id) {
        resolvedAdId = metaRes.data.ads.data[0].id;
        adsetId =
          metaRes.data.ads.data[0].adset_id ||
          metaRes.data.id ||
          null;
        campaignName =
          metaRes.data.ads.data[0].name || metaRes.data.name || campaignName;
      } else if (metaRes?.data?.adset_id && metaRes?.data?.creative) {
        // metaId was already an Ad
        resolvedAdId = metaRes.data.id || metaId;
        adsetId = metaRes.data.adset_id;
      }

      // Extract adset_id if not yet resolved
      if (!adsetId) {
        if (metaRes?.data?.adset_id) {
          adsetId = metaRes.data.adset_id;
        } else if (metaRes?.data?.ads?.data?.[0]?.adset_id) {
          adsetId = metaRes.data.ads.data[0].adset_id;
        } else if (metaRes?.data?.id) {
          // If metaId was a campaign, query its adsets + first ad
          try {
            const adsetsRes = await axios.get(
              `https://graph.facebook.com/v22.0/${metaId}/adsets?access_token=${accessToken}&fields=id`,
            );
            if (adsetsRes.data?.data?.length > 0) {
              adsetId = adsetsRes.data.data[0].id;
            }
          } catch (e) {
            console.log("Could not fetch adsets from campaign");
          }
          if (!resolvedAdId) {
            try {
              const adsRes = await axios.get(
                `https://graph.facebook.com/v22.0/${metaId}/ads?access_token=${accessToken}&fields=id,name,adset_id&limit=1`,
              );
              if (adsRes.data?.data?.[0]?.id) {
                resolvedAdId = adsRes.data.data[0].id;
                adsetId = adsRes.data.data[0].adset_id || adsetId;
                campaignName = adsRes.data.data[0].name || campaignName;
              }
            } catch (e) {
              console.log("Could not fetch ads from campaign");
            }
          }
        }
      }

      // Direct ad fetch path may not have set resolvedAdId
      if (!resolvedAdId && metaRes?.data?.creative) {
        resolvedAdId = metaRes.data.id || metaId;
      }
      if (!resolvedAdId) {
        // Last resort: if admin pasted an ad id that was fetched in the Ad branch
        try {
          const adOnly = await axios.get(
            `https://graph.facebook.com/v22.0/${metaId}?access_token=${accessToken}&fields=id,name,adset_id,campaign_id`,
          );
          if (adOnly.data?.id && adOnly.data?.adset_id) {
            resolvedAdId = adOnly.data.id;
            adsetId = adOnly.data.adset_id || adsetId;
            campaignName = adOnly.data.name || campaignName;
          }
        } catch (_e) {
          /* ignore */
        }
      }

      if (!resolvedAdId) {
        return res.status(400).json({
          success: false,
          message:
            "Could not resolve a Meta Ad ID from the provided ID. Paste the Ad ID (not only campaign/ad set) so Form Leads can match.",
        });
      }
      
      if (!adsetId && metaRes?.data?.id) {
          adsetId = metaRes.data.id; // fallback
      }
      
      // Fetch budget and targeting if adsetId is found
      let fetchedBudget = 150;
      let targetingData = {};
      try {
        let budgetAdSetId = adsetId || metaId; // try metaId as fallback
        const adsetRes = await axios.get(
          `https://graph.facebook.com/v22.0/${budgetAdSetId}?access_token=${accessToken}&fields=daily_budget,lifetime_budget,targeting`,
        );
        if (adsetRes.data.daily_budget) {
          fetchedBudget = parseInt(adsetRes.data.daily_budget) / 100;
        } else if (adsetRes.data.lifetime_budget) {
          fetchedBudget = parseInt(adsetRes.data.lifetime_budget) / 100;
        }
        
        // Parse targeting
        if (adsetRes.data.targeting) {
             const targeting = adsetRes.data.targeting;
             if (targeting.geo_locations) targetingData.location = targeting.geo_locations;
             if (targeting.age_min) targetingData.ageRangeFrom = targeting.age_min;
             if (targeting.age_max) targetingData.ageRangeTo = targeting.age_max;
             if (targeting.genders) {
                 targetingData.audienceGender = targeting.genders.map(g => g === 1 ? "Male" : (g === 2 ? "Female" : g));
             }
             if (targeting.flexible_spec && targeting.flexible_spec.length > 0) {
                 let interests = [];
                 targeting.flexible_spec.forEach(spec => {
                     if (spec.interests) {
                         interests.push(...spec.interests.map(i => ({ name: i.name, id: i.id })));
                     }
                 });
                 targetingData.interest = interests;
             }
         }
      } catch (budgetErr) {
        // Not an adset or no permission, fallback to 150
        console.log("linkMetaAd: Could not fetch budget/targeting, defaulting to 150");
      }

    if (videoId) isVideo = true;

    const finalPageName = pageName || business.businessName;

    // Re-host Meta's temporary signed URL to permanent storage — Meta's own URL expires within hours
    if (fullImageUrl) {
      const hostedImageUrl = await uploadUrlToBucket(fullImageUrl, "MARKETINGKART/IMAGE/META/");
      if (hostedImageUrl) fullImageUrl = hostedImageUrl;
    }

    // 3. Create/Update InternalCampaignModel Record — store real Meta AD id for webhooks
    // Looked up rather than hardcoded so the imported campaign lands on the ad
    // type this database actually has.
    const importedAdTypeId = await findAdTypeIdByKind(AD_KIND.LEAD_FORM);
    const campaignData = {
      mainAdId: resolvedAdId,
      metaAdId: resolvedAdId,
      businessId: business._id,
      ...(importedAdTypeId ? { addTypeId: importedAdTypeId } : {}),
      title: campaignName,
      pageName: finalPageName,
      status: "ACTIVE",
      paymentStatus: "APPROVED",
      facebookAdSetId: adsetId,
      isFacebookAdEnabled: true,

      isInstaAdEnabled: true,
      thambnail: fullImageUrl || null,
      image: fullImageUrl ? [fullImageUrl] : [],
      startDate: new Date().toISOString(),
      dailyBudget: fetchedBudget,
      totalBudget: fetchedBudget,
      facebookBudget: fetchedBudget,
      createdAt: new Date(),
      updatedAt: new Date(),
      ...targetingData
    };

    if (isVideo) {
      campaignData.videoId = videoId;
    }

    let existing = await internalCampaignModel.findOne({
      $or: [{ mainAdId: resolvedAdId }, { metaAdId: resolvedAdId }, { mainAdId: metaId }],
    });
    if (existing) {
      await internalCampaignModel.updateOne(
        { _id: existing._id },
        { $set: campaignData },
      );
    } else {
      existing = await internalCampaignModel.create(campaignData);
    }
    
    // Do NOT bulk-import all page Instant Form leads onto a newly linked ad.
    // That incorrectly attributes historical leadgen leads to WhatsApp/CTWA ads
    // and inflates mobile app lead counts with unrelated "fake" data.
    // Lead attribution should only come from webhooks / ad_id-matched sync.

    return res.status(200).json({
      success: true,
      message: `Ad linked successfully to "${business.businessName}" as "${finalPageName}"`,
      data: {
        businessName: business.businessName,
        businessId: business._id,
        metaId,
        campaignName,
        pageName: finalPageName,
        isVideo,
      },
    });
  } catch (error) {
    console.error("linkMetaAd Error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to link Meta Ad",
      error: error.message,
    });
  }
};

/**
 * Retry BM assignment + leadgen webhook for an already-saved page.
 * Use when pageId/tokens exist but isBmAccessProvidedToAdminBm is false.
 * If tokens are expired, returns 401 with message to re-link from app.
 */
exports.repairFacebookPageLink = async (req, res) => {
  try {
    const { businessId } = req.body;
    if (!businessId) {
      return res.status(400).json({ success: false, message: "businessId required" });
    }

    const business = await businessModel.findById(businessId);
    if (!business) {
      return res.status(404).json({ success: false, message: "Business not found" });
    }
    if (!business.pageId || !business.pageAccessToken) {
      return res.status(400).json({
        success: false,
        message: "Page ID ya pageAccessToken missing — user ko app se dubara Connect Page karna hoga.",
      });
    }

    // Token alive?
    try {
      await axios.get(`https://graph.facebook.com/v21.0/me`, {
        params: { access_token: business.pageAccessToken },
      });
    } catch (tokenErr) {
      const msg = tokenErr.response?.data?.error?.message || tokenErr.message;
      return res.status(401).json({
        success: false,
        message: "Facebook token expire/invalid hai. User ko app me Unlink → Connect Page karna hoga.",
        error: msg,
      });
    }

    // Re-run subscription (reset flag so it retries)
    await businessService.updateBusiness({ _id: business._id }, { isPageSubscribe: false });
    const subResult = await handlePageSubscription(business, business.pageId, business.pageAccessToken);
    if (subResult.error) {
      console.warn("repair: page subscription warning:", subResult.error.message);
    }

    // Re-run BM assignment
    await businessService.updateBusiness(
      { _id: business._id },
      { isBmAccessProvidedToAdminBm: false },
    );
    const bmResult = await handleBusinessManagerAccess(
      business,
      business.pageId,
      business.pageAccessToken,
    );

    if (bmResult.error) {
      await businessService.updateBusiness(
        { _id: business._id },
        { isFacebookPageLinked: false, isBmAccessProvidedToAdminBm: false },
      );
      return res.status(422).json({
        success: false,
        message: "BM assignment dubara fail hua",
        error: bmResult.error.message,
      });
    }

    if (bmResult.pending) {
      return res.status(200).json({
        success: true,
        message: bmResult.pendingMessage,
        data: bmResult.updatedBusiness,
      });
    }

    const pageName = await fetchClientUserName(business.pageAccessToken).catch(() => business.pageName);
    const updated = await businessService.updateBusiness(
      { _id: business._id },
      { isFacebookPageLinked: true, pageName: pageName || business.pageName },
    );

    return res.status(200).json({
      success: true,
      message: "Facebook page link repair successful — Meta BM me assign ho gaya.",
      data: updated,
    });
  } catch (error) {
    console.error("repairFacebookPageLink Error:", error);
    return res.status(500).json({
      success: false,
      message: "Repair failed",
      error: error.message,
    });
  }
};

// Fields an admin needs to tell businesses apart when a lookup matches more than one.
const FORCE_LINK_CANDIDATE_FIELDS = "_id businessName businessContact whatsappNumber";
const FORCE_LINK_MAX_CANDIDATES = 20;
// A business _id as the admin copies it from the panel: exactly 24 hex characters.
const BUSINESS_ID_PATTERN = /^[a-f\d]{24}$/i;
const PAGE_ID_PATTERN = /^\d{5,25}$/;

/**
 * The active businesses a force-link request points at: an explicit businessId, a phone number
 * (any formatting, with or without 91), or the exact business name. Never a disabled business.
 * Returns up to FORCE_LINK_MAX_CANDIDATES + 1 so the caller can tell "20" from "more than 20".
 */
async function findForceLinkCandidates(businessId, identifier) {
  const active = { disable: { $ne: true } };
  if (businessId) {
    return businessModel.find({ _id: businessId, ...active }).select(FORCE_LINK_CANDIDATE_FIELDS).limit(1).lean();
  }

  const digits = identifier.replace(/\D/g, "");
  let filter;
  if (/^[\d\s()+.-]+$/.test(identifier) && digits.length >= 10) {
    const d10 = digits.slice(-10);
    const phones = [Number(d10), Number(`91${d10}`)];
    filter = { $or: [{ businessContact: { $in: phones } }, { whatsappNumber: { $in: phones } }] };
  } else {
    filter = { businessName: { $regex: `^${escapeRegex(identifier, 200)}$`, $options: "i" } };
  }
  return businessModel
    .find({ ...filter, ...active })
    .select(FORCE_LINK_CANDIDATE_FIELDS)
    .sort({ createdAt: -1 })
    .limit(FORCE_LINK_MAX_CANDIDATES + 1)
    .lean();
}

exports.forceLinkFacebookPage = async (req, res) => {
  try {
    const { businessIdentifier, pageName, metaAccessToken } = req.body;
    const identifier = businessIdentifier != null ? String(businessIdentifier).trim() : "";
    // The panel has one "Business Phone or Name" box, so a business ID typed there counts as businessId:
    // that is how an admin settles an ambiguous phone or name.
    const businessId =
      req.body.businessId != null && req.body.businessId !== ""
        ? String(req.body.businessId).trim()
        : BUSINESS_ID_PATTERN.test(identifier)
          ? identifier
          : "";
    const requestedPageId = req.body.pageId != null ? String(req.body.pageId).trim() : "";
    const cleanPageName = pageName != null ? String(pageName).trim() : "";
    const dryRun = req.body.dryRun === true || req.body.dryRun === "true";

    if (!businessId && !identifier) {
      return res.status(400).json({
        success: false,
        message: "businessId or businessIdentifier (phone/name) is required",
      });
    }
    if (businessId && !BUSINESS_ID_PATTERN.test(businessId)) {
      return res.status(400).json({ success: false, message: "Invalid businessId" });
    }
    if (!dryRun) {
      if (!cleanPageName) {
        return res.status(400).json({
          success: false,
          message: "pageName is required",
        });
      }
      if (requestedPageId && !PAGE_ID_PATTERN.test(requestedPageId)) {
        return res.status(400).json({
          success: false,
          message: "pageId must be the numeric Facebook Page ID",
        });
      }
    }

    // 1. Find exactly one active business
    const matches = await findForceLinkCandidates(businessId, identifier);
    if (!matches.length) {
      return res.status(404).json({
        success: false,
        message: businessId
          ? "Business not found, or it is disabled"
          : `No active business found matching "${identifier}". Use a 10-digit phone number or the exact business name.`,
      });
    }
    if (matches.length > 1) {
      // The panel shows only the message, so it names the businesses and their IDs.
      const shown = matches.slice(0, FORCE_LINK_MAX_CANDIDATES);
      const count = matches.length > FORCE_LINK_MAX_CANDIDATES ? `More than ${FORCE_LINK_MAX_CANDIDATES}` : matches.length;
      const listed = shown
        .slice(0, 5)
        .map((m) => `"${m.businessName || "Unnamed"}" (${m._id})`)
        .join(", ");
      return res.status(409).json({
        success: false,
        message: `${count} businesses match "${identifier}": ${listed}${shown.length > 5 ? ", ..." : ""}. Enter the business ID in place of the phone or name.`,
        candidates: shown.map((m) => ({
          _id: m._id,
          businessName: m.businessName,
          businessContact: m.businessContact,
          whatsappNumber: m.whatsappNumber,
        })),
      });
    }

    const business = await businessModel.findById(matches[0]._id);
    if (!business) {
      return res.status(404).json({ success: false, message: "Business not found, or it is disabled" });
    }

    if (dryRun) {
      return res.status(200).json({
        success: true,
        dryRun: true,
        message: `Matched "${business.businessName}". Nothing was changed.`,
        data: {
          businessId: business._id,
          businessName: business.businessName,
          businessContact: business.businessContact,
          whatsappNumber: business.whatsappNumber,
          pageId: business.pageId,
          pageName: business.pageName,
          isFacebookPageLinked: business.isFacebookPageLinked,
          isPageSubscribe: business.isPageSubscribe,
        },
      });
    }

    // The panel's Page ID box is optional: without one, re-link the Page already on the business.
    const pageId = requestedPageId || String(business.pageId || "").trim();
    if (!PAGE_ID_PATTERN.test(pageId)) {
      return res.status(400).json({
        success: false,
        message: `"${business.businessName}" has no Facebook Page ID on record. Enter the Page ID.`,
      });
    }

    // 2. The owner's Facebook login: a fresh one from the request (exchanged for a long-lived token)
    //    or the one already stored on the business.
    let ownerToken = business.metaAccessToken || null;
    let newMetaAccessToken = null;
    if (metaAccessToken) {
      const exchanged = await handleMetaAccessToken(String(metaAccessToken).trim());
      if (exchanged.error || !exchanged.token) {
        return res.status(400).json({
          success: false,
          message: "Facebook did not accept this access token. Nothing was changed.",
          error: exchanged.error?.error || null,
        });
      }
      newMetaAccessToken = exchanged.token;
      ownerToken = exchanged.token;
    }

    // 3. A Page token for the new page. The old token belongs to the old page, so it never carries
    //    over to a different page.
    const pageChanged = String(business.pageId || "") !== pageId;
    const resolved = ownerToken ? await resolvePageAccessToken(pageId, ownerToken) : null;
    const pageAccessToken = resolved?.token || (pageChanged ? null : business.pageAccessToken || null);

    const updateData = {
      isFacebookPageLinked: true,
      pageName: cleanPageName,
      pageId,
      pageAccessToken,
      isPageSubscribe: false,
    };
    if (pageChanged) {
      // Business Manager access was granted for the old page.
      updateData.isBmAccessProvidedToAdminBm = false;
    }
    if (newMetaAccessToken) {
      updateData.metaAccessToken = newMetaAccessToken;
    }

    await businessModel.updateOne({ _id: business._id }, { $set: updateData });
    console.log(
      `forceLinkFacebookPage: admin ${(req.authUser || req.user)?._id} linked page ${pageId} to business ${business._id}` +
        (pageChanged ? ` (was ${business.pageId || "none"})` : ""),
    );

    // 4. Subscribe the page to leads; isPageSubscribe is true only when Meta accepted it.
    let isPageSubscribe = false;
    let subscribeWarning = null;
    if (!pageAccessToken) {
      subscribeWarning = ownerToken
        ? "Could not get a Page token from the business's Facebook login (it may have expired or may not manage this Page), so the Page is not receiving leads. Have the owner re-link the Page from the app, or send a metaAccessToken of a Page admin."
        : "The business has no Facebook login, so the Page is not receiving leads. Have the owner re-link the Page from the app, or send a metaAccessToken of a Page admin.";
    } else {
      const subscription = await handlePageSubscription(
        { _id: business._id, isPageSubscribe: false },
        pageId,
        pageAccessToken,
      );
      if (subscription.error) {
        const reason = String(subscription.error.error?.error?.message || subscription.error.message).replace(/\.+$/, "");
        subscribeWarning = `Facebook refused to send this Page's leads to MarketingKart: ${reason}. Have the owner re-link the Page from the app.`;
      } else {
        isPageSubscribe = true;
      }
    }

    // Leads are routed by pageId alone, so another business still holding this Page (e.g. one an
    // earlier fuzzy match linked by mistake) may keep receiving them. Say so; never unlink it here.
    // The link is already saved, so a failed lookup only drops the warning.
    const pageAlsoLinkedTo = (
      await businessModel
        .find({ pageId, _id: { $ne: business._id } })
        .select("_id businessName")
        .limit(5)
        .lean()
        .catch(() => [])
    ).map((b) => ({ _id: b._id, businessName: b.businessName }));
    const sharedWarning = pageAlsoLinkedTo.length
      ? `This Page is also linked to ${pageAlsoLinkedTo.map((b) => `"${b.businessName || "Unnamed"}" (${b._id})`).join(", ")}, which may still receive its leads.`
      : null;
    const pageLinkWarning = [subscribeWarning, sharedWarning].filter(Boolean).join(" ") || null;

    const linkedMessage = subscribeWarning
      ? `Facebook Page "${cleanPageName}" linked to "${business.businessName}", but it is not receiving leads yet. ${subscribeWarning}`
      : `Facebook Page "${cleanPageName}" successfully forced-linked to "${business.businessName}".`;

    return res.status(200).json({
      success: true,
      message: sharedWarning ? `${linkedMessage} ${sharedWarning}` : linkedMessage,
      data: {
        businessId: business._id,
        businessName: business.businessName,
        pageName: cleanPageName,
        pageId,
        isPageSubscribe,
        hasPageAccessToken: Boolean(pageAccessToken),
      },
      ...(pageLinkWarning ? { pageLinkWarning } : {}),
      ...(pageAlsoLinkedTo.length ? { pageAlsoLinkedTo } : {}),
    });
  } catch (error) {
    console.error("forceLinkFacebookPage Error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to force link Facebook page",
      error: error.message,
    });
  }
};

