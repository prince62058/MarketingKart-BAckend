const mongoose = require("mongoose");
const XLSX = require("xlsx");
const whatsappCampaignModel = require("../models/whatsappCampaignModel");
const whatsappMessageModel = require("../models/whatsappMessageModel");
const whatsappQueue = require("../queues/whatsappQueue");

const buildOwnedQuery = ({ createdBy, isAdmin = false, businessId } = {}) => {
  const query = {};
  if (businessId) {
    query.businessId = mongoose.Types.ObjectId.isValid(businessId)
      ? new mongoose.Types.ObjectId(businessId)
      : businessId;
  }
  if (createdBy && !isAdmin) {
    query.createdBy = mongoose.Types.ObjectId.isValid(createdBy)
      ? new mongoose.Types.ObjectId(createdBy)
      : createdBy;
  }
  return query;
};

/**
 * Normalize phone to E.164 format (add 91 if missing country code).
 */
const normalizePhone = (raw) => {
  if (!raw) return null;
  const digits = String(raw).replace(/\D/g, "");
  if (digits.length === 10) return `91${digits}`;
  if (digits.length === 12 && digits.startsWith("91")) return digits;
  if (digits.length > 10) return digits;
  return null;
};

/**
 * Parse an Excel/CSV buffer and return array of contact objects.
 * Expected columns: phone (required), name, email, and any extra fields.
 */
const parseContactsExcel = (fileBuffer) => {
  const workbook = XLSX.read(fileBuffer, { type: "buffer" });
  const sheetName = workbook.SheetNames[0];
  const sheet = workbook.Sheets[sheetName];
  let rows = XLSX.utils.sheet_to_json(sheet, { defval: "" });

  // The number column may be called Phone, Mobile No, WhatsApp Number, Contact... and some sheets
  // have no header row at all; then use the column where most cells are phone numbers.
  const PHONE_HEADER = /^(phone|mobile|whatsapp|contact|cell|number)(\s*(no\.?|number|num|#))?$|^(phone|mobile|whatsapp|contact)\s*number$/i;
  const keys = Object.keys(rows[0] || {});
  let phoneKey = ["phone", "Phone", "PHONE", "mobile", "Mobile"].find((k) => keys.includes(k)) || keys.find((k) => PHONE_HEADER.test(String(k).trim()));
  if (!phoneKey) {
    const grid = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: "" });
    const width = Math.max(0, ...grid.map((r) => r.length));
    let best = -1;
    let bestHits = 0;
    for (let col = 0; col < width; col += 1) {
      const hits = grid.filter((r) => normalizePhone(r[col])).length;
      if (hits > bestHits) { best = col; bestHits = hits; }
    }
    if (best >= 0 && bestHits >= Math.max(1, Math.ceil(grid.length / 2))) {
      phoneKey = "phone";
      rows = grid.map((r) => ({ phone: r[best] }));
    }
  }

  const contacts = [];
  const errors = [];

  rows.forEach((row, idx) => {
    const rawPhone = phoneKey ? row[phoneKey] : "";
    const phone = normalizePhone(rawPhone);

    if (!phone) {
      errors.push(`Row ${idx + 2}: Invalid phone "${rawPhone}"`);
      return;
    }

    contacts.push({
      phone,
      name: String(row.name || row.Name || row.NAME || "").trim(),
      email: String(row.email || row.Email || row.EMAIL || "").trim(),
      // Preserve all extra fields for variable mapping
      ...row,
    });
  });

  return { contacts, errors };
};

/**
 * Parse a simple array of phone numbers and return array of contact objects.
 */
