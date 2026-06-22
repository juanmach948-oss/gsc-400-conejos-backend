require("dotenv").config({ path: ".env" });

const express = require("express");
const session = require("express-session");
const { google } = require("googleapis");
const Redis = require("ioredis");

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3000;

const redis = new Redis(process.env.REDIS_URL);
const TOKEN_KEY = "google_search_console_tokens_mundo_cuervo_en";

const FIXED_SITE_URL = "https://mundocuervo.com/";
const FIXED_PERMISSION_LEVEL = "siteOwner";

const GA4_PROPERTY_ID = process.env.GA4_PROPERTY_ID;

const SCOPES = [
  "https://www.googleapis.com/auth/webmasters.readonly",
  "https://www.googleapis.com/auth/analytics.readonly",
  "openid",
  "https://www.googleapis.com/auth/userinfo.email",
];

app.use(
  session({
    secret: process.env.SESSION_SECRET,
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      secure: false,
      maxAge: 1000 * 60 * 60 * 24,
    },
  })
);

function createOAuthClient() {
  return new google.auth.OAuth2(
    process.env.GOOGLE_CLIENT_ID,
    process.env.GOOGLE_CLIENT_SECRET,
    process.env.GOOGLE_REDIRECT_URI
  );
}

async function saveTokens(tokens, email = null) {
  const existingRaw = await redis.get(TOKEN_KEY);
  const existing = existingRaw ? JSON.parse(existingRaw) : {};

  const merged = {
    email: email || existing.email || null,
    access_token: tokens.access_token || existing.access_token || null,
    refresh_token: tokens.refresh_token || existing.refresh_token || null,
    expiry_date: tokens.expiry_date || existing.expiry_date || null,
    scope: tokens.scope || existing.scope || null,
    token_type: tokens.token_type || existing.token_type || null,
    updated_at: new Date().toISOString(),
  };

  await redis.set(TOKEN_KEY, JSON.stringify(merged));
}

async function loadTokens() {
  const raw = await redis.get(TOKEN_KEY);
  return raw ? JSON.parse(raw) : null;
}

async function requireGoogleAuth(req, res, next) {
  try {
    const tokens = await loadTokens();

    if (!tokens) {
      return res.status(401).json({
        error: "Google account not connected",
        loginUrl: "/google/login",
      });
    }

    next();
  } catch (error) {
    console.error("Error validating Google auth:", error);
    return res.status(500).json({
      error: "Error validating Google connection",
      details: error.message,
    });
  }
}

async function getAuthorizedClient() {
  const stored = await loadTokens();

  if (!stored) {
    throw new Error("Google account not connected");
  }

  const oauth2Client = createOAuthClient();

  oauth2Client.setCredentials({
    access_token: stored.access_token,
    refresh_token: stored.refresh_token,
    expiry_date: stored.expiry_date ? Number(stored.expiry_date) : undefined,
    scope: stored.scope || undefined,
    token_type: stored.token_type || undefined,
  });

  await oauth2Client.getAccessToken();

  const refreshed = oauth2Client.credentials || {};
  await saveTokens(refreshed, stored.email || null);

  return oauth2Client;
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
    message: "GSC backend Mundo Cuervo EN funcionando",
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
    const code = req.query.code;

    if (!code) {
      return res.status(400).send("Falta el parámetro code");
    }

    const oauth2Client = createOAuthClient();
    const { tokens } = await oauth2Client.getToken(code);

    oauth2Client.setCredentials(tokens);

    const oauth2 = google.oauth2({
      auth: oauth2Client,
      version: "v2",
    });

    const me = await oauth2.userinfo.get();
    const email = me.data.email || null;

    await saveTokens(tokens, email);

    res.send(`Cuenta conectada y guardada correctamente: ${email}`);
  } catch (error) {
    console.error("Error en callback:", error);
    res.status(500).send("Error conectando Google");
  }
});

app.get("/auth-status", async (req, res) => {
  try {
    const tokens = await loadTokens();

    res.json({
      connected: !!tokens,
      email: tokens?.email || null,
      hasAccessToken: !!tokens?.access_token,
      hasRefreshToken: !!tokens?.refresh_token,
      expiryDate: tokens?.expiry_date || null,
      fixedSite: FIXED_SITE_URL,
      scope: tokens?.scope || null,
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
      user: stored?.email ? { email: stored.email } : null,
      sites: [
        {
          siteUrl: FIXED_SITE_URL,
          permissionLevel: FIXED_PERMISSION_LEVEL,
        },
      ],
    });
  } catch (error) {
    console.error("Error listando sitios:", error);
    res.status(500).json({
      error: "No se pudieron listar los sitios",
      details: error.message,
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
    } = req.body;

    if (!startDate || !endDate) {
      return res.status(400).json({
        error: "startDate y endDate son obligatorios",
      });
    }

    const siteUrl = FIXED_SITE_URL;
    const auth = await getAuthorizedClient();

    const searchconsole = google.searchconsole({
      version: "v1",
      auth,
    });

    const response = await searchconsole.searchanalytics.query({
      siteUrl,
      requestBody: {
        startDate,
        endDate,
        dimensions,
        rowLimit,
      },
    });

    res.json({
      siteUrl,
      startDate,
      endDate,
      dimensions,
      rows: response.data.rows || [],
      responseAggregationType:
        response.data.responseAggregationType || null,
    });
  } catch (error) {
    console.error("Error consultando Search Analytics:", error);
    res.status(500).json({
      error: "No se pudo consultar Search Analytics",
      details: error.message,
    });
  }
});

app.get("/test-query", requireGoogleAuth, async (req, res) => {
  try {
    const auth = await getAuthorizedClient();

    const searchconsole = google.searchconsole({
      version: "v1",
      auth,
    });

    const response = await searchconsole.searchanalytics.query({
      siteUrl: FIXED_SITE_URL,
      requestBody: {
        startDate: "2026-03-01",
        endDate: "2026-03-31",
        dimensions: ["query"],
        rowLimit: 10,
      },
    });

    res.json({
      ok: true,
      fixedSite: FIXED_SITE_URL,
      rows: response.data.rows || [],
      responseAggregationType: response.data.responseAggregationType || null,
    });
  } catch (error) {
    console.error("Error en /test-query:", error);
    res.status(500).json({
      error: "No se pudo consultar Search Analytics",
      details: error.message,
    });
  }
});

app.get("/debug-redis", async (req, res) => {
  try {
    const raw = await redis.get(TOKEN_KEY);
    res.json({
      hasRedisUrl: !!process.env.REDIS_URL,
      tokenKeyExists: !!raw,
      raw: raw ? JSON.parse(raw) : null,
      fixedSite: FIXED_SITE_URL,
    });
  } catch (error) {
    res.status(500).json({
      error: error.message,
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

app.get("/ga4/auth-status", requireGoogleAuth, async (req, res) => {
  try {
    const tokens = await loadTokens();
    const scope = tokens?.scope || "";

    res.json({
      ok: true,
      ga4Connected: scope.includes(
        "https://www.googleapis.com/auth/analytics.readonly"
      ),
      propertyId: GA4_PROPERTY_ID || null,
      email: tokens?.email || null,
      scope,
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
    } = req.body;

    if (!startDate || !endDate) {
      return res.status(400).json({
        error: "startDate y endDate son obligatorios",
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
    });
  }
});

app.listen(PORT, () => {
  console.log(`Servidor corriendo en puerto ${PORT}`);
});