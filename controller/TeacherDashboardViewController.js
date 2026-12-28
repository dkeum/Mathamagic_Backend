const crypto = require("crypto");
const asyncHandler = require("express-async-handler");
const supabase = require("../config/supabaseClient");
// auth
const db = require("../config/supabaseClient");            // tables

// Throw on Supabase errors so asyncHandler reports them
const run = async (query) => {
    const { data, error } = await query;
    if (error) throw new Error(error.message);
    return data;
};

const requireTeacher = asyncHandler(async (req, res, next) => {
    const authHeader = req.headers.authorization;
    const token = req.headers.authorization?.split(" ")[1] || req.cookies?.access_token;
    if (!token) {
        // console.log("No token. Cookie names:", Object.keys(req.cookies || {}));
        return res.status(401).json({ error: "No token received." });
    }

    const { data, error } = await supabase.auth.getUser(token);
    if (error || !data?.user) {
        // console.log("getUser failed:", error?.message);
        return res.status(401).json({ error: "Token rejected." });
    }

    const me = await run(db.from("Student").select("id").eq("email", data.user.email).maybeSingle());
    const row = me && await run(db.from("teacher").select("student_id").eq("student_id", me.id).maybeSingle());
    if (!row) return res.status(403).json({ error: "Teachers only." });


    // console.log("this si the data", token, authHeader, me, row)
    req.teacherId = row.student_id;
    next();
});

// Every classroom route must prove the classroom belongs to this teacher
const requireClassroom = asyncHandler(async (req, res, next) => {
    const id = req.body?.classroom_id || req.query.classroom_id;
    if (!id) return res.status(400).json({ error: "classroom_id is required." });
    const classroom = await run(db.from("classroom").select("*")
        .eq("id", id).eq("teacher_id", req.teacherId).maybeSingle());
    if (!classroom) return res.status(404).json({ error: "Classroom not found." });
    req.classroom = classroom;
    next();
});

// @ GET  /teacher/classrooms
const listClassrooms = asyncHandler(async (req, res) => {

    // console.log("teacherId", req.teacherId)
    res.json(await run(db.from("classroom").select("id, name, join_code")
        .eq("teacher_id", req.teacherId).order("created_at")));
});

// @ POST /teacher/classrooms   { name }
const createClassroom = asyncHandler(async (req, res) => {
    const name = String(req.body.name || "").trim();
    if (!name) return res.status(400).json({ error: "Give the classroom a name." });
    const join_code = crypto.randomBytes(4).toString("hex").toUpperCase();
    res.status(201).json(await run(db.from("classroom")
        .insert({ name, join_code, teacher_id: req.teacherId })
        .select("id, name, join_code").single()));
});

// @ GET  /teacher/search-students?classroom_id=&q=
const searchStudents = asyncHandler(async (req, res) => {
    const q = String(req.query.q || "").trim().slice(0, 60).replace(/[%\\]/g, "").replace(/_/g, "\\_");
    if (q.length < 2) return res.json([]);

    const find = (column) => run(db.from("Student").select("id, name, email, grade")
        .ilike(column, `%${q}%`).limit(8));
    const [byName, byEmail, members] = await Promise.all([
        find("name"), find("email"),
        run(db.from("classroom_student").select("student_id").eq("classroom_id", req.classroom.id)),
    ]);
    const taken = new Set(members.map((m) => m.student_id));
    const unique = new Map([...byName, ...byEmail].map((s) => [s.id, s]));

    res.json([...unique.values()].filter((s) => !taken.has(s.id)).slice(0, 8)
        .map((s) => ({ ...s, email: s.email.replace(/^(.{2}).*(@.*)$/, "$1***$2") })));
});

