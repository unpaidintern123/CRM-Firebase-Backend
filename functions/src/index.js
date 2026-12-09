import { onRequest } from "firebase-functions/v2/https";
import cors from "cors";
import { config as dotenvConfig } from "dotenv";
import { ApiError, errorResponse } from "./errors.js";
// ONEINBOX_WEBHOOK_URL comes from functions/.env (loaded by Firebase + dotenv below).
import {
  adminSyncAssigneesSchema,
  consultationVisitedSyncSchema,
  deleteLeadsSchema,
  inboundSyncSchema,
  leadUpdateSchema,
  leadsQuerySchema,
  logsExportSyncSchema,
  syncSchema,
} from "./schema.js";
import {
  createLead,
  deleteLeads,
  getCampaignNameOptions,
  getDashboardMetrics,
  getLegacyConsultationPayload,
  getLegacyLeadsPayload,
  getLeadUpdatesSince,
  getLeads,
  updateLead,
  updateLeadPriority,
  invalidateLeadsCache,
} from "./leadService.js";
import { runEndOfDaySync, runLogsExportSync } from "./sheetsExport.js";
import { syncLeadsSheetToFirestore } from "./sheetInboundSync.js";
import { syncConsultationVisitedLeads } from "./consultationVisitedSync.js";
import { getLatestWeekEndData } from "./misDataService.js";
import {
  formatOrderMatchSuccessMessage,
  matchOrdersToVisitedLeads,
} from "./orderMatchSync.js";
import { checkLogin } from "./authService.js";
import { toLegacyLead } from "./mapper.js";
import { getFirestore } from "./firebase.js";
import bcrypt from "bcryptjs";

import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenvConfig({ path: path.resolve(__dirname, "../../.env") });
dotenvConfig({ path: path.resolve(__dirname, "../.env") });
dotenvConfig();

const corsHandler = cors({ origin: true });

function assertToken(req) {
  const configured = process.env.API_SHARED_TOKEN;
  if (!configured) {
    throw new ApiError(401, "UNAUTHORIZED", "API authentication is not configured");
  }
  const provided = req.get("x-api-token") || "";
  if (provided !== configured) {
    throw new ApiError(401, "UNAUTHORIZED", "Invalid API token");
  }
}

function sendJson(res, status, body) {
  res.status(status).json(body);
}

function wrap(handler) {
  return async (req, res) => {
    corsHandler(req, res, async () => {
      try {
        assertToken(req);
        await handler(req, res);
      } catch (err) {
        const formatted = errorResponse(err);
        sendJson(res, formatted.statusCode, formatted.body);
      }
    });
  };
}

