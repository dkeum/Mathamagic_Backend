const supabase = require("../config/leadSupabaseClient"); // service role client
const { sendLeadStepEmail } = require("./1_EmailFunnel_LeadFollowUp"); // adjust path if needed

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_REASON_LENGTH = 500;

const LEAD_COLUMNS = [
    "id", "first_name", "email", "phone", "stage", "source", "created_at",
    "grade_level", "is_qualified", "first_message_at",
    "email_provided_at", "phone_provided_at",
    "calendar_link_clicked_at", "calendar_link_click_count",
    "messages_sent", "last_message_at", "last_response_at",
    "opportunity_active", "lost_reason", "lost_at",
    "enrolled_at", "enrollment_type",
    "is_unqualified", "unqualified_reason", "unqualified_at",
].join(", ");

async function requireOwner(req, res) {
    const token = req.cookies?.access_token;
    if (!token) { res.sendStatus(401); return false; }

    const { data, error } = await supabase.auth.getUser(token);
    if (error || !data?.user) { res.sendStatus(401); return false; }

    if (!process.env.OWNER_USER_ID || data.user.id !== process.env.OWNER_USER_ID) {
        res.sendStatus(403);
        return false;
    }
    return true;
}

async function logEvent(leadId, eventType, detail = {}) {
    const { error } = await supabase.from("lead_events").insert({
        lead_id: leadId,
        event_type: eventType,
        detail,
    });
    if (error) console.error(`lead_events insert failed (${eventType}):`, error.message);
}

async function cancelPendingSteps(leadId, reason) {
    const { data, error } = await supabase
        .from("scheduled_messages")
        .update({ status: "cancelled", error: reason })
        .eq("lead_id", leadId)
        .eq("status", "pending")
        .select("id");
    if (error) throw error;
    return data.length;
}

async function sendScheduledMessageNow(row) {
    const nowIso = new Date().toISOString();
    const nextAttempts = (row.attempts ?? 0) + 1;

    if (row.channel && row.channel !== "email") {
        return { sent: false, skipped: true, reason: `Non-email channel (${row.channel})` };
    }
    if (!row.email) {
        return { sent: false, error: "Lead has no email address" };
    }
    if (!row.template_key) {
        return { sent: false, error: `Step "${row.step_name || row.step_id}" has no template_key` };
    }

    try {
        await sendLeadStepEmail({
            lead_id: row.lead_id,
            first_name: row.first_name,
            email: row.email,
            template_key: row.template_key,
        });

        const { error: updErr } = await supabase
            .from("scheduled_messages")
            .update({
                status: "sent",
                sent_at: nowIso,
                attempts: nextAttempts,
                error: null,
            })
            .eq("id", row.scheduled_message_id);
        if (updErr) throw updErr;

        const { data: leadRow } = await supabase
            .from("leads")
            .select("messages_sent")
            .eq("id", row.lead_id)
            .maybeSingle();

        await supabase
            .from("leads")
            .update({
                messages_sent: (leadRow?.messages_sent || 0) + 1,
                last_message_at: nowIso,
            })
            .eq("id", row.lead_id);

        await logEvent(row.lead_id, "email_sent_immediately", {
            scheduled_message_id: row.scheduled_message_id,
            step_id: row.step_id,
            template_key: row.template_key,
        });

        return { sent: true, scheduledMessageId: row.scheduled_message_id };
    } catch (err) {
        const msg = err?.message || "Send failed";
        await supabase
            .from("scheduled_messages")
            .update({
                status: "failed",
                attempts: nextAttempts,
                error: msg,
            })
            .eq("id", row.scheduled_message_id);

        await logEvent(row.lead_id, "email_send_failed", {
            scheduled_message_id: row.scheduled_message_id,
            step_id: row.step_id,
            template_key: row.template_key,
            error: msg,
        });

        return { sent: false, error: msg };
    }
}

