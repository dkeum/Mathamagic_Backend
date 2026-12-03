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
// const BOOKING_URL = `${process.env.SITE_URL || "https://mathmagick.com"}/calendar-booking`;
// const OFFER_URL = "https://mathmagick.com/program-offer";

// ---- Offer details (edit these in one place) ------------------------------
const PROGRAM_NAME = "Foundation Building Program";
const SIGNATURE = "assessing math foundation skills, rebuilding the foundation, and stretching students to think for themselves";
const RESULT = "raise their math grade"; // short result phrase
const BENEFIT = "feel confident in math"; // what the result leads to
const PROGRAM_LENGTH = "12 weeks"; // CONFIRM
const SPOTS_LINE = "I only have a few spots open for new students right now."; // CONFIRM
const IDEAL_STUDENT = "grade 9 and 10 students"; // CONFIRM

// Your 3 steps. Edit the wording to match how you actually teach.
const STEP_1 = "Find the exact gaps from earlier grades that are holding your child back";
const STEP_2 = "Rebuild the foundation one step at a time, so new lessons finally make sense";
const STEP_3 = "Stretch them with challenging problems and technology so they think for themselves";

const FRUSTRATION_1 = "endless homework battles";
const FRUSTRATION_2 = "last-minute cramming before tests";

const BOOKING_URL = `${process.env.SITE_URL || "https://mathmagick.com"}/calendar-booking`;
const OFFER_URL = "https://mathmagick.com/program-offer";

const bookCta = (label = "Click Here to Book Your Call") =>
    `<p><a href="${BOOKING_URL}"><strong>${label}</strong></a></p>`;

