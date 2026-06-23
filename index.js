require("dotenv").config({ path: ".env" });

const express = require("express");
const session = require("express-session");
const { google } = require("googleapis");
const Redis = require("ioredis");

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3000;

app.use(
  session({
    secret: process.env.SESSION_SECRET || "400_conejos_session_secret",
    resave: false,
    saveUninitialized: true,
  })
);

const redis = new Redis(process.env.REDIS_URL);

const TOKEN_KEY = "google_search_console_tokens_400_conejos";

const FIXED_SITE_URL = "https://400conejos.mx/";
const FIXED_PERMISSION_LEVEL = "siteOwner";

const GA4_PROPERTY_ID = process.env.GA4_PROPERTY_ID;

const SCOPES = [
  "https://www.googleapis.com/auth/webmasters.readonly",
  "https://www.googleapis.com/auth/analytics.readonly",
  "openid",
  "https://www.googleapis.com/auth/userinfo.email",
];

function createOAuthClient() {
  return new google.auth.OAuth2(
    process.env.GOOGLE_CLIENT_ID,
    process.env.GOOGLE_CLIENT_SECRET,
    process.env.GOOGLE_REDIRECT_URI
  );
}

async function saveTokens(tokens, email) {
  const existingRaw = await redis.get(TOKEN_KEY);
  const existing = existingRaw ? JSON.parse(existingRaw) : {};

  const merged = {
    ...existing,
    ...tokens,
    refresh_token: tokens.refresh_token || existing.refresh_token,
    email: email || existing.email || null,
    updated_at: new Date().toISOString(),
  };

  await redis.set(TOKEN_KEY, JSON.stringify(merged));

  return merged;
}

async function loadTokens() {
  const raw = await redis.get(TOKEN_KEY);
  if (!raw) return null;
  return JSON.parse(raw);
}

async function requireGoogleAuth(req, res, next) {
  try {
    const stored = await loadTokens();

    if (!stored || (!stored.access_token && !stored.refresh_token)) {
      return res.status(401).json({
        ok: false,
        error: "Google no está conectado. Abre /google/login primero.",
        loginUrl: `${req.protocol}://${req.get("host")}/google/login`,
        fixedSite: FIXED_SITE_URL,
      });
    }

    next();
  } catch (error) {
    res.status(500).json({
      ok: false,
      error: "Error revisando autenticación",
      details: error.message,
    });
  }
}

async function getAuthorizedClient() {
  const stored = await loadTokens();

  if (!stored || (!stored.access_token && !stored.refresh_token)) {
    throw new Error("No hay tokens guardados. Abre /google/login primero.");
  }

  const oauth2Client = createOAuthClient();
  oauth2Client.setCredentials(stored);

  try {
    await oauth2Client.getAccessToken();

    const refreshedCredentials = oauth2Client.credentials || {};

    await saveTokens(
      {
        ...stored,
        ...refreshedCredentials,
        refresh_token:
          refreshedCredentials.refresh_token || stored.refresh_token,
      },
      stored.email
    );

    return oauth2Client;
  } catch (error) {
    console.error("Error refrescando token:", error);

    if (error.message && error.message.includes("invalid_grant")) {
      throw new Error(
        "invalid_grant: el token guardado ya no es válido. Abre /reset-tokens y luego /google/login."
      );
    }

    throw error;
  }
}

function getDefaultGscDates() {
  const end = new Date();
  end.setDate(end.getDate() - 1);

  const start = new Date(end);
  start.setDate(start.getDate() - 30);

  return {
    startDate: start.toISOString().slice(0, 10),
    endDate: end.toISOString().slice(0, 10),
  };
}

function formatGa4Response(response) {
  const dimensionHeaders = response.data.dimensionHeaders || [];
  const metricHeaders = response.data.metricHeaders || [];
  const rows = response.data.rows || [];

  return rows.map((row) => {
    const dimensions = {};
    const metrics = {};

    dimensionHeaders.forEach((header, index) => {
      dimensions[header.name] = row.dimensionValues?.[index]?.value || "";
    });

    metricHeaders.forEach((header, index) => {
      metrics[header.name] = row.metricValues?.[index]?.value || "0";
    });

    return {
      dimensions,
      metrics,
    };
  });
}