// ---------- GET /leads/dashboard ----------
async function getLeadsDashboard(req, res) {
    try {
        if (!(await requireOwner(req, res))) return;

        const { data: leads, error } = await supabase
            .from("leads")
            .select(LEAD_COLUMNS)
            .order("created_at", { ascending: false })
            .limit(1000);
        if (error) throw error;
        console.log(`leads dashboard: ${leads.length} leads`);

        const { data: activity, error: activityError } = await supabase
            .from("lead_messenger_activity")
            .select("lead_id, last_inbound_at, last_outbound_at");
        if (activityError) throw activityError;

        const { data: progress, error: progressError } = await supabase
            .from("lead_email_progress")
            .select("lead_id, unsubscribed_at, email_steps_total, emails_sent, emails_failed, steps_cancelled, last_sent_at, next_step, next_run_at");
        if (progressError) console.error("lead_email_progress failed:", progressError.message);

        const activityByLead = new Map((activity || []).map((a) => [a.lead_id, a]));
        const progressByLead = new Map((progress || []).map((p) => [p.lead_id, p]));

        return res.json({
            leads: leads.map((l) => {
                const a = activityByLead.get(l.id);
                const p = progressByLead.get(l.id);
                return {
                    ...l,
                    last_inbound_at: a?.last_inbound_at || null,
                    last_outbound_at: a?.last_outbound_at || null,
                    unsubscribed_at: p?.unsubscribed_at || null,
                    email_steps_total: p?.email_steps_total || 0,
                    emails_sent: p?.emails_sent || 0,
                    emails_failed: p?.emails_failed || 0,
                    steps_cancelled: p?.steps_cancelled || 0,
                    last_sent_at: p?.last_sent_at || null,
                    next_step: p?.next_step || null,
                    next_run_at: p?.next_run_at || null,
                };
            }),
        });
    } catch (err) {
        console.error("getLeadsDashboard failed:", err);
        return res.sendStatus(500);
    }
}

// ---------- POST /leads/manual ----------
async function addOneLead(email, firstName) {
    if (!EMAIL_RE.test(email)) return { email, status: "invalid", message: "Not a valid email" };

    const { data: existing, error: findErr } = await supabase
        .from("leads").select("id, unsubscribed_at, is_unqualified").eq("email", email).maybeSingle();
    if (findErr) throw findErr;

    if (existing?.unsubscribed_at) {
        return { email, status: "existing", lead_id: existing.id, message: "This person unsubscribed. Not added." };
    }
    if (existing?.is_unqualified) {
        return { email, status: "existing", lead_id: existing.id, message: "Marked unqualified. Move it back to active first." };
    }

    let leadId = existing?.id;
    let status = "existing";

    if (!leadId) {
        const { data, error } = await supabase
            .from("leads")
            .insert({
                owner_id: process.env.OWNER_USER_ID,
                first_name: firstName || email.split("@")[0],
                email,
                email_provided_at: new Date().toISOString(),
                source: "manual",
            })
            .select("id")
            .single();
        if (error) throw error;
        leadId = data.id;
        status = "created";
    }

    const { data: scheduled, error: rpcErr } = await supabase.rpc("start_lead_sequence", { p_lead_id: leadId });
    let message;
    if (rpcErr) {
        message = `Lead saved, but the sequence did not start: ${rpcErr.message}`;
    } else if (scheduled > 0) {
        message = `Emails started (${scheduled} steps scheduled)`;
        await logEvent(leadId, "emails_started_manually", { action: "started", steps: scheduled, via: "add_lead" });

        const { data: dueRows, error: prepErr } = await supabase.rpc("prepare_immediate_lead_step", { p_lead_id: leadId });
        if (prepErr) {
            message += `, but the first email could not be prepared: ${prepErr.message}`;
        } else if (dueRows?.length) {
            const r = await sendScheduledMessageNow({ ...dueRows[0], attempts: 0 });
            message += r.sent ? " and the first email was sent" : `, but the first send failed: ${r.error}`;
        }
    } else {
        message = status === "created"
            ? "Lead saved, but no steps were scheduled (check sequence_steps)"
            : "Already has a sequence (running, stopped or finished)";
    }

    return { email, status, lead_id: leadId, message };
}

async function addLeads(req, res) {
    try {
        if (!(await requireOwner(req, res))) return;

        const raw = req.body?.emails ?? req.body?.email ?? "";
        const list = Array.isArray(raw) ? raw : String(raw).split(/[\s,;]+/);
        const emails = [...new Set(list.map((e) => String(e).trim().toLowerCase()).filter(Boolean))].slice(0, 25);
        if (!emails.length) return res.status(400).json({ error: "No emails provided" });

        const firstName = emails.length === 1 ? String(req.body?.first_name || "").trim() || null : null;

        const results = [];
        for (const email of emails) {
            try {
                results.push(await addOneLead(email, firstName));
            } catch (err) {
                console.error("addLeads failed for", email, err);
                results.push({ email, status: "error", message: err.message || "Unknown error" });
            }
        }
        return res.json({ results });
    } catch (err) {
        console.error("addLeads failed:", err);
        return res.sendStatus(500);
    }
}