const templates = {
    // Template: SMS 1 / Email 1 style welcome
    opt_in_consent: {
        subject: "Quick note from Mathmagick, {{first_name}}",
        body: (n) => `
            <p>Hey ${n}, it's Daniel from Mathmagick.</p>
            <p>Thanks for reaching out about the ${PROGRAM_NAME}.</p>
            <p>${SPOTS_LINE}</p>
            <p>I help students ${RESULT}. We do it with ${SIGNATURE}. No guessing. No cramming.</p>
            <p>Want the details first? <a href="${OFFER_URL}">Read the Program Overview</a>.</p>
            <p>Ready to talk? Grab a time here:</p>
            ${bookCta()}
            <p>Talk soon,<br>Daniel</p>
        `,
    },

    // Template: Email 1
    da_lead_email: {
        subject: "[Invite] How your child can " + RESULT,
        body: (n) => `
            <p>Hey hey ${n}! It's Daniel.</p>
            <p>Thanks for starting your application to help your child ${RESULT}.</p>
            <p>In my <strong>${PROGRAM_NAME}</strong>, we use ${SIGNATURE} to find the gaps, fix them, and help your child ${BENEFIT}.</p>
            <p>${SPOTS_LINE} To get started, click the link below and book a call:</p>
            ${bookCta()}
            <p>Once you book, I'll send you an info sheet. It shows exactly how I help my students get results.</p>
            <p>You'll see how your child can ${RESULT} before we even talk.</p>
            ${bookCta()}
            <p>I look forward to speaking with you,<br>Daniel</p>
        `,
    },

    // Template: Email 2
    da_email_1: {
        subject: "Imagine your child finally getting math",
        body: (n) => `
            <p>Hi ${n}, it's Daniel again.</p>
            <p>Wouldn't it be great if your child could ${RESULT} and ${BENEFIT}?</p>
            <p>That's what the ${PROGRAM_NAME} is built to do.</p>
            <p>If you missed my last email, you can book your call here:</p>
            ${bookCta()}
            <p>On our call, we'll build a plan to help your child:</p>
            <ul>
                <li>${STEP_1}</li>
                <li>${STEP_2}</li>
                <li>${STEP_3}</li>
            </ul>
            <p>We'll make sure your child knows exactly how to start working toward a higher grade.</p>
            <p>I'll also send you everything you need to see how the ${PROGRAM_NAME} works.</p>
            <p>If the link doesn't work, just reply and I'll sort it out.</p>
            <p>I look forward to speaking with you,<br>Daniel</p>
        `,
    },

    // Template: Email 3
    da_email_2: {
        subject: "Attn: Parents whose child wants a higher math grade",
        body: (n) => `
            <p>Parents who want their child to ${RESULT}...</p>
            <p>Ready to see your child ${BENEFIT}?</p>
            <p>Let me show you the ${PROGRAM_NAME} I use. It helps students build the knowledge to ${RESULT} in just ${PROGRAM_LENGTH}.</p>
            <p>✔️ WITHOUT ${FRUSTRATION_1}<br>
            ✔️ WITHOUT ${FRUSTRATION_2}<br>
            ✔️ All in a matter of weeks...</p>
            <p>Click the link below to book a call. We'll build a personal plan to help your child ${RESULT}.</p>
            ${bookCta()}
            <p>Daniel<br>Mathmagick</p>
        `,
    },

    // Template: Email 4 (testimonial 1)
    da_email_3: {
        subject: "Will the " + PROGRAM_NAME + " help my child?",
        body: (n) => `
            <p>Hey ${n},</p>
            <p>A lot of parents have been asking about the ${PROGRAM_NAME}.</p>
            <p>Many wonder if it will really work, because their child has never had a tutor before.</p>
            <p>Or they worry their child won't be motivated to study harder outside of school.</p>
            <p>Here's what happened with <strong>Hudson</strong>:</p>
            <p>He started at <strong>60%</strong>. Fixing tonight's homework wasn't enough, because gaps from earlier grades kept tripping him up. We rebuilt his foundation. In <strong>12 weeks</strong>, he hit <strong>79%</strong>, with far less stress.</p>
            <p>Here's what I recommend, just like I tell my other parents.</p>
            <p>Don't try to decide if this is right for your child. If you've stuck with me this long, it already is.</p>
            <p>Just book a call and let's build your child a success roadmap. Then you decide.</p>
            ${bookCta("Click here to book, and I'll be in touch with next steps")}
            <p>Daniel</p>
        `,
    },

    // Template: Email 5
    da_email_4: {
        subject: "Join our math foundation building for " + IDEAL_STUDENT,
        body: (n) => `
            <p>Want us to help your child ${RESULT}?</p>
            <p>Our ${PROGRAM_NAME} is for ${IDEAL_STUDENT}:</p>
            ${bookCta("Click Here To Book Your Enrollment Call")}
            <p>Here's what we'll help your child with:</p>
            <ul>
                <li>${STEP_1}</li>
                <li>${STEP_2}</li>
                <li>${STEP_3}</li>
            </ul>
            <p>AND MUCH MORE...</p>
            <p>Tap below to book a free call and learn how to get started:</p>
            ${bookCta("Book a Free Call")}
            <p>Once you're booked, I'll send the details on how it all works. You'll see how it helps your child ${RESULT} and quickly ${BENEFIT}.</p>
            <p>Daniel<br>Mathmagick</p>
        `,
    },

    // Template: Email 6 (testimonials)
    da_email_5: {
        subject: "Book a success call for your child (details inside)",
        body: (n) => `
            <p>${n}, I'm going to be honest.</p>
            <p>If your child isn't ${BENEFIT} yet, they're likely missing a strong math foundation.</p>
            <p>That's all they need! I want to help you fix that.</p>
            <p>Here's how:</p>
            <ul>
                <li>${STEP_1}</li>
                <li>${STEP_2}</li>
                <li>${STEP_3}</li>
            </ul>
            <p>I've been doing this for years. Here are a couple of examples:</p>
            <p><strong>Hudson:</strong> 60% to 79% in 12 weeks.<br>
            <strong>Mohammad:</strong> 69% to a 92% final math grade.</p>
            <p>Both started by booking a call and getting a full learning roadmap.</p>
            <p>If your child really wants to ${RESULT}...</p>
            ${bookCta("Tap here to book your call now")}
            <p>On the call, you'll get a full breakdown of how we help students ${RESULT}, and how we can help your child do the same.</p>
            <p>Speak to you soon,<br>Daniel</p>
        `,
    },

    // Template: Email 7 (the two pillars)
    da_email_6: {
        subject: "2 ways your child can " + RESULT,
        body: (n) => `
            <p>Hey ${n},</p>
            <p>You started your application for the ${PROGRAM_NAME} last week.</p>
            <p>By now you've seen the steps that help your child ${RESULT}.</p>
            <p>You might be thinking, "Why is this different?" Let me explain.</p>
            <p>It's not that students lack a good strategy. Most are missing two key pillars you won't find in school.</p>
            <p><strong>1 - The Right Foundation</strong></p>
            <p>Math is built in layers. If an early layer is shaky, every new lesson gets harder. We find the missing pieces and rebuild them first. Then new topics finally click.</p>
            <p><strong>2 - The Right Learning Mindset</strong></p>
            <p>Many students think they're "just bad at math." That belief makes everything feel too hard.</p>
            <p>Can I ask you something? Why do you brush your teeth every day? Because it's a habit, not because you love it.</p>
            <p>We help students build good study habits the same way. When it gets easier, they focus more. When they focus more, they get good. Then they start to enjoy it.</p>
            <p>So what happens to your child's grades without these two pillars?</p>
            <p>If you're serious about helping your child ${RESULT} and ${BENEFIT}, let's get a plan in place.</p>
            ${bookCta("Click here to get booked in")}
            <p>Daniel<br>Mathmagick</p>
        `,
    },

    // Close-out (not in the template, short and in the same voice)
    da_email_7: {
        subject: "Closing the loop for now, {{first_name}}",
        body: (n) => `
            <p>Hi ${n},</p>
            <p>I haven't heard back, so this is my last note for now.</p>
            <p>I know math can sit on the back burner until a tough test or report card pops up.</p>
            <p>If the timing wasn't right, that's okay. When you're ready, you can read the <a href="${OFFER_URL}">program overview</a> or book a call:</p>
            ${bookCta("Book a Call")}
            <p>Wishing you and your family all the best,<br>Daniel</p>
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