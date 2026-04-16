require("dotenv").config({ path: ".env" });

const express = require("express");
const session = require("express-session");
const { google } = require("googleapis");
const Redis = require("ioredis");

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3000;

const redis = new Redis(process.env.REDIS_URL);
const TOKEN_KEY = "google_search_console_tokens";

const SCOPES = [
  "https://www.googleapis.com/auth/webmasters.readonly",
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

app.get("/", (req, res) => {
  res.json({
    ok: true,
    message: "GSC backend funcionando",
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

    console.log("CALLBACK HIT");
    console.log("Has code:", !!code);

    if (!code) {
      return res.status(400).send("Falta el parámetro code");
    }

    const oauth2Client = createOAuthClient();
    const { tokens } = await oauth2Client.getToken(code);

    console.log("Tokens received:", {
      hasAccessToken: !!tokens.access_token,
      hasRefreshToken: !!tokens.refresh_token,
      expiryDate: tokens.expiry_date || null,
      scope: tokens.scope || null,
      tokenType: tokens.token_type || null,
    });

    oauth2Client.setCredentials(tokens);

    const oauth2 = google.oauth2({
      auth: oauth2Client,
      version: "v2",
    });

    const me = await oauth2.userinfo.get();
    const email = me.data.email || null;

    console.log("User email:", email);

    await saveTokens(tokens, email);

    const saved = await loadTokens();
    console.log("Saved in Redis:", {
      exists: !!saved,
      hasAccessToken: !!saved?.access_token,
      hasRefreshToken: !!saved?.refresh_token,
      email: saved?.email || null,
    });

    res.send(`Cuenta conectada y guardada correctamente: ${email}`);
  } catch (error) {
    console.error("Error en callback:", error);
    res.status(500).send("Error conectando Google");
  }
});

app.get("/sites", requireGoogleAuth, async (req, res) => {
  try {
    const auth = await getAuthorizedClient();

    const searchconsole = google.searchconsole({
      version: "v1",
      auth,
    });

    const response = await searchconsole.sites.list();

    const stored = await loadTokens();

    res.json({
      user: stored?.email ? { email: stored.email } : null,
      sites: response.data.siteEntry || [],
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
      siteUrl,
      startDate,
      endDate,
      dimensions = ["query"],
      rowLimit = 25,
    } = req.body;

    if (!siteUrl || !startDate || !endDate) {
      return res.status(400).json({
        error: "siteUrl, startDate y endDate son obligatorios",
      });
    }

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
      siteUrl: "https://cuervotradicional.com.mx/",
      requestBody: {
        startDate: "2026-03-01",
        endDate: "2026-03-31",
        dimensions: ["query"],
        rowLimit: 10,
      },
    });

    res.json({
      ok: true,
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
    const raw = await redis.get("google_search_console_tokens");
    res.json({
      hasRedisUrl: !!process.env.REDIS_URL,
      tokenKeyExists: !!raw,
      raw: raw ? JSON.parse(raw) : null
    });
  } catch (error) {
    res.status(500).json({
      error: error.message
    });
  }
});
app.listen(PORT, () => {
  console.log(`Servidor corriendo en puerto ${PORT}`);
});