// ---------- POST /leads/:id/start-emails ----------
async function startLeadEmails(req, res) {
    try {
        if (!(await requireOwner(req, res))) return;

        const { id } = req.params;
        if (!UUID_RE.test(id)) return res.status(400).json({ error: "Bad lead id" });

        const { data: lead, error: leadErr } = await supabase
            .from("leads")
            .select("id, email, first_name, unsubscribed_at, is_unqualified")
            .eq("id", id)
            .maybeSingle();
        if (leadErr) throw leadErr;
        if (!lead) return res.status(404).json({ error: "Lead not found" });

        if (!lead.email) return res.status(409).json({ error: "This lead has no email address." });
        if (lead.unsubscribed_at) return res.status(409).json({ error: "This lead unsubscribed. Emails cannot be sent." });
        if (lead.is_unqualified) return res.status(409).json({ error: "This lead is marked unqualified. Move it back to active first." });

        const { data: steps, error: stepsErr } = await supabase
            .from("scheduled_messages")
            .select("status, attempts")
            .eq("lead_id", id);
        if (stepsErr) throw stepsErr;

        const statuses = new Set((steps || []).map((s) => s.status));
        if (statuses.has("pending")) {
            return res.status(409).json({ error: "The email flow is already running for this lead." });
        }

        let action;
        let count;
        if (!steps.length) {
            action = "started";
            const { data, error } = await supabase.rpc("start_lead_sequence", { p_lead_id: id });
            if (error) throw error;
            count = data || 0;
        } else if (statuses.has("cancelled")) {
            action = "resumed";
            const { data, error } = await supabase.rpc("resume_lead_sequence", { p_lead_id: id });
            if (error) throw error;
            count = data || 0;
        } else {
            return res.status(409).json({ error: "The email flow already finished for this lead." });
        }

        if (count === 0) {
            return res.status(409).json({ error: "No email steps were scheduled. Check sequence_steps." });
        }

        await logEvent(id, "emails_started_manually", { action, steps: count });

        const { data: dueRows, error: prepErr } = await supabase.rpc("prepare_immediate_lead_step", { p_lead_id: id });
        if (prepErr) throw prepErr;

        let sendResult = { sent: false };
        if (dueRows && dueRows.length > 0) {
            const existingAttempts = (steps || []).find((s) => s.status === "pending")?.attempts ?? 0;
            sendResult = await sendScheduledMessageNow({ ...dueRows[0], attempts: existingAttempts });
        }

        const message = sendResult.sent
            ? `Emails ${action} (${count} steps scheduled) and first email sent immediately`
            : sendResult.error
                ? `Emails ${action} (${count} steps scheduled), but immediate send failed: ${sendResult.error}`
                : `Emails ${action} (${count} steps scheduled)`;

        return res.json({
            action,
            scheduled: count,
            sentImmediately: !!sendResult.sent,
            sendError: sendResult.error || null,
            message,
        });
    } catch (err) {
        console.error("startLeadEmails failed:", err);
        return res.sendStatus(500);
    }
}

// ---------- POST /leads/:id/stop-emails ----------
async function stopLeadEmails(req, res) {
    try {
        if (!(await requireOwner(req, res))) return;

        const { id } = req.params;
        if (!UUID_RE.test(id)) return res.status(400).json({ error: "Bad lead id" });

        const cancelled = await cancelPendingSteps(id, "stopped manually");
        await logEvent(id, "emails_stopped_manually", { cancelled });

        return res.json({ cancelled });
    } catch (err) {
        console.error("stopLeadEmails failed:", err);
        return res.sendStatus(500);
    }
}