const parsePhoneNumbers = (phoneNumbers) => {
  const contacts = [];
  const errors = [];

  const list = typeof phoneNumbers === "string" ? JSON.parse(phoneNumbers) : phoneNumbers;
  
  if (!Array.isArray(list)) return { contacts, errors: ["Invalid phone numbers format"] };

  list.forEach((entry, idx) => {
    const rawPhone =
      typeof entry === "object" && entry !== null
        ? entry.phone || entry.userContactNumber || entry.mobile || entry.number || ""
        : entry;
    const phone = normalizePhone(rawPhone);
    if (!phone) {
      errors.push(`Index ${idx}: Invalid phone "${rawPhone}"`);
      return;
    }

    const normalizedContact =
      typeof entry === "object" && entry !== null
        ? {
            ...entry,
            phone,
            name: String(entry.name || entry.fullName || "").trim(),
            email: String(entry.email || "").trim(),
          }
        : {
            phone,
            name: "",
          };

    contacts.push(normalizedContact);
  });

  return { contacts, errors };
};

/**
 * Resolve template variable values for a single contact.
 * Handles both:
 * 1. Array format from mobile: [ { variable: "{{1}}", value: "Rahul" }, { variable: "{{2}}", value: "11243" } ]
 * 2. Object format: { "1": "name", "2": "order_id" } or { "{{1}}": "Rahul" }
 */
/**
 * The key a mapping entry fills: "1" for {{1}} / "1" / "var1" (as before), or the name itself
 * for a {{first_name}} template and the extra send values (coupon_code, offer_expires_at, card2_1…).
 */
const variableKey = (raw) => {
  const text = String(raw || "").replace(/[{}\s]/g, "");
  if (/^[a-z_][a-z0-9_]*$/.test(text) && !/^(var|variable)?_?\d+$/.test(text)) return text;
  return text.replace(/\D/g, "");
};

const resolveVariables = (contact, variableMapping) => {
  const resolved = {};

  if (Array.isArray(variableMapping)) {
    for (const item of variableMapping) {
      if (!item) continue;
      const pos = variableKey(item.variable);
      if (!pos) continue;

      const rawVal = item.value !== undefined && item.value !== null ? String(item.value).trim() : "";
      if (rawVal && contact[rawVal] !== undefined && contact[rawVal] !== "") {
        resolved[pos] = String(contact[rawVal]);
      } else if (rawVal) {
        resolved[pos] = rawVal;
      } else if (pos === "1") {
        // {{1}} is the customer's name; never put their phone number (or a made-up name) there.
        resolved[pos] = String(contact.name || "Customer");
      } else if (contact.phone) {
        resolved[pos] = String(contact.phone);
      } else {
        resolved[pos] = "Customer";
      }
    }
  } else if (variableMapping && typeof variableMapping === "object") {
    for (const [key, fieldName] of Object.entries(variableMapping)) {
      const pos = variableKey(key);
      if (!pos) continue;

      if (typeof fieldName === "object" && fieldName !== null) {
        const val = fieldName.value || fieldName.val || "";
        if (val && contact[val]) resolved[pos] = String(contact[val]);
        else if (val) resolved[pos] = String(val);
        else resolved[pos] = String(pos === "1" ? contact.name || "Customer" : contact.name || contact.phone || "Customer");
      } else {
        const field = String(fieldName || "").trim();
        if (field && contact[field] !== undefined && contact[field] !== "") {
          resolved[pos] = String(contact[field]);
        } else if (field) {
          resolved[pos] = field;
        } else if (pos === "1") {
          resolved[pos] = String(contact.name || "Customer");
        } else {
          resolved[pos] = String(contact.phone || "Customer");
        }
      }
    }
  }

  // Safety fallbacks if any expected numeric positions are still undefined
  if (!resolved["1"]) resolved["1"] = String(contact.name || "Customer");
  if (!resolved["2"]) resolved["2"] = String(contact.phone || "12345");

  return resolved;
};

/**
 * Build Meta-compatible components array from resolved variables.
 */
// A FLOW button gets a flow_token naming the flow, because the completed form (nfm_reply)
// does not say which flow it came from. Meta's index is the button's position.
const flowButtonComponents = (templateComponents = []) => {
  const buttons = (templateComponents || []).find((c) => String(c?.type || "").toUpperCase() === "BUTTONS")?.buttons || [];
  return buttons
    .map((button, index) => ({ button, index }))
    .filter(({ button }) => String(button?.type || "").toUpperCase() === "FLOW" && button.flow_id)
    .map(({ button, index }) => ({
      type: "button",
      sub_type: "flow",
      index: String(index),
      parameters: [{ type: "action", action: { flow_token: `mkf_${button.flow_id}` } }],
    }));
};

