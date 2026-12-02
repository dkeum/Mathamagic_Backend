const asyncHandler = require("express-async-handler");
const cron = require("node-cron");
const jwt = require("jsonwebtoken");
const supabase = require("../config/leadSupabaseClient"); // must use the SERVICE ROLE key
const transporter = require("../config/mailer");

// LEAD FOLLOW UP FUNNEL

// I want to enter a first name, email, Lead Stage, # of Email/MSG Sent/ Cold Leads/ in Conversation / Booked Call / No Show /  Cancelled / Deposit / Not Closed (Bad Fit) / Follow up / Closed

// Flow After adding in 5 mins later. 
/**
 
New Lead Notification 

Opt In Consent

1st Direct Direct Application Lead Email 

Wait One Hour 

Direct Applcication EMail  #1 


Wait 1 Day

Direct Applcication EMail  #2
Wait 1 Day
Direct Applcication EMail  #3
Wait 1 Day
Direct Applcication EMail  #4
Wait 1 Day
Direct Applcication EMail  #5
Wait 1 Day
Direct Applcication EMail  #6
Wait 1 Day
Direct Applcication EMail  #7
Wait 1 Day


# after 7 days of no response. 
Add to Cold leads Stage 
Remove Lead Tag
Add Lead Follow up Tag 

wait 10 days

Remove opportunity 







 */
async function loopFinishedLeadsToStart() {
    // Fetch active leads that are eligible for follow-up emails
    const { data: candidateLeads, error: leadErr } = await supabase
        .from("leads")
        .select("id, email, stage, unsubscribed_at, is_unqualified, opportunity_active, enrollment_type")
        .not("email", "is", null)
        .is("unsubscribed_at", null)
        .eq("is_unqualified", false)
        .neq("stage", "booked_call")
        .is("enrollment_type", null);

    if (leadErr) {
        console.error("loopFinishedLeadsToStart lead query failed:", leadErr.message);
        return;
    }
    if (!candidateLeads?.length) return;

    // Fetch active sequence steps ordered by step_order
    const { data: steps, error: stepErr } = await supabase
        .from("sequence_steps")
        .select("id, step_order, name, template_key, delay_after_previous")
        .eq("sequence_key", "direct_application")
        .eq("active", true)
        .order("step_order", { ascending: true });

    if (stepErr || !steps?.length) {
        console.error("loopFinishedLeadsToStart steps query failed:", stepErr?.message || "no active steps");
        return;
    }

    for (const lead of candidateLeads) {
        const { data: msgs, error: msgErr } = await supabase
            .from("scheduled_messages")
            .select("id, status")
            .eq("lead_id", lead.id);

        if (msgErr || !msgs?.length) continue;

        // Only loop once the lead has prior messages and NO pending/processing steps left
        const hasActiveOrPending = msgs.some((m) => m.status === "pending" || m.status === "processing");
        if (hasActiveOrPending) continue;

        // Remove old cycle rows and insert a fresh cycle starting now
        const { error: delErr } = await supabase
            .from("scheduled_messages")
            .delete()
            .eq("lead_id", lead.id);
        if (delErr) {
            console.error(`Failed clearing old messages for lead ${lead.id}:`, delErr.message);
            continue;
        }

        let cursorMs = Date.now();
        const rowsToInsert = steps.map((step) => {
            // Parse interval if needed or start first email immediately; if delay_after_previous is ISO/pg interval,
            // you can schedule sequentially from cursorMs
            return {
                lead_id: lead.id,
                step_id: step.id,
                run_at: new Date(cursorMs).toISOString(),
                status: "pending",
                attempts: 0,
            };
        });

        // Note: if your steps use delays (e.g. 1 hour, 1 day), compute each step's run_at from the previous step's run_at
        // using your interval helper so they don't all fire in the same minute.
        const { error: insErr } = await supabase
            .from("scheduled_messages")
            .insert(rowsToInsert);

        if (insErr) {
            console.error(`Failed inserting looped sequence for lead ${lead.id}:`, insErr.message);
            continue;
        }

        await supabase.from("lead_events").insert({
            lead_id: lead.id,
            event_type: "email_sequence_looped",
            detail: { restarted_steps: steps.length },
        });

        console.log(`[loopFinishedLeadsToStart] Looped lead ${lead.email} back to step 1 (${steps.length} steps)`);
    }
}


const API_URL = process.env.API_BASE_URL; // where /api/leads/unsubscribe lives

