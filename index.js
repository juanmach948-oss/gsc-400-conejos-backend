require("dotenv").config({ path: ".env" });

const express = require("express");
const session = require("express-session");
const { google } = require("googleapis");

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3000;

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

function requireGoogleAuth(req, res, next) {
  if (!req.session.tokens) {
    return res.status(401).json({
      error: "Google account not connected",
      loginUrl: "/google/login",
    });
  }
  next();
}

async function getAuthorizedClient(req) {
  const oauth2Client = createOAuthClient();
  oauth2Client.setCredentials(req.session.tokens);

  const accessToken = await oauth2Client.getAccessToken();
  if (!accessToken || !accessToken.token) {
    throw new Error("No se pudo obtener access token");
  }

  req.session.tokens = oauth2Client.credentials;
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

    if (!code) {
      return res.status(400).send("Falta el parámetro code");
    }

    const oauth2Client = createOAuthClient();
    const { tokens } = await oauth2Client.getToken(code);

    oauth2Client.setCredentials(tokens);
    req.session.tokens = tokens;

    const oauth2 = google.oauth2({
      auth: oauth2Client,
      version: "v2",
    });

    const me = await oauth2.userinfo.get();
    req.session.user = {
      email: me.data.email,
    };

    res.send(`Cuenta conectada correctamente: ${req.session.user.email}`);
  } catch (error) {
    console.error("Error en callback:", error);
    res.status(500).send("Error conectando Google");
  }
});

app.get("/sites", requireGoogleAuth, async (req, res) => {
  try {
    const auth = await getAuthorizedClient(req);

    const searchconsole = google.searchconsole({
      version: "v1",
      auth,
    });

    const response = await searchconsole.sites.list();

    res.json({
      user: req.session.user || null,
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

    const auth = await getAuthorizedClient(req);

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

app.listen(PORT, () => {
  console.log(`Servidor corriendo en http://localhost:${PORT}`);
});
app.get("/test-query", requireGoogleAuth, async (req, res) => {
  try {
    const auth = await getAuthorizedClient(req);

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