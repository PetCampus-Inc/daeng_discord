"use strict";

// Vercel serverless entry point.
//
// Every request (pages and /api/*) is handed to the same Express app that
// `npm start` runs locally, so the dashboard behaves identically on Vercel.
const { app, dbReady } = require("../server");

module.exports = async (req, res) => {
  try {
    // The first request handled by a cold instance also makes sure the schema
    // exists (idempotent CREATE TABLE IF NOT EXISTS / ADD COLUMN IF NOT EXISTS).
    await dbReady;
  } catch (err) {
    console.error("Database init failed:", err.message);
  }
  return app(req, res);
};