// ---- Templates: template_key -> { subject, body(firstName) } -------------
// body returns the inner HTML only; layout() wraps it.
const BOOKING_URL = `${process.env.SITE_URL || "https://mathmagick.com"}/calendar-booking`;
const OFFER_URL = "https://mathmagick.com/program-offer";

const templates = {
    opt_in_consent: {
        subject: "Quick note from Mathmagick, {{first_name}}",
        body: (n) => `
            <p>Hi ${n},</p>
            <p>Thanks for reaching out to Mathmagick. When a child's math grade starts slipping or evenings turn into homework battles, it's frustrating for everyone—especially when your child is putting in effort without seeing it pay off.</p>
            <p>My goal is to give you a clear, steady path forward so your child stops guessing and starts genuinely understanding the math in front of them.</p>
            <p>You can get a fuller picture of how we help students build lasting confidence and stronger grades here: <a href="${OFFER_URL}">Mathmagick Program Overview</a>.</p>
            <p>If you'd like to talk through where your child is getting stuck right now, you can grab a time on my calendar here: <a href="${BOOKING_URL}">Book a Call</a>.</p>
            <p>Best Regards,<br>Daniel</p>
        `,
    },

    da_lead_email: {
        subject: "Helping {{first_name}}'s child build real confidence in math",
        body: (n) => `
            <p>Hi ${n},</p>
            <p>When a student starts falling behind in math, extra worksheets or last-minute homework help rarely fix the root problem. Usually, there are specific gaps from earlier units that make new lessons feel confusing, overwhelming, and exhausting.</p>
            <p>In our <strong>Foundation Building Program</strong>, we start by assessing exactly where your child stands and pinpointing those missing building blocks. Once we rebuild the foundation step by step, we push them with challenging problems and interactive technology so they develop real critical thinking and confidence—not just short-term cramming.</p>
            <p>Before we chat, you can read through how the program works here: <a href="${OFFER_URL}">Read the Program Guide</a>.</p>
            <p>Ready to map out a practical plan for your child? Pick a time that works for you here: <a href="${BOOKING_URL}">Schedule Your Call</a>.</p>
            <p>Best Regards,<br>Daniel</p>
        `,
    },

    da_email_1: {
        subject: "A quick question about math, {{first_name}}",
        body: (n) => `
            <p>Hi ${n},</p>
            <p>Just following up on my last note—what feels like the biggest roadblock in math for your child right now? For many parents I speak with, it's watching their child stare at a page blankly, freeze up on tests, or feel defeated every time a new topic is introduced.</p>
            <p>Often, that frustration comes from trying to learn new material on top of shaky earlier concepts. A short conversation can help us spot what's actually slowing them down and what to tackle first.</p>
            <p>Here is my calendar if you'd like to find a quick slot: <a href="${BOOKING_URL}">Book a Time to Talk</a>.</p>
            <p>Best Regards,<br>Daniel</p>
        `,
    },

    da_email_2: {
        subject: "How Hudson went from 60% to 79% in 12 weeks",
        body: (n) => `
            <p>Hi ${n},</p>
            <p>One of the hardest things as a parent is watching your child work hard and still feel stuck—like they're running uphill just to stay afloat.</p>
            <p>When we began working with <strong>Hudson</strong>, he was struggling at <strong>60%</strong>. Patching up tonight's assignment wasn't enough because earlier gaps kept tripping him up whenever new concepts arrived. Instead, we went back, rebuilt his core foundation, and trained him in stronger problem-solving habits. Within <strong>12 weeks</strong>, he rose to <strong>79%</strong> and began tackling his current math class with far less stress and far more confidence.</p>
            <p>If you'd like to see how this approach could look for your child, you can read more <a href="${OFFER_URL}">here</a> or book a call directly: <a href="${BOOKING_URL}">Book Your Call</a>.</p>
            <p>Best Regards,<br>Daniel</p>
        `,
    },

    da_email_3: {
        subject: "Why 'catching up' is different from building the foundation",
        body: (n) => `
            <p>Hi ${n},</p>
            <p>Many tutoring options focus only on getting through this week's worksheet. The problem is that math is cumulative—when earlier fundamentals are shaky, students end up memorizing steps without understanding why they work, which makes the next unit even harder.</p>
            <p>When a student only "catches up" on the surface, the same struggle comes back as soon as the pace picks up. By contrast, rebuilding the foundation first—and then stretching students with challenging problems and technology—gives them the independence to figure out unfamiliar questions on their own.</p>
            <p>See how the program works: <a href="${OFFER_URL}">Mathmagick Program Offer</a><br>
            Pick a call time that fits your schedule: <a href="${BOOKING_URL}">Schedule a Call</a></p>
            <p>Best Regards,<br>Daniel</p>
        `,
    },

    da_email_4: {
        subject: "From 69% to 92%—what changed for Mohammad",
        body: (n) => `
            <p>Hi ${n},</p>
            <p>I wanted to share another example of what happens when a student stops just trying to survive each assignment and actually strengthens their underlying foundation.</p>
            <p><strong>Mohammad</strong> came in at <strong>69%</strong>, dealing with uneven grasp of key concepts and low confidence when faced with tougher problems. Once we identified his gaps, rebuilt his foundation, and pushed him to think more deeply through problem-solving, he finished with a <strong>92%</strong> final math grade and started handling independent work with real assurance.</p>
            <p>Every student starts from a different place, so our first step is always looking closely at where your child is getting stuck right now and mapping out a clear path forward.</p>
            <p>If you'd like to talk through your child's current situation, grab a spot on my calendar here: <a href="${BOOKING_URL}">Book a Call with Mathmagick</a>.</p>
            <p>Best Regards,<br>Daniel</p>
        `,
    },

    da_email_5: {
        subject: "Two quick links before you decide, {{first_name}}",
        body: (n) => `
            <p>Hi ${n},</p>
            <p>I know evenings and weeks fill up fast—especially when you're already juggling schoolwork, activities, and trying to keep your child from falling further behind.</p>
            <p>To make things easy, I put the two most helpful links in one place in case you haven't had a chance to look yet:</p>
            <ul>
                <li><a href="${OFFER_URL}">Program Details &amp; Approach</a> — how we pinpoint hidden gaps, rebuild foundations, and help students move from frustration to confidence.</li>
                <li><a href="${BOOKING_URL}">Calendar Booking</a> — pick a time for a practical conversation about where your child is struggling and what goals you have.</li>
            </ul>
            <p>Feel free to reply directly to this email if you have any questions on your mind first.</p>
            <p>Best Regards,<br>Daniel</p>
        `,
    },

    da_email_6: {
        subject: "Still planning ahead for {{first_name}}'s child?",
        body: (n) => `
            <p>Hi ${n},</p>
            <p>Small gaps in math tend to get much louder right before major unit tests, finals, and higher-level courses. Even if things feel somewhat manageable today, unspoken confusion has a way of snowballing when the material speeds up.</p>
            <p>Strengthening the foundation early—and building real problem-solving stamina—helps prevent that last-minute panic and gives your child a much steadier footing going forward.</p>
            <p>Whenever you're ready to look at a plan for your child, you can book a call here: <a href="${BOOKING_URL}">Choose a Call Time</a>.</p>
            <p>Best Regards,<br>Daniel</p>
        `,
    },

    da_email_7: {
        subject: "Closing the loop for now, {{first_name}}",
        body: (n) => `
            <p>Hi ${n},</p>
            <p>Since I haven't heard back, I'll pause my follow-up notes after this one so I don't add extra noise to your inbox.</p>
            <p>I know how easy it is for math struggles to sit on the back burner until a tough test or report card brings them back to the front. If the timing wasn't right this week—or if your child's math situation shifts later on—you're always welcome to read through the <a href="${OFFER_URL}">program overview</a> or book a call whenever it makes sense for your family: <a href="${BOOKING_URL}">Book a Call</a>.</p>
            <p>Wishing you and your family all the best,<br>Best Regards,<br>Daniel</p>
        `,
    },
};