const mediaHeaderComponent = (template, templateComponents = []) => {
  const header = (templateComponents || []).find((c) => String(c?.type || "").toUpperCase() === "HEADER");
  const format = String(header?.format || template?.headerType || "").toUpperCase();
  if (!["IMAGE", "VIDEO", "DOCUMENT"].includes(format)) return null;
  const link = String(template?.headerMediaUrl || header?.example?.header_handle?.[0] || "").trim();
  if (!/^https:\/\//i.test(link)) return null;
  const type = format.toLowerCase();
  const media = { link };
  if (format === "DOCUMENT") media.filename = "file";
  return { type: "header", parameters: [{ type, [type]: media }] };
};

/* ---------- Send-time values for the newer template shapes ---------- */
const upper = (v) => String(v || "").toUpperCase();
const componentOf = (list, type) => (list || []).find((c) => upper(c?.type) === type);

/** A {{first_name}} template (Meta's parameter_format NAMED). */
const isNamedTemplate = (templateComponents = []) => /_text_named_params/.test(JSON.stringify(templateComponents || []));

const namesIn = (text) => {
  const out = [];
  for (const m of String(text || "").matchAll(/\{\{\s*([a-z_][a-z0-9_]*)\s*\}\}/g)) if (!out.includes(m[1])) out.push(m[1]);
  return out;
};

const valueOr = (variables, key, fallback = "Customer") => {
  const v = variables?.[key];
  return v !== undefined && v !== null && String(v).trim() !== "" ? String(v).trim() : fallback;
};

/** The location header filled from the location saved on the template. */
const locationHeaderComponent = (templateComponents = []) => {
  const header = componentOf(templateComponents, "HEADER");
  if (upper(header?.format) !== "LOCATION" || !header._location) return null;
  const { latitude, longitude, name, address } = header._location;
  return { type: "header", parameters: [{ type: "location", location: { latitude: String(latitude), longitude: String(longitude), ...(name ? { name } : {}), ...(address ? { address } : {}) } }] };
};

/** Header text and body for a named template: each value carries its parameter_name. */
const buildNamedComponents = (variables, templateComponents, headerMedia) => {
  const out = [];
  const header = componentOf(templateComponents, "HEADER");
  if (headerMedia) out.push(headerMedia);
  else if (header?.text && namesIn(header.text).length) {
    out.push({ type: "header", parameters: namesIn(header.text).map((n) => ({ type: "text", parameter_name: n, text: valueOr(variables, n) })) });
  }
  const body = componentOf(templateComponents, "BODY");
  if (body?.text && namesIn(body.text).length) {
    out.push({ type: "body", parameters: namesIn(body.text).map((n) => ({ type: "text", parameter_name: n, text: valueOr(variables, n) })) });
  }
  return [...out, ...richSendComponents(variables, templateComponents)];
};

/** When a Limited-Time Offer ends: the send's offer_expires_at (ms or a date), else 24 hours from now. */
const offerExpiry = (variables) => {
  const raw = variables?.offer_expires_at;
  const ms = /^\d{12,}$/.test(String(raw || "")) ? Number(raw) : Date.parse(raw || "");
  return Number.isFinite(ms) && ms > Date.now() ? ms : Date.now() + 24 * 60 * 60 * 1000;
};

/** Carousel card i: its media, its body values (card{n}_{k}, else {k}) and its button payloads. */
const carouselCards = (variables, carousel) => (carousel?.cards || []).map((card, i) => {
  const parts = card.components || [];
  const header = parts.find((c) => upper(c.type) === "HEADER");
  const body = parts.find((c) => upper(c.type) === "BODY");
  const buttons = parts.find((c) => upper(c.type) === "BUTTONS")?.buttons || [];
  const link = header?._mediaUrl || header?.example?.header_handle?.[0];
  const kind = upper(header?.format) === "VIDEO" ? "video" : "image";
  const components = [{ type: "header", parameters: [{ type: kind, [kind]: { link } }] }];
  const named = namesIn(body?.text);
  const positions = (String(body?.text || "").match(/\{\{\d+\}\}/g) || []).map((m) => m.replace(/\D/g, ""));
  if (named.length) components.push({ type: "body", parameters: named.map((n) => ({ type: "text", parameter_name: n, text: valueOr(variables, `card${i + 1}_${n}`, valueOr(variables, n)) })) });
  else if (positions.length) components.push({ type: "body", parameters: positions.map((p) => ({ type: "text", text: valueOr(variables, `card${i + 1}_${p}`, valueOr(variables, p)) })) });
  buttons.forEach((b, index) => {
    if (upper(b.type) === "QUICK_REPLY") components.push({ type: "button", sub_type: "quick_reply", index: String(index), parameters: [{ type: "payload", payload: String(b.text || `card${i + 1}_${index}`) }] });
    if (upper(b.type) === "URL" && String(b.url || "").includes("{{")) components.push({ type: "button", sub_type: "url", index: String(index), parameters: [{ type: "text", text: valueOr(variables, `card${i + 1}_url`, "sample") }] });
  });
  return { card_index: i, components };
});

/** Copy-code buttons, a Limited-Time Offer's expiry, carousel cards and form buttons. */
const richSendComponents = (variables, templateComponents = []) => {
  const out = [];
  const lto = componentOf(templateComponents, "LIMITED_TIME_OFFER");
  if (lto?.limited_time_offer?.has_expiration) {
    out.push({ type: "limited_time_offer", parameters: [{ type: "limited_time_offer", limited_time_offer: { expiration_time_ms: offerExpiry(variables) } }] });
  }
  const carousel = componentOf(templateComponents, "CAROUSEL");
  if (carousel) out.push({ type: "carousel", cards: carouselCards(variables, carousel) });
  const buttons = componentOf(templateComponents, "BUTTONS")?.buttons || [];
  buttons.forEach((b, index) => {
    if (upper(b.type) === "COPY_CODE") {
      out.push({ type: "button", sub_type: "copy_code", index: String(index), parameters: [{ type: "coupon_code", coupon_code: valueOr(variables, "coupon_code", String(b.example || "")) }] });
    }
  });
  return [...out, ...flowButtonComponents(templateComponents)];
};

const buildComponents = (variables, templateComponents = [], template = null) => {
  const headerMedia = mediaHeaderComponent(template, templateComponents) || locationHeaderComponent(templateComponents);
  if (!variables || Object.keys(variables).length === 0) {
    return [...(headerMedia ? [headerMedia] : []), ...richSendComponents({}, templateComponents)];
  }
  if (isNamedTemplate(templateComponents)) return buildNamedComponents(variables, templateComponents, headerMedia);

  const finalComponents = [];

  // Helper to extract component variables as indices [1, 2, ...]
  const getCompVarIndices = (comp) => {
    if (!comp || !comp.text) return [];
    const matches = comp.text.match(/\{\{\d+\}\}/g);
    return matches ? matches.map(v => v.replace(/\{\{|\}\}/g, "")) : [];
  };

  const getParamText = (idx) => {
    const val = variables[idx] ?? variables[String(idx)] ?? variables[Number(idx) - 1];
    if (val !== undefined && val !== null && String(val).trim() !== "") {
      return String(val).trim();
    }
    return "Customer";
  };

  // 1. Process HEADER
  const headerComp = templateComponents.find(c => c.type === "HEADER");
  if (headerMedia) {
    finalComponents.push(headerMedia);
  } else if (headerComp) {
    const headerIndices = getCompVarIndices(headerComp);
    if (headerIndices.length > 0) {
      finalComponents.push({
        type: "header",
        parameters: headerIndices.map(idx => ({
          type: "text",
          text: getParamText(idx),
        })),
      });
    }
  }

  // 2. Process BODY
  const bodyComp = templateComponents.find(c => c.type === "BODY");
  if (bodyComp) {
    const bodyIndices = getCompVarIndices(bodyComp);
    if (bodyIndices.length > 0) {
      finalComponents.push({
        type: "body",
        parameters: bodyIndices.map(idx => ({
          type: "text",
          text: getParamText(idx),
        })),
      });
    }
  }

  // Legacy rows have variables but no stored components. A real template with a
  // body and zero placeholders must be sent with no parameters, or Meta rejects it.
  const bodyCompForFallback = templateComponents.find((c) => c.type === "BODY");
  if (!bodyCompForFallback && finalComponents.length === 0 && Object.keys(variables).length > 0) {
    const params = Object.keys(variables)
      .sort((a, b) => Number(a) - Number(b))
      .map((key) => ({ type: "text", text: String(variables[key] || "Customer") }));
    finalComponents.push({ type: "body", parameters: params });
  }

  return [...finalComponents, ...richSendComponents(variables, templateComponents)];
};

/** Messages per minute we fall back to when a campaign does not ask for one. */
const DEFAULT_SEND_RATE_PER_MINUTE = 60;

/**
 * Create message documents in DB and add jobs to BullMQ queue.
 *
 * @param {object} options
 * @param {Date|null} options.startAt send nothing before this moment
 * @param {number} options.ratePerMinute spread the sends at this pace
 *
 * Both are enforced with BullMQ's per-job `delay`: the campaign's start time
 * shifts every job, and the rate spaces them apart. Before this, "schedule for
 * later" and the send-rate picker were collected in the app and then dropped on
 * the floor — every campaign went out immediately, all at once.
 */
const enqueueCampaignMessages = async (campaign, contacts, template, options = {}) => {
  // Build readable text from template for display in chat
  const templateDisplayText = template.bodyText || `Template: ${template.name}`;
  const sources = Array.isArray(options.billingSources) ? options.billingSources : [];
  const sellPaise = Math.max(0, Math.round(Number(options.sellPaise) || 0));

  const messages = contacts.map((contact, index) => {
    // Resolve variables for this contact
    const resolved = resolveVariables(contact, campaign.variableMapping);
    
    // Replace {{1}}, {{2}}, etc. in the template body with actual values
    let personalizedBody = templateDisplayText;
    for (const [pos, val] of Object.entries(resolved)) {
      personalizedBody = personalizedBody.replace(`{{${pos}}}`, val);
    }

    return {
      campaignId: campaign._id,
      businessId: campaign.businessId,
      to: contact.phone,
      contactName: contact.name || "",
      variables: resolved,
      type: "TEMPLATE",
      textBody: personalizedBody,
      templateName: template.name,
      direction: "OUTBOUND",
      status: "QUEUED",
      billCategory: options.billCategory || null,
      billSource: sources[index] || null,
      billPaise: sources[index] === "wallet" ? sellPaise : 0,
      billingState: sources[index] ? "reserved" : "none",
    };
  });

  // Bulk insert all message records
  const inserted = await whatsappMessageModel.insertMany(messages);

  const startAt = options.startAt ? new Date(options.startAt) : null;
  const ratePerMinute = Number(options.ratePerMinute) > 0
    ? Number(options.ratePerMinute)
    : DEFAULT_SEND_RATE_PER_MINUTE;

  // A past or missing start time means "now"; never a negative delay.
  const startDelayMs = startAt ? Math.max(0, startAt.getTime() - Date.now()) : 0;
  const spacingMs = 60000 / ratePerMinute;

  // Add one BullMQ job per message
  const jobs = inserted.map((msg, index) => ({
    name: "send-whatsapp",
    data: {
      messageId: String(msg._id),
      campaignId: String(campaign._id),
      to: msg.to,
      templateName: template.name,
      languageCode: template.language || "en_US",
      components: buildComponents(msg.variables, template.components || [], template),
    },
    opts: {
      delay: Math.round(startDelayMs + index * spacingMs),
    },
  }));

  await whatsappQueue.addBulk(jobs);

  return inserted.length;
};

const createCampaign = async (data) => {
  return await whatsappCampaignModel.create(data);
};

const getAllCampaigns = async ({ page = 1, status = "", businessId, createdBy, search = "", limit: wanted = 20 }) => {
  const query = {};
  if (status) query.status = status;
  if (businessId) query.businessId = businessId;
  if (createdBy) query.createdBy = createdBy;
  if (search) query.name = { $regex: require("../helpers/escapeRegex")(search), $options: "i" };

  const limit = Math.min(200, Math.max(1, parseInt(wanted, 10) || 20));
  const skip = (Math.max(1, page) - 1) * limit;

  const [data, total] = await Promise.all([
    whatsappCampaignModel
      .find(query)
      .populate("templateId", "name status language")
      .populate("createdBy", "name mobile email")
      .populate("businessId", "businessName")
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit),
    whatsappCampaignModel.countDocuments(query),
  ]);

  const formattedData = data.map((c) => {
    const obj = c.toObject();
    const sent = obj.stats?.sent || 0;
    const delivered = Math.max(obj.stats?.delivered || 0, obj.stats?.read || 0);
    const read = obj.stats?.read || 0;
    const failed = obj.stats?.failed || 0;
    const targeted = obj.totalContacts || Math.max(sent, delivered + failed);
    const deliveryRate = sent > 0 ? ((delivered / sent) * 100).toFixed(1) + "%" : "0%";
    const readRate = delivered > 0 ? ((read / delivered) * 100).toFixed(1) + "%" : "0%";
    return {
      ...obj,
      templateName: obj.templateName || obj.templateId?.name || "",
      totalTargeted: targeted,
      totalSent: sent,
      totalDelivered: delivered,
      totalRead: read,
      totalFailed: failed,
      deliveryRate,
      readRate,
    };
  });

  return { data: formattedData, total, totalPages: Math.ceil(total / limit) || 1, currentPage: page };
};