async function runGa4Report({
  startDate,
  endDate,
  dimensions = ["date"],
  metrics = ["sessions", "totalUsers", "screenPageViews"],
  limit = 25,
}) {
  if (!GA4_PROPERTY_ID) {
    throw new Error("Falta GA4_PROPERTY_ID");
  }

  const auth = await getAuthorizedClient();

  const analyticsdata = google.analyticsdata({
    version: "v1beta",
    auth,
  });

  const response = await analyticsdata.properties.runReport({
    property: `properties/${GA4_PROPERTY_ID}`,
    requestBody: {
      dateRanges: [
        {
          startDate,
          endDate,
        },
      ],
      dimensions: dimensions.map((name) => ({ name })),
      metrics: metrics.map((name) => ({ name })),
      limit,
    },
  });

  return {
    propertyId: GA4_PROPERTY_ID,
    startDate,
    endDate,
    dimensions,
    metrics,
    rowCount: response.data.rowCount || 0,
    rows: formatGa4Response(response),
  };
}

app.get("/", (req, res) => {
  res.json({
    ok: true,
    message: "GSC backend 400 Conejos funcionando",
    fixedSite: FIXED_SITE_URL,
  });
});

app.get("/google/login", (req, res) => {
  const oauth2Client = createOAuthClient();

  const url = oauth2Client.generateAuthUrl({
    access_type: "offline",
    prompt: "consent",
    scope: SCOPES,
  });

  res.redirect(url);
});

app.get("/google/callback", async (req, res) => {
  try {
    const { code } = req.query;

    if (!code) {
      return res.status(400).json({
        ok: false,
        error: "Falta el parámetro code",
      });
    }

    const oauth2Client = createOAuthClient();

    const { tokens } = await oauth2Client.getToken(code);
    oauth2Client.setCredentials(tokens);

    const oauth2 = google.oauth2({
      auth: oauth2Client,
      version: "v2",
    });

    const userInfo = await oauth2.userinfo.get();
    const email = userInfo.data.email || null;

    const saved = await saveTokens(tokens, email);

    res.json({
      ok: true,
      message: "Google conectado correctamente para 400 Conejos",
      email,
      fixedSite: FIXED_SITE_URL,
      hasAccessToken: Boolean(saved.access_token),
      hasRefreshToken: Boolean(saved.refresh_token),
      scope: saved.scope || null,
    });
  } catch (error) {
    console.error("Error en /google/callback:", error);

    res.status(500).json({
      ok: false,
      error: "No se pudo completar OAuth",
      details: error.message,
    });
  }
});

app.get("/auth-status", async (req, res) => {
  try {
    const stored = await loadTokens();

    res.json({
      connected: Boolean(stored?.access_token || stored?.refresh_token),
      email: stored?.email || null,
      hasAccessToken: Boolean(stored?.access_token),
      hasRefreshToken: Boolean(stored?.refresh_token),
      expiryDate: stored?.expiry_date || null,
      fixedSite: FIXED_SITE_URL,
      scope: stored?.scope || null,
    });
  } catch (error) {
    res.status(500).json({
      connected: false,
      error: error.message,
    });
  }
});

app.get("/sites", requireGoogleAuth, async (req, res) => {
  try {
    const stored = await loadTokens();

    res.json({
      user: {
        email: stored?.email || null,
      },
      sites: [
        {
          siteUrl: FIXED_SITE_URL,
          permissionLevel: FIXED_PERMISSION_LEVEL,
        },
      ],
    });
  } catch (error) {
    console.error("Error en /sites:", error);

    res.status(500).json({
      ok: false,
      error: "No se pudo obtener la propiedad fija",
      details: error.message,
    });
  }
});

app.get("/test-query", requireGoogleAuth, async (req, res) => {
  try {
    const auth = await getAuthorizedClient();

    const webmasters = google.webmasters({
      version: "v3",
      auth,
    });

    const { startDate, endDate } = getDefaultGscDates();

    const response = await webmasters.searchanalytics.query({
      siteUrl: FIXED_SITE_URL,
      requestBody: {
        startDate,
        endDate,
        dimensions: ["query"],
        rowLimit: 10,
      },
    });

    res.json({
      ok: true,
      siteUrl: FIXED_SITE_URL,
      startDate,
      endDate,
      dimensions: ["query"],
      rows: response.data.rows || [],
      responseAggregationType: response.data.responseAggregationType || null,
    });
  } catch (error) {
    console.error("Error en /test-query:", error);

    res.status(500).json({
      ok: false,
      error: "No se pudo consultar Search Console",
      details: error.message,
      fixedSite: FIXED_SITE_URL,
    });
  }
});

