// Meta Targeting Search: interest and place lookups used by the Create Ad screens and the Ads Agent.
// The token is getMetaSearchToken()'s (system user, else app token); both searches are read-only.
const axios = require("axios");

async function searchAdInterests(accessToken, term) {
  const response = await axios.get("https://graph.facebook.com/v22.0/search", {
    params: {
      type: "adinterest",
      q: String(term || "").trim().slice(0, 80),
      access_token: accessToken,
      limit: 5,
    },
    timeout: 12000,
  });
  return response?.data?.data || [];
}

/** Indian cities, states and PIN codes matching a name, in Meta's own shape ({ key, name, type, region, ... }). */
async function searchAdLocations(accessToken, term, limit = 10) {
  const response = await axios.get("https://graph.facebook.com/v22.0/search", {
    params: {
      access_token: accessToken,
      type: "adgeolocation",
      q: String(term || "").trim().slice(0, 120),
      location_types: JSON.stringify(["city", "region", "zip"]),
      country_code: "IN",
      locale: "en_US",
      limit,
    },
    timeout: 15000,
  });
  return (response?.data?.data || []).filter(row => row.country_code === "IN" && ["city", "region", "zip"].includes(row.type));
}

module.exports = { searchAdInterests, searchAdLocations };