const getCampaignById = async (id, access = {}) => {
  const query = {
    _id: id,
    ...buildOwnedQuery(access),
  };

  return await whatsappCampaignModel
    .findOne(query)
    .populate("templateId")
    .populate("createdBy", "name email");
};

/**
 * Aggregate stats + paginated message list for a campaign report.
 */
const getCampaignReport = async (campaignId, page = 1, access = {}) => {
  const limit = 20;
  const skip = (page - 1) * limit;

  const campaignQuery = {
    _id: campaignId,
    ...buildOwnedQuery(access),
  };

  const [campaign, messages, totalMessages] = await Promise.all([
    whatsappCampaignModel.findOne(campaignQuery).populate("templateId", "name"),
    whatsappMessageModel
      .find({ campaignId })
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit),
    whatsappMessageModel.countDocuments({ campaignId }),
  ]);

  if (!campaign) return null;

  const { stats, totalContacts } = campaign;

  // Cross-check actual message records from whatsappMessageModel
  const msgCounts = await whatsappMessageModel.aggregate([
    { $match: { campaignId: new mongoose.Types.ObjectId(campaignId) } },
    { $group: { _id: "$status", count: { $sum: 1 } } },
  ]);
  let msgSent = 0,
    msgDelivered = 0,
    msgRead = 0,
    msgFailed = 0;
  msgCounts.forEach((item) => {
    if (item._id === "SENT") msgSent += item.count;
    if (item._id === "DELIVERED") msgDelivered += item.count;
    if (item._id === "READ") msgRead += item.count;
    if (item._id === "FAILED") msgFailed += item.count;
  });

  const actualDelivered = Math.max(
    stats?.delivered || 0,
    msgDelivered + msgRead,
    stats?.read || 0
  );
  const actualRead = Math.max(stats?.read || 0, msgRead);
  const actualFailed = Math.max(stats?.failed || 0, msgFailed);
  const actualSent = Math.max(
    stats?.sent || 0,
    msgSent + actualDelivered + actualFailed
  );

  const deliveryRate =
    actualSent > 0
      ? ((actualDelivered / actualSent) * 100).toFixed(1) + "%"
      : "0%";
  const readRate =
    actualDelivered > 0
      ? ((actualRead / actualDelivered) * 100).toFixed(1) + "%"
      : "0%";

  return {
    campaign,
    stats: {
      ...(stats?.toObject ? stats.toObject() : stats),
      sent: actualSent,
      delivered: actualDelivered,
      read: actualRead,
      failed: actualFailed,
      deliveryRate,
      readRate,
      total: Math.max(totalContacts || 0, actualSent),
    },
    messages,
    totalPages: Math.ceil(totalMessages / limit) || 1,
    currentPage: page,
  };
};