function escapeHtml(value = "") {
    return String(value)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}

function layout(inner, unsubscribeUrl, logoUrl = "https://raw.githubusercontent.com/dkeum/Tutor_website/refs/heads/main/public/logo.png") {
    return `<!DOCTYPE html><html><body style="margin:0;padding:24px 0;background:#f7f9fb;font-family:Arial,sans-serif;color:#191c1e;">
  <table role="presentation" width="100%"><tr><td align="center">
    <table role="presentation" width="600" style="max-width:600px;width:100%;background:#fff;border:1px solid #e0e3e5;border-radius:12px;">
      <tr><td style="padding:20px 24px;border-bottom:1px solid #e0e3e5;">
        <a href="https://mathmagick.com" style="text-decoration:none;display:inline-block;">
          <table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
            <td style="vertical-align:middle;padding-right:10px;">
              <img src="${logoUrl}" alt="Mathmagick" width="40" height="40" style="display:block;border:0;outline:none;text-decoration:none;width:40px;height:40px;" />
            </td>
            <td style="vertical-align:middle;font-size:22px;font-weight:700;color:#0035b9;line-height:1;">
              Mathmagick
            </td>
          </tr></table>
        </a>
      </td></tr>
      <tr><td style="padding:32px;font-size:16px;line-height:1.6;color:#444654;">${inner}</td></tr>
      <tr><td style="padding:20px 24px;background:#f2f4f6;text-align:center;font-size:12px;color:#747686;">
        © 2026 Mathmagick &middot; <a href="${unsubscribeUrl}" style="color:#747686;">Unsubscribe</a>
      </td></tr>
    </table>
  </td></tr></table></body></html>`;
}

