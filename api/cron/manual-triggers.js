// Put this next to send-booking-reminders.js (api/cron/manual-triggers.js).
// Adjust the require() paths if your folders differ.
const crypto = require("crypto");
const supabase = require("../../config/leadSupabaseClient"); // service role client



const { processDueReminders } = require("./send-booking-reminders");

// The REAL worker (claims rows with claim_due_messages and sends through your Gmail transporter).
// Do not write a second worker in this file: it would need its own mailer and can drift out of sync.
const { runLeadWorker, sendLeadStepEmail } = require("../../controller/1_EmailFunnel_LeadFollowUp");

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
        if (!(await authorize(req))) {
            console.warn(`[manual-trigger:${name}] Unauthorized request`);
            return res.sendStatus(401);
        }
        return await handler(req, res);
    } catch (err) {
        console.error(`[manual-trigger:${name}] failed:`, err);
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

    console.log("[addOneLead]", { email: clean, created, leadId: lead.id, sequence });
    return { email: clean, created, lead_id: lead.id, sequence, progress: await getLeadProgress(lead) };
}

// ---------- POST /admin/test/leads   body: { email, first_name? }  or  { emails: ["a@x.com", ...] } ----------
exports.addLeads = guard("addLeads", async (req, res) => {
    const list = Array.isArray(req.body?.emails)
        ? req.body.emails.map((e) => ({ email: e }))
        : [{ email: req.body?.email, first_name: req.body?.first_name }];

    console.log("[addLeads] Processing count:", Math.min(list.length, 25));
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
    const nowIso = new Date().toISOString();
    const isDryRun = req.query.dryRun === "true";
    console.log("[runLeadWorkerNow] Triggered", { at: nowIso, dryRun: isDryRun, fastForward: req.query.fastForward || null });

    let lead = null;
    if (req.query.fastForward) {
        lead = await findLeadByEmail(req.query.fastForward);
        if (!lead) {
            console.warn("[runLeadWorkerNow] fastForward lead not found:", req.query.fastForward);
            return res.status(404).json({ error: "no lead with that email" });
        }

        const { data: next, error } = await supabase
            .from("scheduled_messages")
            .select("id, run_at, step:sequence_steps(step_order, name, template_key, action_type)")
            .eq("lead_id", lead.id)
            .eq("status", "pending")
            .order("run_at", { ascending: true })
            .limit(1)
            .maybeSingle();
        if (error) throw error;
        if (!next) {
            console.log("[runLeadWorkerNow] No pending steps left for lead:", lead.email);
            return res.json({ note: "no pending steps left for that lead" });
        }

        const { error: upErr } = await supabase
            .from("scheduled_messages").update({ run_at: nowIso }).eq("id", next.id);
        if (upErr) throw upErr;

        console.log("[runLeadWorkerNow] Fast-forwarded next pending step to now:", {
            to: lead.email,
            messageId: next.id,
            step: next.step?.name || next.step?.template_key || next.step?.action_type,
            previousRunAt: next.run_at,
        });
    }

    const { data: dueRows, error: dueErr } = await supabase
        .from("scheduled_messages")
        .select("id, run_at, lead:leads(email, first_name), step:sequence_steps(name, template_key, action_type)")
        .eq("status", "pending")
        .lte("run_at", new Date().toISOString())
        .order("run_at", { ascending: true })
        .limit(50);
    if (dueErr) throw dueErr;

    console.log(
        `[runLeadWorkerNow] Found ${dueRows?.length || 0} pending message(s) due right now:`,
        (dueRows || []).map((r) => ({
            id: r.id,
            to: r.lead?.email || "(unknown)",
            template: r.step?.template_key || `(action) ${r.step?.action_type}`,
            run_at: r.run_at,
        }))
    );

    if (isDryRun) {
        return res.json({ dryRun: true, dueNow: dueRows });
    }

    await runLeadWorker();
    console.log("[runLeadWorkerNow] runLeadWorker() completed");

    return res.json({ ran: true, ...(lead ? { progress: await getLeadProgress(lead) } : {}) });
});

// ---------- POST /admin/test/send-booking-reminders?dryRun=true ----------
exports.runReminders = guard("runReminders", async (req, res) => {
    const isDryRun = req.query.dryRun === "true";
    console.log("[runReminders] Triggered", { at: new Date().toISOString(), dryRun: isDryRun });

    const result = await processDueReminders({ dryRun: isDryRun });
    console.log("[runReminders] Result:", {
        window: result.window,
        due: result.due,
        sent: result.sent,
        skipped: result.skipped,
        failed: result.failed,
        recipients: (result.preview || []).map((p) => ({ to: p.to, action: p.action, callStart: p.callStart })),
    });
    return res.json(result);
});