// @ POST
// ROUTE: /teacher/add-student   { classroom_id, student_id }
const AddStudentsToClass = asyncHandler(async (req, res) => {
    const { student_id } = req.body;
    if (!student_id) return res.status(400).json({ error: "student_id is required." });
    await run(db.from("classroom_student").upsert(
        { classroom_id: req.classroom.id, student_id },
        { onConflict: "classroom_id,student_id", ignoreDuplicates: true }));
    res.status(201).json({ ok: true });
});

// @ DELETE
// ROUTE: /teacher/remove-student?classroom_id=&student_id=
const removeStudentFromClass = asyncHandler(async (req, res) => {
    if (!req.query.student_id) return res.status(400).json({ error: "student_id is required." });
    await run(db.from("classroom_student").delete()
        .eq("classroom_id", req.classroom.id).eq("student_id", req.query.student_id));
    res.json({ ok: true });
});

// @ GET
// ROUTE: /teacher/view-classroom?classroom_id=   (one call hydrates the page)
const viewClassroom = asyncHandler(async (req, res) => {
    const cid = req.classroom.id;
    const [members, assigned, attendance, library] = await Promise.all([
        run(db.from("classroom_student").select("student:Student(id, name, grade)").eq("classroom_id", cid)),
        run(db.from("classroom_homework")
            .select("due_at, homework(id, topic_id, topic_name, description, access_code)")
            .eq("classroom_id", cid).order("due_at")),
        run(db.from("attendance").select("student_id, session_date, status").eq("classroom_id", cid)),
        run(db.from("homework").select("id, topic_name, access_code, grade")
            .eq("is_published", true).order("grade")),
    ]);

    const students = members.map((m) => m.student).sort((a, b) => a.name.localeCompare(b.name));
    const ids = students.map((s) => s.id);
    const hwIds = assigned.map((a) => a.homework.id);
    const topicIds = [...new Set(assigned.map((a) => a.homework.topic_id).filter(Boolean))];

    const [attempts, exams, topics] = await Promise.all([
        ids.length && hwIds.length
            ? run(db.from("homework_attempt")
                .select("student_id, homework_id, num_correct, total_questions, submitted_at")
                .in("student_id", ids).in("homework_id", hwIds))
            : [],
        ids.length
            ? run(db.from("final_exam_session").select("student_id, total_score, passed, created_at")
                .in("student_id", ids).not("total_score", "is", null).order("created_at"))
            : [],
        topicIds.length ? run(db.from("Topic").select("id, name").in("id", topicIds)) : [],
    ]);
    const topicName = new Map(topics.map((t) => [t.id, t.name]));

    const assignments = assigned.map(({ due_at, homework: h }) => {
        const scores = {}; // best attempt per student, as a percentage
        const onTime = {};
        attempts.filter((a) => a.homework_id === h.id).forEach((a) => {
            const pct = Math.round((a.num_correct / a.total_questions) * 100);
            scores[a.student_id] = Math.max(scores[a.student_id] ?? 0, pct);
            if (new Date(a.submitted_at) <= new Date(due_at)) onTime[a.student_id] = true;
        });
        return { ...h, due_at, scores, onTime, topic: topicName.get(h.topic_id) || h.topic_name };
    });

    // latest final exam per student (rows are oldest first)
    const finalExams = Object.fromEntries(exams.map((e) => [e.student_id, e]));

    res.json({ classroom: req.classroom, students, assignments, finalExams, attendance, library });
});

// @ POST /teacher/assign-homework   { classroom_id, homework_id, due_at }
const assignHomework = asyncHandler(async (req, res) => {
    const { homework_id, due_at } = req.body;
    if (!homework_id || Number.isNaN(Date.parse(due_at)))
        return res.status(400).json({ error: "Pick a worksheet and a due date." });
    await run(db.from("classroom_homework").upsert(
        { classroom_id: req.classroom.id, homework_id, due_at },
        { onConflict: "classroom_id,homework_id" }));
    res.status(201).json({ ok: true });
});