/**
 * Summary stats for the WhatsApp dashboard.
 */
const getOverallStats = async ({ businessId, createdBy, isAdmin = false } = {}) => {
  const businessModel = require("../models/businessModel");

  const userObjId =
    createdBy && mongoose.Types.ObjectId.isValid(createdBy)
      ? new mongoose.Types.ObjectId(createdBy)
      : createdBy;

  let targetBizIds = [];
  if (businessId && mongoose.Types.ObjectId.isValid(businessId)) {
    // A customer only counts their own business; someone else's id is ignored.
    const own = isAdmin || (userObjId && (await businessModel.exists({ _id: businessId, userId: userObjId })));
    if (own) targetBizIds.push(new mongoose.Types.ObjectId(businessId));
  }

  if (targetBizIds.length === 0 && userObjId && !isAdmin) {
    const userBusinesses = await businessModel
      .find({ userId: userObjId })
      .select("_id");
    targetBizIds = userBusinesses.map((b) => b._id);
  }

  // 1. Campaign aggregation
  const campaignQuery = {};
  if (isAdmin) {
    // Admin sees all
  } else if (targetBizIds.length > 0 && userObjId) {
    campaignQuery.$or = [
      { createdBy: userObjId },
      { businessId: { $in: targetBizIds } },
    ];
  } else if (targetBizIds.length > 0) {
    campaignQuery.businessId = { $in: targetBizIds };
  } else if (userObjId) {
    campaignQuery.createdBy = userObjId;
  }

  const [totalCampaigns, campaignAgg] = await Promise.all([
    whatsappCampaignModel.countDocuments(campaignQuery),
    whatsappCampaignModel.aggregate([
      { $match: campaignQuery },
      {
        $group: {
          _id: null,
          totalSent: { $sum: "$stats.sent" },
          totalDelivered: { $sum: "$stats.delivered" },
          totalRead: { $sum: "$stats.read" },
          totalFailed: { $sum: "$stats.failed" },
          totalContacts: { $sum: "$totalContacts" },
        },
      },
    ]),
  ]);

  const campStats = campaignAgg[0] || {
    totalSent: 0,
    totalDelivered: 0,
    totalRead: 0,
    totalFailed: 0,
    totalContacts: 0,
  };

  // 2. All Outbound Messages aggregation (Campaigns + Direct 1-to-1 CRM messages)
  const ownedCampaigns = await whatsappCampaignModel
    .find(campaignQuery)
    .select("_id");
  const ownedCampaignIds = ownedCampaigns.map((c) => c._id);

  const msgQuery = { direction: "OUTBOUND" };
  if (!isAdmin) {
    const orConditions = [];
    if (targetBizIds.length > 0) {
      orConditions.push({ businessId: { $in: targetBizIds } });
    }
    if (ownedCampaignIds.length > 0) {
      orConditions.push({ campaignId: { $in: ownedCampaignIds } });
    }
    if (orConditions.length > 0) {
      msgQuery.$or = orConditions;
    } else if (userObjId) {
      msgQuery.businessId = { $in: [] };
    }
  }

  const msgAgg = await whatsappMessageModel.aggregate([
    { $match: msgQuery },
    {
      $group: {
        _id: "$status",
        count: { $sum: 1 },
      },
    },
  ]);

  let msgSent = 0;
  let msgDelivered = 0;
  let msgRead = 0;
  let msgFailed = 0;

  msgAgg.forEach((item) => {
    if (item._id === "SENT") msgSent += item.count;
    if (item._id === "DELIVERED") msgDelivered += item.count;
    if (item._id === "READ") msgRead += item.count;
    if (item._id === "FAILED") msgFailed += item.count;
  });

  // Any message that reached READ status was also DELIVERED
  const msgTotalDelivered = msgDelivered + msgRead;
  const msgTotalSent = msgSent + msgTotalDelivered + msgFailed;

  // Max between message collection & campaign aggregates to avoid undercounting
  const totalDelivered = Math.max(campStats.totalDelivered, msgTotalDelivered);
  const totalRead = Math.max(campStats.totalRead, msgRead);
  const totalFailed = Math.max(campStats.totalFailed, msgFailed);
  const totalSent = Math.max(
    campStats.totalSent,
    msgTotalSent,
    totalDelivered + totalFailed
  );
  const totalContacts = Math.max(campStats.totalContacts, totalSent);

  const deliveryRate =
    totalSent > 0
      ? Number(((totalDelivered / totalSent) * 100).toFixed(1))
      : 0;
  const readRate =
    totalDelivered > 0
      ? Number(((totalRead / totalDelivered) * 100).toFixed(1))
      : 0;
  const overallDeliveryRate = `${deliveryRate.toFixed(1)}%`;

  return {
    totalCampaigns,
    totalSent,
    totalMessagesSent: totalSent,
    totalDelivered,
    totalRead,
    totalFailed,
    totalContacts,
    deliveryRate,
    overallDeliveryRate,
    readRate,
  };
};

