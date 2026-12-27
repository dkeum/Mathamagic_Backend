const express = require("express");
const router = express.Router();

const leadsDashboardController = require("../controller/leadsDashboardController");
const applyCustomCors = require("./customCorsHelper/helperFunctions/customCors");

applyCustomCors(router);


// Owner only: the controller checks the access_token cookie against OWNER_USER_ID
router.get("/leads/dashboard", leadsDashboardController.getLeadsDashboard);
router.post("/leads/manual", leadsDashboardController.addLeads);
router.post("/leads/:id/start-emails", leadsDashboardController.startLeadEmails);
router.post("/leads/:id/stop-emails", leadsDashboardController.stopLeadEmails);
router.post("/leads/:id/unqualify", leadsDashboardController.unqualifyLead);
router.post("/leads/:id/requalify", leadsDashboardController.requalifyLead);
router.post("/leads/:id/send-next-email", leadsDashboardController.sendNextEmail);

module.exports = router;