async function sendLeadStepEmail(msg) {
    const safeName = msg.first_name || (msg.email ? msg.email.split("@")[0] : "there");
    const htmlName = escapeHtml(safeName);

    // Internal notification goes to you, not the lead.
    if (msg.template_key === "new_lead_notification") {
        return transporter.sendMail({
            from: `"Mathmagick" <${process.env.NOREPLY_GMAIL}>`,
            to: process.env.OWNER_EMAIL,
            subject: `New lead: ${safeName} (${msg.email})`,
            text: `${safeName} <${msg.email}> just entered the funnel.`,
        });
    }

    const tpl = templates[msg.template_key];
    if (!tpl) throw new Error(`No template for ${msg.template_key}`);

    const token = jwt.sign({ leadId: msg.lead_id }, process.env.EMAIL_VERIFY_SECRET, {
        expiresIn: "365d",
    });
    const unsubscribeUrl = `${API_URL}/api/leads/unsubscribe?token=${token}`;

    return transporter.sendMail({
        from: `"Mathmagick" <${process.env.NOREPLY_GMAIL}>`,
        replyTo: process.env.REPLY_TO_EMAIL || process.env.OWNER_EMAIL,
        to: msg.email,
        subject: tpl.subject.replace("{{first_name}}", safeName),
        html: layout(tpl.body(htmlName), unsubscribeUrl),
        headers: {
            "List-Unsubscribe": `<${unsubscribeUrl}>`,
        },
    });
}

async function runLeadWorker() {
    // DB-only steps (mark cold, remove opportunity)
    const { error: actErr } = await supabase.rpc("process_due_actions");
    if (actErr) console.error("process_due_actions failed:", actErr.message);

    // Release rows stuck in 'processing' after a crash
    await supabase
        .from("scheduled_messages")
        .update({ status: "pending" })
        .eq("status", "processing")
        .lt("run_at", new Date(Date.now() - 15 * 60 * 1000).toISOString());

    const { data: due, error } = await supabase.rpc("claim_due_messages", { batch_size: 20 });
    if (error) return console.error("claim_due_messages failed:", error.message);

    for (const msg of due || []) {
        try {
            await sendLeadStepEmail(msg);
            await supabase.rpc("complete_scheduled_message", {
                p_message_id: msg.message_id,
                p_success: true,
            });
        } catch (err) {
            console.error("send failed:", msg.template_key, err.message);
            await supabase.rpc("complete_scheduled_message", {
                p_message_id: msg.message_id,
                p_success: false,
                p_error: err.message,
            });
        }
    }

    // Loop finished leads back to step 1 once no pending/processing steps remain
    try {
        await loopFinishedLeadsToStart();
    } catch (err) {
        console.error("loopFinishedLeadsToStart failed:", err.message || err);
    }
}

let running = false;
function startLeadWorker() {
    cron.schedule("0 17 * * *", async () => {
        if (running) return; // don't overlap if a run takes over a minute
        running = true;
        try { await runLeadWorker(); } finally { running = false; }
    });
}

const unsubscribe = asyncHandler(async (req, res) => {
    try {
        const { leadId } = jwt.verify(req.query.token, process.env.EMAIL_VERIFY_SECRET);
        await supabase
            .from("leads")
            .update({ unsubscribed_at: new Date().toISOString() })
            .eq("id", leadId);
        res.send("You've been unsubscribed.");
    } catch {
        res.status(400).send("Invalid or expired link.");
    }
});

module.exports = { startLeadWorker, runLeadWorker, sendLeadStepEmail, unsubscribe };