// ---------- GET /cron/run-lead-worker  (what Vercel Cron / an external scheduler should call) ----------
// ---------- GET /cron/run-lead-worker ----------
exports.cronRunLeadWorker = async (req, res) => {
    if (!process.env.CRON_SECRET) {
        console.error("[cron:run-lead-worker] CRON_SECRET is not set");
        return res.sendStatus(500);
    }
    if (!safeEqual(req.get("authorization"), `Bearer ${process.env.CRON_SECRET}`)) {
        console.warn("[cron:run-lead-worker] Invalid or missing Bearer token");
        return res.sendStatus(401);
    }

    try {
        const nowIso = new Date().toISOString();

        // 1. Fetch active leads the same way TrackLeads / getLeadsDashboard does
        const { data: leads, error: leadsErr } = await supabase
            .from("leads")
            .select("id, first_name, email, stage, unsubscribed_at, is_unqualified, opportunity_active, enrollment_type, messages_sent")
            .eq("is_unqualified", false)
            .is("unsubscribed_at", null)
            .not("email", "is", null)
            .order("created_at", { ascending: false })
            .limit(1000);

        if (leadsErr) throw leadsErr;

        // Filter out enrolled, lost, or booked leads if you only want active sequence leads
        const eligibleLeads = (leads || []).filter(
            (l) => !l.enrollment_type && l.opportunity_active !== false && l.stage !== "booked_call"
        );

        console.log("[cron:run-lead-worker] Starting", {
            at: nowIso,
            totalActiveLeads: eligibleLeads.length,
        });

        const results = [];

        for (const lead of eligibleLeads) {
            // 2. Find this lead's next pending email step (ignoring future run_at, just like "Send next email")
            const { data: pending, error: pendErr } = await supabase
                .from("scheduled_messages")
                .select("id, attempts, step:sequence_steps(id, step_order, name, template_key)")
                .eq("lead_id", lead.id)
                .eq("status", "pending")
                .order("run_at", { ascending: true })
                .limit(25);

            if (pendErr) {
                console.error(`[cron:run-lead-worker] Failed querying steps for ${lead.email}:`, pendErr.message);
                continue;
            }

            // Skip DB-only action steps (like mark_cold) and grab the next email template
            const nextEmail = (pending || []).find((m) => m.step?.template_key);
            if (!nextEmail) {
                console.log(`[cron:run-lead-worker] Skipping ${lead.email}: no pending email steps`);
                continue;
            }

            // Claim the row so overlapping runs cannot double-send
            const { data: claimed, error: claimErr } = await supabase
                .from("scheduled_messages")
                .update({ status: "processing" })
                .eq("id", nextEmail.id)
                .eq("status", "pending")
                .select("id")
                .maybeSingle();

            if (claimErr || !claimed) continue;

            const nextAttempts = (nextEmail.attempts ?? 0) + 1;

            try {
                console.log("[cron:run-lead-worker] Sending next email:", {
                    to: lead.email,
                    firstName: lead.first_name,
                    step: nextEmail.step.name,
                    template: nextEmail.step.template_key,
                });

                await sendLeadStepEmail({
                    lead_id: lead.id,
                    first_name: lead.first_name,
                    email: lead.email,
                    template_key: nextEmail.step.template_key,
                });

                const sentAt = new Date().toISOString();

                await supabase
                    .from("scheduled_messages")
                    .update({
                        status: "sent",
                        sent_at: sentAt,
                        attempts: nextAttempts,
                        error: null,
                    })
                    .eq("id", nextEmail.id);

                await supabase
                    .from("leads")
                    .update({
                        messages_sent: (lead.messages_sent || 0) + 1,
                        last_message_at: sentAt,
                    })
                    .eq("id", lead.id);

                await supabase.from("lead_events").insert({
                    lead_id: lead.id,
                    event_type: "cron_email_sent",
                    detail: {
                        scheduled_message_id: nextEmail.id,
                        step_id: nextEmail.step.id,
                        template_key: nextEmail.step.template_key,
                    },
                });

                results.push({ to: lead.email, template: nextEmail.step.template_key, status: "sent" });
            } catch (sendErr) {
                console.error(`[cron:run-lead-worker] Send failed for ${lead.email}:`, sendErr.message);

                await supabase
                    .from("scheduled_messages")
                    .update({
                        status: "failed",
                        attempts: nextAttempts,
                        error: sendErr.message,
                    })
                    .eq("id", nextEmail.id);

                results.push({ to: lead.email, template: nextEmail.step.template_key, status: "failed", error: sendErr.message });
            }
        }

        // If you also want finished leads to loop back to step 1 after sending, run your loop helper here:
        // await runLeadWorker(); // or call loopFinishedLeadsToStart() if exported

        console.log("[cron:run-lead-worker] Finished", { sentCount: results.filter((r) => r.status === "sent").length, results });
        return res.status(200).json({ ok: true, results });
    } catch (err) {
        console.error("[cron:run-lead-worker] failed:", err);
        return res.sendStatus(500);
    }
};