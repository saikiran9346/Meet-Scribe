const path = require("path");
const admin = require("firebase-admin");

let db;

// Detect test or CI environment
const isCI = process.env.CI === "true" || process.env.NODE_ENV === "test";

// In-memory mock Firestore for CI / automated testing
function createMockFirestore() {
  const store = new Map();

  const makeDocRef = (colName, docId) => ({
    get: async () => {
      const data = store.get(`${colName}/${docId}`);
      return {
        exists: !!data,
        id: docId,
        data: () => data || null,
      };
    },
    set: async (data, options = {}) => {
      const existing = options.merge ? (store.get(`${colName}/${docId}`) || {}) : {};
      store.set(`${colName}/${docId}`, { ...existing, ...data, id: docId });
      return {};
    },
    delete: async () => {
      store.delete(`${colName}/${docId}`);
      return {};
    },
  });

  const makeQuery = (colName, filters = [], limitCount = null) => ({
    where: (field, op, val) => makeQuery(colName, [...filters, { field, op, val }], limitCount),
    orderBy: () => makeQuery(colName, filters, limitCount),
    limit: (n) => makeQuery(colName, filters, n),
    get: async () => {
      let results = [];
      for (const [key, val] of store.entries()) {
        if (key.startsWith(`${colName}/`)) {
          let match = true;
          for (const f of filters) {
            if (f.op === "==" && val[f.field] !== f.val) {
              match = false;
              break;
            }
          }
          if (match) {
            results.push({
              id: val.sessionId || val.id || key.split("/")[1],
              data: () => val,
            });
          }
        }
      }
      if (limitCount) {
        results = results.slice(0, limitCount);
      }
      return {
        docs: results,
        empty: results.length === 0,
        size: results.length,
        forEach: (fn) => results.forEach(fn),
      };
    },
  });

  return {
    collection: (colName) => ({
      doc: (docId) => makeDocRef(colName, docId),
      where: (field, op, val) => makeQuery(colName, [{ field, op, val }]),
      orderBy: () => makeQuery(colName),
      limit: (n) => makeQuery(colName, [], n),
      get: async () => makeQuery(colName).get(),
    }),
    settings: () => {},
  };
}

function loadServiceAccount() {
  if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
    return JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
  }
  const candidatePaths = [
    path.resolve(__dirname, "..", "..", "serviceAccount.json"),
    path.resolve(__dirname, "..", "serviceAccount.json"),
  ];
  for (const candidate of candidatePaths) {
    try {
      return require(candidate);
    } catch (_) {}
  }
  throw new Error("serviceAccount.json not found and FIREBASE_SERVICE_ACCOUNT_JSON is not set");
}

// In CI / test environment, use mock database directly to avoid hanging network calls
if (isCI) {
  console.log("ℹ️ CI/Test environment detected — using mock in-memory Firestore");
  db = createMockFirestore();
} else {
  try {
    const serviceAccount = loadServiceAccount();

    // Check if it is a placeholder/mock credentials file
    if (
      serviceAccount.project_id === "meetscribe-ci-test" ||
      !serviceAccount.private_key ||
      serviceAccount.private_key.includes("FakePK")
    ) {
      console.log("ℹ️ Mock serviceAccount detected — using mock in-memory Firestore");
      db = createMockFirestore();
    } else {
      if (!admin.apps.length) {
        admin.initializeApp({
          credential: admin.credential.cert(serviceAccount),
        });
      }
      db = admin.firestore();
      db.settings({ ignoreUndefinedProperties: true });
      db.collection("test").limit(1).get()
        .then(() => console.log("Firestore connected OK"))
        .catch((err) => console.log("Firestore connection FAILED:", err.message));
    }
  } catch (err) {
    console.warn("Firebase init skipped:", err.message);
    db = createMockFirestore();
  }
}

function parseTestUser(token) {
  if (!isCI) return null;
  if (token === "test-token") {
    return { uid: "test-user", email: "test@example.com" };
  }
  if (token && token.startsWith("test-token-")) {
    const uid = token.slice("test-token-".length).trim();
    if (uid) return { uid, email: `${uid}@example.com` };
  }
  return null;
}

async function verifySocketToken(token) {
  if (!token || token === "null" || token === "undefined") {
    throw new Error("No token provided");
  }
  const testUser = parseTestUser(token);
  if (testUser) return testUser;

  if (!admin.apps.length) {
    throw new Error("Authentication service unavailable");
  }
  return await admin.auth().verifyIdToken(token);
}

const verifyToken = async (req, res, next) => {
  const header = req.headers.authorization;
  if (!header?.startsWith("Bearer ")) {
    return res.status(401).json({ error: "No token provided" });
  }

  const token = header.split("Bearer ")[1];
  if (!token || token === "null" || token === "undefined") {
    return res.status(401).json({ error: "No token provided" });
  }

  const testUser = parseTestUser(token);
  if (testUser) {
    req.user = testUser;
    return next();
  }

  try {
    if (!admin.apps.length) {
      return res.status(503).json({ error: "Authentication service unavailable" });
    }
    req.user = await admin.auth().verifyIdToken(token);
    return next();
  } catch (err) {
    console.error("Auth error:", err.message);
    return res.status(401).json({ error: "Invalid token" });
  }
};

module.exports = { verifyToken, verifySocketToken, admin, db };