app.post("/search-analytics/query", requireGoogleAuth, async (req, res) => {
  try {
    const {
      startDate,
      endDate,
      dimensions = ["query"],
      rowLimit = 25,
    } = req.body || {};

    if (!startDate || !endDate) {
      return res.status(400).json({
        ok: false,
        error: "startDate y endDate son requeridos",
      });
    }

    const auth = await getAuthorizedClient();

    const webmasters = google.webmasters({
      version: "v3",
      auth,
    });

    const response = await webmasters.searchanalytics.query({
      siteUrl: FIXED_SITE_URL,
      requestBody: {
        startDate,
        endDate,
        dimensions,
        rowLimit,
      },
    });

    res.json({
      siteUrl: FIXED_SITE_URL,
      startDate,
      endDate,
      dimensions,
      rows: response.data.rows || [],
      responseAggregationType: response.data.responseAggregationType || null,
    });
  } catch (error) {
    console.error("Error en /search-analytics/query:", error);

    res.status(500).json({
      ok: false,
      error: "No se pudo consultar Search Console",
      details: error.message,
      fixedSite: FIXED_SITE_URL,
    });
  }
});

app.get("/debug-redis", async (req, res) => {
  try {
    const raw = await redis.get(TOKEN_KEY);

    res.json({
      hasRedisUrl: Boolean(process.env.REDIS_URL),
      tokenKeyExists: Boolean(raw),
      raw: raw ? JSON.parse(raw) : null,
      fixedSite: FIXED_SITE_URL,
    });
  } catch (error) {
    res.status(500).json({
      ok: false,
      error: error.message,
      fixedSite: FIXED_SITE_URL,
    });
  }
});

app.get("/reset-tokens", async (req, res) => {
  try {
    await redis.del(TOKEN_KEY);

    res.json({
      ok: true,
      message: "Tokens borrados correctamente",
      tokenKey: TOKEN_KEY,
      fixedSite: FIXED_SITE_URL,
    });
  } catch (error) {
    res.status(500).json({
      ok: false,
      error: error.message,
    });
  }
});

app.get("/ga4/auth-status", async (req, res) => {
  try {
    const stored = await loadTokens();

    res.json({
      ok: true,
      ga4Connected: Boolean(
        stored?.access_token &&
          stored?.scope?.includes(
            "https://www.googleapis.com/auth/analytics.readonly"
          )
      ),
      propertyId: GA4_PROPERTY_ID || null,
      email: stored?.email || null,
      scope: stored?.scope || null,
      fixedSite: FIXED_SITE_URL,
    });
  } catch (error) {
    res.status(500).json({
      ok: false,
      ga4Connected: false,
      error: error.message,
    });
  }
});

app.get("/ga4/test-report", requireGoogleAuth, async (req, res) => {
  try {
    const result = await runGa4Report({
      startDate: "30daysAgo",
      endDate: "yesterday",
      dimensions: ["sessionDefaultChannelGroup"],
      metrics: ["sessions", "totalUsers", "screenPageViews"],
      limit: 10,
    });

    res.json({
      ok: true,
      report: result,
    });
  } catch (error) {
    console.error("Error en /ga4/test-report:", error);

    res.status(500).json({
      ok: false,
      error: "No se pudo consultar GA4",
      details: error.message,
      fixedSite: FIXED_SITE_URL,
    });
  }
});

app.post("/ga4/report", requireGoogleAuth, async (req, res) => {
  try {
    const {
      startDate,
      endDate,
      dimensions = ["date"],
      metrics = ["sessions", "totalUsers", "screenPageViews"],
      limit = 25,
    } = req.body || {};

    if (!startDate || !endDate) {
      return res.status(400).json({
        ok: false,
        error: "startDate y endDate son requeridos",
      });
    }

    const result = await runGa4Report({
      startDate,
      endDate,
      dimensions,
      metrics,
      limit,
    });

    res.json({
      ok: true,
      report: result,
    });
  } catch (error) {
    console.error("Error en /ga4/report:", error);

    res.status(500).json({
      ok: false,
      error: "No se pudo consultar GA4",
      details: error.message,
      fixedSite: FIXED_SITE_URL,
    });
  }
});

app.listen(PORT, () => {
  console.log(`GSC + GA4 backend 400 Conejos corriendo en puerto ${PORT}`);
  console.log(`Fixed site: ${FIXED_SITE_URL}`);
});