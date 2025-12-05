const express = require("express");
const path = require("path");
const session = require("express-session");
const Database = require("better-sqlite3");
const bcrypt = require("bcryptjs");

const app = express();
// Use Render's PORT if available, otherwise 3000 locally
const PORT = process.env.PORT || 3000;

// ---- SQLite database ----
const DB_FILE = path.join(__dirname, "moneypot.db");
const db = new Database(DB_FILE);

// Create tables if they don't exist
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    email TEXT PRIMARY KEY,
    password_hash TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS pots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_email TEXT NOT NULL,
    amount REAL NOT NULL,
    goal TEXT NOT NULL,
    unlock_date TEXT NOT NULL,   -- 'yyyy-mm-dd'
    created_at TEXT NOT NULL,
    broken_at TEXT,              -- ISO string or NULL
    broken_early INTEGER,        -- 1 if early, 0 otherwise, NULL if not broken
    fee REAL,                    -- fee applied when broken
    payout REAL,                 -- net payout when broken
    FOREIGN KEY (user_email) REFERENCES users(email)
  );
`);

app.use(express.urlencoded({ extended: true }));
app.use(express.json()); // for JSON APIs

app.use(
  session({
    secret: "change_this_secret_key",
    resave: false,
    saveUninitialized: false,
    cookie: { maxAge: 1000 * 60 * 60 * 2 }, // 2 hours
  })
);

// ---- Helpers ----

function requireLogin(req, res, next) {
  if (!req.session.user) {
    return res.redirect("/login");
  }
  next();
}

function mapPotRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    amount: row.amount,
    goal: row.goal,
    unlockDate: row.unlock_date,
    createdAt: row.created_at,
    brokenAt: row.broken_at || null,
    brokenEarly:
      row.broken_early === null || row.broken_early === undefined
        ? undefined
        : !!row.broken_early,
    fee: row.fee === null ? undefined : row.fee,
    payout: row.payout === null ? undefined : row.payout,
  };
}

// ---- Page routes ----

app.get("/", (req, res) => {
  if (req.session.user) {
    return res.redirect("/dashboard");
  }
  res.redirect("/login");
});

app.get("/login", (req, res) => {
  res.sendFile(path.join(__dirname, "views", "login.html"));
});

app.get("/register", (req, res) => {
  res.sendFile(path.join(__dirname, "views", "register.html"));
});

app.get("/dashboard", requireLogin, (req, res) => {
  res.sendFile(path.join(__dirname, "views", "dashboard.html"));
});

// ---- Auth with hashed passwords ----

const getUserStmt = db.prepare("SELECT * FROM users WHERE email = ?");
const insertUserStmt = db.prepare(
  "INSERT INTO users (email, password_hash, created_at) VALUES (?, ?, ?)"
);

app.post("/register", (req, res) => {
  const { email, password } = req.body;

  if (!email || !password) {
    return res.send('Missing email or password. <a href="/register">Go back</a>');
  }

  const existing = getUserStmt.get(email);
  if (existing) {
    return res.send(
      'User already exists. <a href="/login">Log in instead</a>'
    );
  }

  // Hash password (sync is fine for this demo)
  const hash = bcrypt.hashSync(password, 10);
  const now = new Date().toISOString();

  insertUserStmt.run(email, hash, now);

  req.session.user = { email };
  res.redirect("/dashboard");
});

app.post("/login", (req, res) => {
  const { email, password } = req.body;

  const user = getUserStmt.get(email);
  if (!user) {
    return res.send(
      'Invalid email or password. <a href="/login">Try again</a>'
    );
  }

  const ok = bcrypt.compareSync(password, user.password_hash);
  if (!ok) {
    return res.send(
      'Invalid email or password. <a href="/login">Try again</a>'
    );
  }

  req.session.user = { email };
  res.redirect("/dashboard");
});

app.post("/logout", (req, res) => {
  req.session.destroy(() => {
    res.redirect("/login");
  });
});

// ---- Pots API (SQLite-backed) ----

// Prepared statements
const getPotsForUserStmt = db.prepare(
  "SELECT * FROM pots WHERE user_email = ? ORDER BY created_at DESC"
);
const insertPotStmt = db.prepare(
  `INSERT INTO pots (user_email, amount, goal, unlock_date, created_at)
   VALUES (?, ?, ?, ?, ?)`
);
const getPotByIdForUserStmt = db.prepare(
  "SELECT * FROM pots WHERE id = ? AND user_email = ?"
);
const updateBrokenPotStmt = db.prepare(
  `UPDATE pots
   SET broken_at = ?, broken_early = ?, fee = ?, payout = ?
   WHERE id = ? AND user_email = ?`
);

// Get pots
app.get("/api/pots", requireLogin, (req, res) => {
  const email = req.session.user.email;
  const rows = getPotsForUserStmt.all(email);
  const pots = rows.map(mapPotRow);
  res.json(pots);
});

// Create pot
app.post("/api/pots", requireLogin, (req, res) => {
  const email = req.session.user.email;
  const { amount, goal, unlockDate } = req.body;

  if (!amount || !unlockDate) {
    return res.status(400).json({ error: "amount and unlockDate are required" });
  }

  const numericAmount = Number(amount);
  if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
    return res.status(400).json({ error: "amount must be a positive number" });
  }

  const finalGoal = goal && goal.trim() ? goal.trim() : "Unnamed pot";
  const now = new Date().toISOString();

  const info = insertPotStmt.run(
    email,
    numericAmount,
    finalGoal,
    unlockDate,
    now
  );

  const row = getPotByIdForUserStmt.get(info.lastInsertRowid, email);
  const pot = mapPotRow(row);

  res.status(201).json(pot);
});

// Break pot (simulate withdrawal + 0.5% fee if early)
app.post("/api/pots/:id/break", requireLogin, (req, res) => {
  const email = req.session.user.email;
  const potId = Number(req.params.id);

  if (!Number.isInteger(potId)) {
    return res.status(400).json({ error: "Invalid pot id" });
  }

  const row = getPotByIdForUserStmt.get(potId, email);
  if (!row) {
    return res.status(404).json({ error: "Pot not found" });
  }

  if (row.broken_at) {
    return res.status(400).json({ error: "Pot is already broken" });
  }

  const today = new Date();
  today.setHours(0, 0, 0, 0);

  const unlockDate = new Date(row.unlock_date + "T00:00:00");
  const isEarly =
    !isNaN(unlockDate.getTime()) && unlockDate.getTime() > today.getTime();

  const amount = Number(row.amount) || 0;
  const feeRate = 0.005; // 0.5%
  const fee = isEarly ? Math.round(amount * feeRate * 100) / 100 : 0;
  const payout = Math.round((amount - fee) * 100) / 100;

  const brokenAt = new Date().toISOString();
  const brokenEarlyFlag = isEarly ? 1 : 0;

  updateBrokenPotStmt.run(
    brokenAt,
    brokenEarlyFlag,
    fee,
    payout,
    potId,
    email
  );

  const updatedRow = getPotByIdForUserStmt.get(potId, email);
  const pot = mapPotRow(updatedRow);

  res.json({
    pot,
    fee,
    payout,
    early: isEarly,
    message: isEarly
      ? `Pot broken early. 0.5% fee of £${fee.toFixed(
          2
        )} applied. Net payout: £${payout.toFixed(2)}.`
      : `Pot broken after unlock. No fee applied. Payout: £${payout.toFixed(
          2
        )}.`,
  });
});

// ---- Fallback route: anything unmatched -> login ----
app.use((req, res) => {
  res.redirect("/login");
});

app.listen(PORT, () => {
  console.log(`MoneyPot app running on port ${PORT}`);
});