export const api = onRequest(
  { timeoutSeconds: 120, memory: "512MiB", region: "asia-south1" },
  wrap(async (req, res) => {
    const method = req.method;
    const path = (req.path || "/").replace(/^\/api/, "") || "/";

    if (method === "GET" && path === "/health") {
      return sendJson(res, 200, { success: true, message: "ok" });
    }

    if (method === "GET" && path === "/gas/retriveLeadData") {
      const query = leadsQuerySchema.parse(req.query || {});
      const data = await getLegacyLeadsPayload(query);
      return sendJson(res, 200, { success: true, data });
    }

    if (method === "GET" && path === "/gas/retriveLeadData2") {
      const query = leadsQuerySchema.parse(req.query || {});
      const data = await getLegacyLeadsPayload(query);
      return sendJson(res, 200, { success: true, data });
    }

    if (method === "GET" && path === "/gas/leadUpdates") {
      const query = leadsQuerySchema.parse(req.query || {});
      const data = await getLeadUpdatesSince(query);
      return sendJson(res, 200, { success: true, data });
    }

    if (method === "GET" && path === "/gas/retriveConsData") {
      const query = leadsQuerySchema.parse(req.query || {});
      const data = await getLegacyConsultationPayload(query);
      return sendJson(res, 200, { success: true, data });
    }

    if (method === "GET" && path === "/gas/getCampaignName") {
      const data = await getCampaignNameOptions();
      return sendJson(res, 200, { success: true, data });
    }

    if (method === "POST" && path === "/gas/checkLogin") {
      const data = await checkLogin(req.body || {});
      return sendJson(res, 200, { success: true, data: JSON.stringify(data) });
    }

    if (method === "POST" && path === "/gas/newLeadUpload") {
      const data = await createLead(req.body || {});
      return sendJson(res, 200, { success: true, data: JSON.stringify(data) });
    }

    if (method === "GET" && path === "/gas/getLatestWeekEndData") {
      const data = await getLatestWeekEndData();
      return sendJson(res, 200, { success: true, data });
    }

    if (method === "POST" && path === "/gas/checkAndMatchOrder") {
      const dryRun = Boolean(req.body?.dryRun);
      const summary = await matchOrdersToVisitedLeads({
        dryRun,
        triggeredBy: "gas_checkAndMatchOrder",
      });
      if (!dryRun && summary.matchesApplied > 0) invalidateLeadsCache();
      return sendJson(res, 200, {
        success: true,
        data: formatOrderMatchSuccessMessage(summary),
      });
    }

    if (method === "PATCH" && path.startsWith("/leads/")) {
      const leadUniqueId = decodeURIComponent(path.split("/")[2] || "");
      if (!leadUniqueId) throw new ApiError(400, "MISSING_LEAD_ID", "Missing lead id");
      const rawBody = req.body || {};
      const payload = leadUpdateSchema.parse({ ...rawBody, leadUniqueId });
      const data = await updateLead(payload, {
        changedKeys: [...Object.keys(rawBody), "leadUniqueId"],
      });
      return sendJson(res, 200, data);
    }

    if (method === "POST" && path === "/gas/updateLeadDetails") {
      const rawBody = req.body || {};
      const payload = leadUpdateSchema.parse(rawBody);
      const data = await updateLead(payload, {
        changedKeys: Object.keys(rawBody),
      });
      return sendJson(res, 200, {
        success: true,
        data,
      });
    }

    if (method === "POST" && (path === "/gas/updateConsultationVisitedDate" || path === "/gas/updateLeadDate")) {
      const rawBody = req.body || {};
      const { leadUniqueId, consutlationVisitedDate, dateField, newDateValue, dateValue, actor } = rawBody;
      if (!leadUniqueId) throw new ApiError(400, "MISSING_LEAD_ID", "Missing lead unique ID");

      const targetField = dateField || "consutlationVisitedDate";
      const targetVal =
        newDateValue !== undefined
          ? newDateValue
          : consutlationVisitedDate !== undefined
          ? consutlationVisitedDate
          : dateValue;

      const updatePayload = {
        ...rawBody,
        leadUniqueId,
        [targetField]: targetVal || "",
        actor: actor || "sheet_admin_menu",
      };

      const payload = leadUpdateSchema.parse(updatePayload);
      const data = await updateLead(payload, {
        changedKeys: [targetField, "leadUniqueId", "actor"],
      });

      return sendJson(res, 200, {
        success: true,
        data,
      });
    }

    if (method === "POST" && path === "/gas/updateLeadPriority") {
      const { leadUniqueId, selectedPriority, leadPriority, leadLabel } = req.body || {};
      const priority = selectedPriority || leadPriority || leadLabel;
      if (!leadUniqueId) throw new ApiError(400, "MISSING_LEAD_ID", "Missing lead unique ID");

      const data = await updateLeadPriority({ leadUniqueId, leadLabel: priority });
      return sendJson(res, 200, {
        success: true,
        data,
      });
    }

    if (method === "GET" && (path === "/dashboard/metrics" || path === "/gas/getStageCounts" || path === "/gas/getMetrics")) {
      const metrics = await getDashboardMetrics(req.query || {});
      return sendJson(res, 200, { success: true, data: metrics });
    }

    if (method === "POST" && path === "/sync/eod-to-sheets") {
      const body = syncSchema.parse(req.body || {});
      const result = await runEndOfDaySync(body);
      return sendJson(res, 200, { success: true, data: result });
    }

    if (method === "POST" && path === "/sync/logs-to-sheets") {
      const body = logsExportSyncSchema.parse(req.body || {});
      const result = await runLogsExportSync(body);
      return sendJson(res, 200, { success: true, data: result });
    }

    if (method === "POST" && path === "/sync/sheet-to-firestore") {
      const body = inboundSyncSchema.parse(req.body || {});
      const result = await syncLeadsSheetToFirestore({
        ...body,
        triggeredBy: body.triggeredBy || "http",
      });
      if (!body.dryRun && (result.created > 0 || result.updated > 0)) {
        invalidateLeadsCache();
      }
      return sendJson(res, 200, { success: true, data: result });
    }

    if (method === "POST" && path === "/sync/consultation-visited") {
      const body = consultationVisitedSyncSchema.parse(req.body || {});
      const result = await syncConsultationVisitedLeads({
        ...body,
        triggeredBy: body.triggeredBy || "http",
      });
      if (!body.dryRun && (result.updatesApplied > 0 || result.updatedCount > 0)) {
        invalidateLeadsCache();
      }
      return sendJson(res, 200, { success: true, data: result });
    }

    if (method === "POST" && (path === "/admin/delete-leads" || path === "/gas/deleteLeads")) {
      const body = deleteLeadsSchema.parse(req.body || {});
      const data = await deleteLeads(body.leadUniqueIds, body.actor);
      return sendJson(res, 200, { success: true, data });
    }

    if (method === "POST" && (path === "/admin/sync-assignees" || path === "/admin/sync-users")) {
      const body = adminSyncAssigneesSchema.parse(req.body || {});
      const db = getFirestore();
      const configRef = db.collection("config").doc("leadAssignment");
      const now = new Date().toISOString();
      const incoming = [...new Set((body.activeAssignees || []).map((a) => String(a || "").trim()).filter(Boolean))];
      const incomingMonday = [...new Set((body.mondayEligibleAssignees || []).map((a) => String(a || "").trim()).filter(Boolean))];

      const rawUsers = Array.isArray(body.users) && body.users.length ? body.users : (Array.isArray(body.usersSnapshot) ? body.usersSnapshot : []);
      let createdCount = 0;
      let updatedCount = 0;

      // 1. Sync full user records in Firestore users collection
      for (const u of rawUsers) {
        const username = String(u.username || "").trim();
        if (!username) continue;

        const uRef = db.collection("users").doc(username);
        const snap = await uRef.get();
        const existing = snap.exists ? snap.data() : null;

        let passwordHash = existing?.passwordHash || "";
        const plainPassword = String(u.password || "").trim();
        if (plainPassword) {
          if (!passwordHash) {
            passwordHash = await bcrypt.hash(plainPassword, 10);
          } else {
            const matches = await bcrypt.compare(plainPassword, passwordHash);
            if (!matches) {
              passwordHash = await bcrypt.hash(plainPassword, 10);
            }
          }
        }

        const permission = String(u.permission || existing?.permission || "CRM Executive").trim();
        const status = String(u.status || existing?.status || "Inactive").trim();
        const nextMonday = u.nextMonday !== undefined ? String(u.nextMonday).trim() : (existing?.nextMonday || "");
        const leadFlow = u.leadFlow !== undefined ? String(u.leadFlow).trim() : (existing?.leadFlow || "");
        const email = u.email !== undefined ? String(u.email).trim() : (existing?.email || "");

        const userData = {
          username,
          permission,
          status,
          nextMonday,
          leadFlow,
          email,
          homeLink: existing?.homeLink || "",
          updatedAt: now,
          source: body.source || "users_sheet_sync",
        };
        if (passwordHash) {
          userData.passwordHash = passwordHash;
        }

        if (!existing) {
          userData.createdAt = now;
          await uRef.set(userData);
          createdCount++;
        } else {
          if (!existing.createdAt) userData.createdAt = now;
          await uRef.set(userData, { merge: true });
          updatedCount++;
        }
      }

      // 2. Update config/leadAssignment in transaction
      const result = await db.runTransaction(async (tx) => {
        const snap = await tx.get(configRef);
        const prev = snap.exists ? snap.data() : {};
        const previousAssignees = Array.isArray(prev.activeAssignees)
          ? prev.activeAssignees.map((a) => String(a || "").trim()).filter(Boolean)
          : [];
        const removedAssignees = previousAssignees.filter((name) => !incoming.includes(name));
        const addedAssignees = incoming.filter((name) => !previousAssignees.includes(name));
        const previousIndex = Number.isInteger(prev.lastAssignedIndex) ? prev.lastAssignedIndex : -1;
        let nextIndex = previousIndex;
        if (nextIndex < 0 || nextIndex >= incoming.length || addedAssignees.length || removedAssignees.length) {
          nextIndex = -1;
        }

        tx.set(
          configRef,
          {
            activeAssignees: incoming,
            mondayEligibleAssignees: incomingMonday,
            source: body.source || "google_sheet_users",
            syncedBy: body.syncedBy || "unknown",
            usersSnapshot: rawUsers.length ? rawUsers : (body.usersSnapshot || []),
            updatedAt: now,
            lastAssignedIndex: nextIndex,
            addedAssignees,
            removedAssignees,
          },
          { merge: true }
        );

        if (!rawUsers.length) {
          (body.allUsersStatus || []).forEach((u) => {
            if (u.username) {
              const uRef = db.collection("users").doc(String(u.username).trim());
              tx.set(uRef, { status: u.status || "Inactive", updatedAt: now }, { merge: true });
            }
          });

          removedAssignees.forEach((name) => {
            const uRef = db.collection("users").doc(name);
            tx.set(uRef, { status: "Inactive", updatedAt: now }, { merge: true });
          });

          incoming.forEach((name) => {
            const uRef = db.collection("users").doc(name);
            tx.set(uRef, { status: "Active", updatedAt: now }, { merge: true });
          });
        }

        return {
          activeAssignees: incoming,
          mondayEligibleAssignees: incomingMonday,
          previousAssignees,
          addedAssignees,
          removedAssignees,
          lastAssignedIndex: nextIndex,
          totalUsersSynced: rawUsers.length || incoming.length,
          createdCount,
          updatedCount,
          updatedAt: now,
        };
      });

      return sendJson(res, 200, { success: true, data: result });
    }

    if (method === "GET" && path === "/admin/assignment-audit") {
      const db = getFirestore();
      const configRef = db.collection("config").doc("leadAssignment");
      const snap = await configRef.get();
      const data = snap.exists ? snap.data() : {};
      const activeAssignees = Array.isArray(data.activeAssignees)
        ? data.activeAssignees.map((a) => String(a || "").trim()).filter(Boolean)
        : [];
      const warnings = [];
      if (!activeAssignees.length) {
        warnings.push("activeAssignees is empty. Fallback assignment will mark leads pending.");
      }
      const former = String(req.query?.former || "")
        .split(",")
        .map((name) => name.trim())
        .filter(Boolean);
      if (former.length) {
        const presentFormer = former.filter((name) => activeAssignees.includes(name));
        if (presentFormer.length) {
          warnings.push(`Former employee(s) still active in assignee list: ${presentFormer.join(", ")}`);
        }
      }
      return sendJson(res, 200, {
        success: true,
        data: {
          activeAssignees,
          mondayEligibleAssignees: data.mondayEligibleAssignees || [],
          lastAssignedIndex: Number.isInteger(data.lastAssignedIndex) ? data.lastAssignedIndex : -1,
          updatedAt: data.updatedAt || null,
          source: data.source || null,
          syncedBy: data.syncedBy || null,
          usersSnapshot: data.usersSnapshot || [],
          warnings,
        },
      });
    }

    throw new ApiError(404, "NOT_FOUND", `No route for ${method} ${path}`);
  })
);