// ---------- POST /leads/:id/unqualify ----------
async function unqualifyLead(req, res) {
    try {
        if (!(await requireOwner(req, res))) return;

        const { id } = req.params;
        if (!UUID_RE.test(id)) return res.status(400).json({ error: "Bad lead id" });

        const reason = String(req.body?.reason ?? "").trim().slice(0, MAX_REASON_LENGTH) || null;

        const { data: updated, error } = await supabase
            .from("leads")
            .update({
                is_unqualified: true,
                unqualified_reason: reason,
                unqualified_at: new Date().toISOString(),
            })
            .eq("id", id)
            .select("id");
        if (error) throw error;
        if (!updated.length) return res.status(404).json({ error: "Lead not found" });

        const cancelled = await cancelPendingSteps(id, "lead marked unqualified");
        await logEvent(id, "marked_unqualified", { reason, cancelled });

        return res.json({ ok: true, cancelled });
    } catch (err) {
        console.error("unqualifyLead failed:", err);
        return res.sendStatus(500);
    }
}

// ---------- POST /leads/:id/requalify ----------
async function requalifyLead(req, res) {
    try {
        if (!(await requireOwner(req, res))) return;

        const { id } = req.params;
        if (!UUID_RE.test(id)) return res.status(400).json({ error: "Bad lead id" });

        const { data: updated, error } = await supabase
            .from("leads")
            .update({ is_unqualified: false, unqualified_reason: null, unqualified_at: null })
            .eq("id", id)
            .select("id");
        if (error) throw error;
        if (!updated.length) return res.status(404).json({ error: "Lead not found" });

        await logEvent(id, "moved_back_to_active", {});
        return res.json({ ok: true });
    } catch (err) {
        console.error("requalifyLead failed:", err);
        return res.sendStatus(500);
    }
}

// ---------- POST /leads/:id/send-next-email ----------
async function sendNextEmail(req, res) {
    try {
        if (!(await requireOwner(req, res))) return;

        const { id } = req.params;
        if (!UUID_RE.test(id)) return res.status(400).json({ error: "Bad lead id" });

        const { data: lead, error: leadErr } = await supabase
            .from("leads")
            .select("id, email, first_name, unsubscribed_at, is_unqualified")
            .eq("id", id)
            .maybeSingle();
        if (leadErr) throw leadErr;
        if (!lead) return res.status(404).json({ error: "Lead not found" });
        if (!lead.email) return res.status(409).json({ error: "This lead has no email address." });
        if (lead.unsubscribed_at) return res.status(409).json({ error: "This lead unsubscribed. Emails cannot be sent." });
        if (lead.is_unqualified) return res.status(409).json({ error: "This lead is marked unqualified." });

        const { data: pending, error: pendErr } = await supabase
            .from("scheduled_messages")
            .select("id, attempts, step:sequence_steps(id, name, template_key)")
            .eq("lead_id", id)
            .eq("status", "pending")
            .order("run_at", { ascending: true })
            .limit(25);
        if (pendErr) throw pendErr;

        // Skip background action steps (mark cold, remove opportunity); we only want emails
        const next = (pending || []).find((m) => m.step?.template_key);
        if (!next) return res.status(409).json({ error: "No emails are waiting for this lead." });

        // Claim it so the cron can't send the same row at the same moment
        const { data: claimed, error: claimErr } = await supabase
            .from("scheduled_messages")
            .update({ status: "processing" })
            .eq("id", next.id)
            .eq("status", "pending")
            .select("id")
            .maybeSingle();
        if (claimErr) throw claimErr;
        if (!claimed) return res.status(409).json({ error: "That email is already being sent." });

        const result = await sendScheduledMessageNow({
            scheduled_message_id: next.id,
            lead_id: id,
            first_name: lead.first_name,
            email: lead.email,
            template_key: next.step.template_key,
            step_id: next.step.id,
            step_name: next.step.name,
            attempts: next.attempts ?? 0,
        });

        if (result.skipped) {
            await supabase.from("scheduled_messages").update({ status: "pending" }).eq("id", next.id);
            return res.status(409).json({ error: result.reason });
        }
        if (!result.sent) {
            return res.status(502).json({ error: `Send failed: ${result.error}` });
        }

        return res.json({ sent: true, message: `Sent "${next.step.name}" to ${lead.email}` });
    } catch (err) {
        console.error("sendNextEmail failed:", err);
        return res.sendStatus(500);
    }
}

module.exports = {
    getLeadsDashboard,
    addLeads,
    startLeadEmails,
    stopLeadEmails,
    sendNextEmail,
    unqualifyLead,
    requalifyLead,
};