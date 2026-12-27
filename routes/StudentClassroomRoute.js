const express = require("express");
const router = express.Router();
const c = require("../controller/studentClassroomController");
const applyCustomCors = require("./customCorsHelper/helperFunctions/customCors");

applyCustomCors(router);

router.get("/student/my-classroom", c.requireStudent, c.getMyClassroom);

module.exports = router;