// @ DELETE /teacher/assign-homework?classroom_id=&homework_id=
const unassignHomework = asyncHandler(async (req, res) => {
    await run(db.from("classroom_homework").delete()
        .eq("classroom_id", req.classroom.id).eq("homework_id", req.query.homework_id));
    res.json({ ok: true });
});

// @ PUT /teacher/attendance   { classroom_id, session_date, records: [{student_id, status}] }
const saveAttendance = asyncHandler(async (req, res) => {
    const { session_date, records } = req.body;
    if (!session_date || !Array.isArray(records) || !records.length)
        return res.status(400).json({ error: "Mark at least one student." });
    const members = await run(db.from("classroom_student").select("student_id").eq("classroom_id", req.classroom.id));
    const allowed = new Set(members.map((m) => m.student_id));
    const rows = records.filter((r) => allowed.has(r.student_id))
        .map(({ student_id, status }) => ({ classroom_id: req.classroom.id, student_id, session_date, status }));
    await run(db.from("attendance").upsert(rows, { onConflict: "classroom_id,student_id,session_date" }));
    res.json({ ok: true });
});

// @ PATCH /teacher/preferences   { classroom_id, target_score, dashboard_prefs }
const savePreferences = asyncHandler(async (req, res) => {
    const target = Number(req.body.target_score);
    if (!(target >= 0 && target <= 100)) return res.status(400).json({ error: "Target must be 0 to 100." });
    const { selected = null, byTopic = false } = req.body.dashboard_prefs || {};
    await run(db.from("classroom")
        .update({ target_score: target, dashboard_prefs: { selected, byTopic } })
        .eq("id", req.classroom.id));
    res.json({ ok: true });
});


// @ GET /teacher/student-history?classroom_id=&student_id=
const studentHistory = asyncHandler(async (req, res) => {
    const { student_id } = req.query;
    if (!student_id) return res.status(400).json({ error: "student_id is required." });

    // Teachers can only see students in their own class
    const member = await run(db.from("classroom_student").select("student_id")
        .eq("classroom_id", req.classroom.id).eq("student_id", student_id).maybeSingle());
    if (!member) return res.status(404).json({ error: "Student is not in this class." });

    const [attempts, assigned] = await Promise.all([
        run(db.from("homework_attempt")
            .select("id, homework_id, access_code, num_correct, total_questions, submitted_at, homework(topic_name)")
            .eq("student_id", student_id).order("submitted_at", { ascending: false })),
        run(db.from("classroom_homework").select("homework_id, due_at").eq("classroom_id", req.classroom.id)),
    ]);
    const due = new Map(assigned.map((a) => [a.homework_id, a.due_at]));

    res.json(attempts.map(({ homework, ...a }) => ({
        ...a, topic_name: homework.topic_name, due_at: due.get(a.homework_id) || null,
    })));
});


// @ GET /teacher/curricula
const listCurricula = asyncHandler(async (req, res) => {
    // console.log("listCurricula called");
    res.json(await run(db.from("curriculum").select("id, name, units").order("grade")));
});

// @ PATCH /teacher/curriculum   { classroom_id, curriculum_id, schedule }
const saveCurriculum = asyncHandler(async (req, res) => {
    const { curriculum_id = null, schedule = {} } = req.body;
    const valid = schedule && typeof schedule === "object" && !Array.isArray(schedule)
        && Object.values(schedule).every((d) => /^\d{4}-\d{2}-\d{2}$/.test(d));
    if (!valid) return res.status(400).json({ error: "Invalid schedule." });
    await run(db.from("classroom").update({ curriculum_id, schedule }).eq("id", req.classroom.id));
    res.json({ ok: true });
});
// add both to module.exports

module.exports = {
    requireTeacher, requireClassroom, listClassrooms, createClassroom, searchStudents,
    AddStudentsToClass, viewClassroom, removeStudentFromClass,
    assignHomework, unassignHomework, saveAttendance, savePreferences, studentHistory, listCurricula, saveCurriculum,
};