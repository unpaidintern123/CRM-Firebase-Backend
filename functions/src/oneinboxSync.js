/**
 * Best-effort push of lead stage/details to oneinbox.
 * Does not throw. No-op when ONEINBOX_WEBHOOK_URL is unset.
 * Fire-and-forget from updateLead — never blocks CRM response.
 * Does not touch Sheets, assignment, or other CRM logic.
 */

import { firestoreDateToDisplayString } from "./sheetDateUtils.js";

function crmDate(value) {
  const s = firestoreDateToDisplayString(value);
  return s || "";
}

export function isFlexiFunnelPlatform(platform) {
  const p = String(platform || "").trim().toLowerCase();
  return p.includes("flexi funnel") || p.includes("flexifunnel");
}

function digitsPhone(mobileNo) {
  const d = String(mobileNo || "").replace(/\D/g, "");
  if (!d) return "";
  if (d.length === 10) return `91${d}`;
  return d;
}

export async function pushLeadToOneinbox(lead) {
  const url = String(process.env.ONEINBOX_WEBHOOK_URL || "").trim();
  if (!url || !lead) return;

  const phone = digitsPhone(lead.mobileNo);
  // oneinbox LSQ webhook prefers mobileNo; keep Phone for compatibility.
  const body = {
    ProspectID: lead.leadUniqueId || "",
    ProspectAutoId: lead.leadUniqueId || "",
    mobileNo: phone,
    Phone: phone,
    leadStatus: lead.leadStatus || "",
    ProspectStage: lead.leadStatus || "",
    FirstName: lead.clientName || "",
    OwnerIdName: lead.assignedTo || "",
    assignedTo: lead.assignedTo || "",
    Source: lead.campaignsource || lead.platform || "CRM",
    platform: lead.platform || "",
    // Task 2 drips read these off the lead. Stage alone is not enough:
    // a booked online consult must not get the "missed appointment" message.
    consutlationBookedDate: crmDate(lead.consutlationBookedDate),
    consutlationVisitedDate: crmDate(lead.consutlationVisitedDate),
    consultationType: lead.consultationType || "",
    orderStatus: lead.orderStatus || "",
    // Drip safeguards: follow-up calls count toward the 10-attempt cap and
    // pause automated messages for 48h.
    noOfFollowups: Number(lead.noOfFollowups) || 0,
    updatedAt: crmDate(lead.updatedAt) || crmDate(lead.crmUpdatedAt),
  };

  // 5s was aborting on cold oneinbox ("operation was aborted due to timeout").
  const timeoutMs = Number(process.env.ONEINBOX_WEBHOOK_TIMEOUT_MS || 20000);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      console.warn("[oneinboxSync] HTTP", res.status, await res.text().catch(() => ""));
    }
  } catch (e) {
    console.warn(
      "[oneinboxSync] push failed:",
      e?.message || e,
      `timeoutMs=${timeoutMs}`,
    );
  }
}
