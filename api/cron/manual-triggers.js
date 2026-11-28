// Put this next to send-booking-reminders.js (api/cron/manual-triggers.js).
// Adjust the require() paths if your folders differ.
const crypto = require("crypto");
const supabase = require("../../config/leadSupabaseClient"); // service role client

const { processDueReminders } = require("./send-booking-reminders");

// The REAL worker (claims rows with claim_due_messages and sends through your Gmail transporter).
// Do not write a second worker in this file: it would need its own mailer and can drift out of sync.
const { runLeadWorker } = require("../../controller/1_EmailFunnel_LeadFollowUp");

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

// ---------- auth: Bearer CRON_SECRET (curl/Postman) OR your owner login cookie ----------
function safeEqual(a, b) {
    const x = Buffer.from(a || "");
    const y = Buffer.from(b || "");
    return x.length === y.length && crypto.timingSafeEqual(x, y);
}

async function authorize(req) {
    const secret = process.env.CRON_SECRET;
    if (secret && safeEqual(req.get("authorization"), `Bearer ${secret}`)) return true;

    const token = req.cookies?.access_token;
    if (!token || !process.env.OWNER_USER_ID) return false;
    const { data, error } = await supabase.auth.getUser(token);
    return !error && data?.user?.id === process.env.OWNER_USER_ID;
}

const guard = (name, handler) => async (req, res) => {
    try {
        if (!(await authorize(req))) return res.sendStatus(401);
        return await handler(req, res);
    } catch (err) {
        console.error(`${name} failed:`, err);
        return res.status(500).json({ error: err.message || String(err) });
    }
};

// ---------- helpers ----------
async function findLeadByEmail(email) {
    const { data, error } = await supabase
        .from("leads").select("id, first_name, email, stage")
        .eq("email", email.trim().toLowerCase()).maybeSingle();
    if (error) throw error;
    return data;
}

// Summary row (from the lead_email_progress view) + every step with its status
async function getLeadProgress(lead) {
    const { data: summary, error: sErr } = await supabase
        .from("lead_email_progress").select("*").eq("lead_id", lead.id).maybeSingle();
    if (sErr) throw sErr;

    const { data: steps, error } = await supabase
        .from("scheduled_messages")
        .select("status, run_at, sent_at, attempts, error, step:sequence_steps(step_order, name, template_key, action_type)")
        .eq("lead_id", lead.id)
        .order("run_at", { ascending: true });
    if (error) throw error;

    return {
        summary,
        steps: (steps || []).map((s) => ({
            order: s.step?.step_order,
            name: s.step?.name,
            template: s.step?.template_key || `(action) ${s.step?.action_type}`,
            status: s.status,
            run_at: s.run_at,
            sent_at: s.sent_at,
            attempts: s.attempts,
            error: s.error,
        })),
    };
}

async function addOneLead({ email, first_name }) {
    const clean = String(email || "").trim().toLowerCase();
    if (!EMAIL_RE.test(clean)) return { email: clean, error: "invalid email" };

    let lead = await findLeadByEmail(clean);
    let created = false;
    if (!lead) {
        const { data, error } = await supabase
            .from("leads")
            .insert({
                owner_id: process.env.OWNER_USER_ID,
                first_name: first_name || clean.split("@")[0],
                email: clean,
                source: "manual",
            })
            .select("id, first_name, email, stage")
            .single();
        if (error) throw error;
        lead = data;
        created = true;
    }

    // Idempotent: does nothing if the lead already has scheduled messages (see the SQL file)
    const { data: scheduled, error: rpcErr } = await supabase.rpc("start_lead_sequence", { p_lead_id: lead.id });
    const sequence = rpcErr
        ? `start_lead_sequence failed: ${rpcErr.message} (run lead_email_progress.sql?)`
        : `${scheduled} step(s) scheduled`;

    return { email: clean, created, lead_id: lead.id, sequence, progress: await getLeadProgress(lead) };
}