const requeueQueuedMessages = async (campaignId) => {
  const campaign = await whatsappCampaignModel
    .findById(campaignId)
    .populate("templateId", "name language components headerType headerMediaUrl");

  if (!campaign || !campaign.templateId) {
    throw new Error("Campaign template not found");
  }

  const queuedMessages = await whatsappMessageModel.find({
    campaignId,
    status: "QUEUED",
    metaMessageId: null,
  });

  if (queuedMessages.length === 0) return 0;

  // Same pacing as the first send: the campaign's rate, from its start time if that is still ahead.
  // A message whose original job is still waiting is claimed by whichever job runs first.
  const rate = Number(campaign.sendRatePerMinute) > 0 ? Number(campaign.sendRatePerMinute) : DEFAULT_SEND_RATE_PER_MINUTE;
  const startDelayMs = campaign.scheduledAt ? Math.max(0, new Date(campaign.scheduledAt).getTime() - Date.now()) : 0;
  const jobs = queuedMessages.map((msg, index) => ({
    name: "send-whatsapp",
    data: {
      messageId: String(msg._id),
      campaignId: String(campaign._id),
      to: msg.to,
      templateName: campaign.templateId.name,
      languageCode: campaign.templateId.language || "en_US",
      components: buildComponents(msg.variables || {}, campaign.templateId.components || [], campaign.templateId),
    },
    opts: { delay: Math.round(startDelayMs + (index * 60000) / rate) },
  }));

  await whatsappQueue.addBulk(jobs);

  return queuedMessages.length;
};

const deleteCampaign = async (id, userId) => {
  const campaign = await whatsappCampaignModel.findById(id);
  if (!campaign) throw new Error("Campaign not found");

  if (campaign.createdBy.toString() !== userId.toString()) {
    throw new Error("Not authorized to delete this campaign");
  }

  // Only messages that never went out are refunded and removed. Sent ones stay: Meta still
  // delivers and bills them, their delivery receipts settle the charge, and they are chat history.
  const unsent = { campaignId: id, status: "QUEUED", metaMessageId: null };
  const held = await whatsappMessageModel.find({ ...unsent, billingState: "reserved" });
  const whatsappBilling = require("./whatsappBillingService");
  for (const msg of held) {
    await whatsappBilling.settleMessage(msg, "FAILED");
  }
  await whatsappMessageModel.deleteMany(unsent);

  // Delete the campaign
  await whatsappCampaignModel.findByIdAndDelete(id);

  return campaign;
};

module.exports = {
  parseContactsExcel,
  parsePhoneNumbers,
  enqueueCampaignMessages,
  createCampaign,
  getAllCampaigns,
  getCampaignById,
  getCampaignReport,
  getOverallStats,
  requeueQueuedMessages,
  deleteCampaign,
  buildComponents,
  resolveVariables,
};
