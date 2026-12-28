const asyncHandler = require("express-async-handler");
const supabase = require("../config/supabaseClient");   // auth
const db = require("../config/supabaseClient");    // tables

const run = async (query) => {
    const { data, error } = await query;
    if (error) throw error;
    return data;
};

// Identifies the student from the token. Never trust a student_id sent by the browser.
const requireStudent = asyncHandler(async (req, res, next) => {
    const token = req.headers.authorization?.split(" ")[1] || req.cookies?.access_token;
    if (!token) return res.status(401).json({ error: "Please log in again." });

    const { data, error } = await supabase.auth.getUser(token);
    if (error || !data?.user) return res.status(401).json({ error: "Please log in again." });

    const me = await run(db.from("Student").select("id").eq("email", data.user.email).maybeSingle());
    if (!me) return res.status(404).json({ error: "Student account not found." });

    req.studentId = me.id;
    next();
});

const percent = (a) => Math.round((a.num_correct / a.total_questions) * 100);

const buildClassroom = async (room, studentId) => {
    const [members, assigned] = await Promise.all([
        run(db.from("classroom_student").select("student_id").eq("classroom_id", room.id)),
        run(db.from("classroom_homework")
            .select("due_at, homework(id, topic_name, access_code)")
            .eq("classroom_id", room.id).order("due_at")),
    ]);

    const ids = members.map((m) => m.student_id);
    const hwIds = assigned.map((a) => a.homework.id);
    const attempts = hwIds.length
        ? await run(db.from("homework_attempt")
            .select("student_id, homework_id, num_correct, total_questions, submitted_at")
            .in("student_id", ids).in("homework_id", hwIds)
            .order("submitted_at"))
        : [];

    const assignments = assigned.map(({ due_at, homework: h }) => {
        const best = new Map(); // student id -> best attempt (earliest wins a tie)
        let onTime = false;
        for (const a of attempts) {
            if (a.homework_id !== h.id) continue;
            const current = best.get(a.student_id);
            if (!current || percent(a) > percent(current)) best.set(a.student_id, a);
            if (a.student_id === studentId && new Date(a.submitted_at) <= new Date(due_at)) onTime = true;
        }

        const mine = best.get(studentId);
        return {
            id: h.id,
            topic_name: h.topic_name,
            access_code: h.access_code,
            due_at,
            score: mine ? percent(mine) : null,
            submitted_at: mine?.submitted_at ?? null,
            onTime,
            // Only marks leave the server: no names or ids. Sorted so order reveals nothing.
            classScores: [...best]
                .map(([id, a]) => ({ score: percent(a), mine: id === studentId }))
                .sort((a, b) => a.score - b.score),
        };
    });

    return { id: room.id, name: room.name, schedule: room.schedule, curriculum: room.curriculum, assignments };
};

// @ GET /student/my-classroom
const getMyClassroom = asyncHandler(async (req, res) => {
    const rows = await run(db.from("classroom_student")
        .select("classroom(id, name, schedule, curriculum(name, units))").eq("student_id", req.studentId));

    const classrooms = await Promise.all(rows.map((r) => buildClassroom(r.classroom, req.studentId)));


    // console.log(classrooms.map(c => ({ curriculum: c.curriculum?.name, schedule: c.schedule })));
    // console.log("getMyClassroom called for studentId:", req.studentId);
    // console.log(classrooms.length, "classrooms found:", classrooms.map(c => c.name));
    res.json({ classrooms }); // empty array = not enrolled
});

module.exports = { requireStudent, getMyClassroom };
