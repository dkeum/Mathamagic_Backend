const express = require("express");
const router = express.Router();

const leadGenerateController = require("../controller/leadGenerateController");
const applyCustomCors = require("./customCorsHelper/helperFunctions/customCors");

applyCustomCors(router)


const leadFollowUp = require("../controller/1_EmailFunnel_LeadFollowUp");

// Public: no auth, the signed token in the link is the credential
router.get("/api/leads/unsubscribe", leadFollowUp.unsubscribe);
router.get("/contact-email", leadGenerateController.confirmContactEmail);
router.get("/booking-confirmation", leadGenerateController.confirmBookingEmail);


module.exports = router;