// ---------- POST /admin/test/leads   body: { email, first_name? }  or  { emails: ["a@x.com", ...] } ----------
exports.addLeads = guard("addLeads", async (req, res) => {
    const list = Array.isArray(req.body?.emails)
        ? req.body.emails.map((e) => ({ email: e }))
        : [{ email: req.body?.email, first_name: req.body?.first_name }];

    const results = [];
    for (const item of list.slice(0, 25)) results.push(await addOneLead(item));
    return res.json({ results });
});

// ---------- GET /admin/test/leads/progress?email=a@x.com  (omit email for the 50 newest leads) ----------
exports.leadProgress = guard("leadProgress", async (req, res) => {
    if (req.query.email) {
        const lead = await findLeadByEmail(req.query.email);
        if (!lead) return res.status(404).json({ error: "no lead with that email" });
        return res.json(await getLeadProgress(lead));
    }
    const { data, error } = await supabase
        .from("lead_email_progress").select("*").order("next_run_at", { ascending: true, nullsFirst: false }).limit(50);
    if (error) throw error;
    return res.json({ leads: data });
});

// ---------- GET /admin/test/booking-progress?email=a@x.com ----------
exports.bookingProgress = guard("bookingProgress", async (req, res) => {
    if (!req.query.email) return res.status(400).json({ error: "email is required" });
    const { data, error } = await supabase
        .from("bookings")
        .select("id, status, start_time, booker_email, confirmation_email_sent_at, program_docs_sent_at, " +
            "messages:booking_messages(template_key, status, run_at, for_start_time, sent_at, attempts, error)")
        .eq("booker_email", req.query.email.trim().toLowerCase())
        .order("start_time", { ascending: false });
    if (error) throw error;
    return res.json({ bookings: data });
});

// ---------- POST /admin/test/run-lead-worker
//   ?dryRun=true            list what is due right now, send nothing
//   ?fastForward=a@x.com    first make that lead's NEXT pending step due now (one step per call)
// WARNING without dryRun: it sends every due message for every lead, same as the real worker. ----------
exports.runLeadWorkerNow = guard("runLeadWorkerNow", async (req, res) => {
    let lead = null;
    if (req.query.fastForward) {
        lead = await findLeadByEmail(req.query.fastForward);
        if (!lead) return res.status(404).json({ error: "no lead with that email" });

        const { data: next, error } = await supabase
            .from("scheduled_messages").select("id")
            .eq("lead_id", lead.id).eq("status", "pending")
            .order("run_at", { ascending: true }).limit(1).maybeSingle();
        if (error) throw error;
        if (!next) return res.json({ note: "no pending steps left for that lead" });

        const { error: upErr } = await supabase
            .from("scheduled_messages").update({ run_at: new Date().toISOString() }).eq("id", next.id);
        if (upErr) throw upErr;
    }

    if (req.query.dryRun === "true") {
        const { data, error } = await supabase
            .from("scheduled_messages")
            .select("id, run_at, lead:leads(email), step:sequence_steps(name, template_key, action_type)")
            .eq("status", "pending").lte("run_at", new Date().toISOString())
            .order("run_at", { ascending: true }).limit(50);
        if (error) throw error;
        return res.json({ dryRun: true, dueNow: data });
    }

    await runLeadWorker();
    return res.json({ ran: true, ...(lead ? { progress: await getLeadProgress(lead) } : {}) });
});

// ---------- POST /admin/test/send-booking-reminders?dryRun=true ----------
exports.runReminders = guard("runReminders", async (req, res) => {
    const result = await processDueReminders({ dryRun: req.query.dryRun === "true" });
    return res.json(result);
});

// ---------- GET /cron/run-lead-worker  (what Vercel Cron / an external scheduler should call) ----------
exports.cronRunLeadWorker = async (req, res) => {
    if (!process.env.CRON_SECRET) return res.sendStatus(500);
    if (!safeEqual(req.get("authorization"), `Bearer ${process.env.CRON_SECRET}`)) return res.sendStatus(401);
    try {
        console.log("[cron] run-lead-worker", new Date().toISOString());
        await runLeadWorker();
        return res.sendStatus(200);
    } catch (err) {
        console.error("run-lead-worker failed:", err);
        return res.sendStatus(500);
    }
};