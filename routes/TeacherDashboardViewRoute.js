const express = require("express");

const router = express.Router();
const c = require("../controller/TeacherDashboardViewController");
const applyCustomCors = require("./customCorsHelper/helperFunctions/customCors");

applyCustomCors(router)

const teacher = c.requireTeacher;
const owned = [c.requireTeacher, c.requireClassroom];

router.get("/teacher/me", teacher, (req, res) => res.json({ is_teacher: true }));
router.get("/teacher/classrooms", teacher, c.listClassrooms);
router.post("/teacher/classrooms", teacher, c.createClassroom);
router.get("/teacher/search-students", owned, c.searchStudents);
router.post("/teacher/add-student", owned, c.AddStudentsToClass);
router.get("/teacher/view-classroom", owned, c.viewClassroom);
router.delete("/teacher/remove-student", owned, c.removeStudentFromClass);
router.post("/teacher/assign-homework", owned, c.assignHomework);
router.delete("/teacher/assign-homework", owned, c.unassignHomework);
router.put("/teacher/attendance", owned, c.saveAttendance);
router.patch("/teacher/preferences", owned, c.savePreferences);
router.get("/teacher/student-history", owned, c.studentHistory);
router.get("/teacher/curricula", teacher, c.listCurricula);
router.patch("/teacher/curriculum", teacher, c.requireClassroom, c.saveCurriculum);

module.exports = router;