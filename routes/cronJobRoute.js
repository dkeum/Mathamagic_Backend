const express = require("express");
const router = express.Router();

const { cleanUpOldVideos } = require("../api/cron/cleanupvideos");

const { refreshFxRate } = require("../api/cron/refresh-fx-rate")
const { sendBookingReminders } = require("../api/cron/send-booking-reminders");

const m = require("../api/cron/manual-triggers");
router.get("/cron/run-lead-worker", m.cronRunLeadWorker);
router.post("/admin/test/leads", m.addLeads);
router.get("/admin/test/leads/progress", m.leadProgress);
router.get("/admin/test/booking-progress", m.bookingProgress);
router.post("/admin/test/run-lead-worker", m.runLeadWorkerNow);
router.post("/admin/test/send-booking-reminders", m.runReminders);

// Vercel Cron Endpoint
router.get("/cron/cleanup", cleanUpOldVideos);
router.get("/cron/refresh-fx-rate", refreshFxRate);
router.get("/cron/send-booking-reminders", sendBookingReminders);
router.get("/cron/run-lead-worker", m.cronRunLeadWorker)

module.exports = router;