import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { CollectionEngine } from "./agent.ts";
import { loadPolicy } from "./config.ts";
import { AppDatabase, seedDemoData } from "./db.ts";
import { calculateDaysOverdue, getAgingBucket, maskRecipient } from "./deterministic.ts";
import { AgentTools } from "./tools.ts";
import type { AgentMode, Channel } from "./types.ts";

const ROOT_DIR = process.cwd();
const PUBLIC_DIR = path.join(ROOT_DIR, "public");
const DB_PATH = process.env.DB_PATH ?? path.join(ROOT_DIR, "data", "penagihan.sqlite");
const PORT = Number(process.env.PORT ?? 3000);
const DEFAULT_OWNER_ID = "owner:bu-ratna";

// Tanggal operasional default selaras dengan contoh End-to-End Bagian 18 (Rabu, 2 Desember 2026 09:05 WIB)
let simulatedNow = new Date(process.env.DEMO_NOW ?? "2026-12-02T09:05:00+07:00");

const policy = loadPolicy(ROOT_DIR);
const db = new AppDatabase(DB_PATH);
const tools = new AgentTools(db, policy, { nowProvider: () => simulatedNow });
const engine = new CollectionEngine(db, policy, tools, { nowProvider: () => simulatedNow });

// Seed otomatis bila database masih kosong
if (db.listCustomers().length === 0) {
  seedDemoData(db, simulatedNow.toISOString());
  engine.runDailyCycle();
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
};

function sendJson(res: http.ServerResponse, status: number, data: unknown): void {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(body);
}

async function readBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  return JSON.parse(raw) as Record<string, unknown>;
}

function buildDashboardState() {
  const customers = db.listCustomers();
  const customersById = new Map(customers.map((c) => [c.customer_id, c]));
  const invoices = db.listInvoices();
  const approvals = db.listApprovals();

  const queue = approvals
    .map((approval) => {
      if (approval.keputusan && approval.keputusan !== "setuju") return null;
      const draft = db.getDraft(approval.draft_id);
      if (!draft || (draft.status !== "pending_approval" && draft.status !== "approved")) return null;
      if (approval.content_hash !== draft.content_hash) return null;
      const customer = customersById.get(draft.customer_id);
      const draftInvoices = draft.invoice_ids
        .map((id) => db.getInvoice(id))
        .filter((x): x is NonNullable<typeof x> => Boolean(x));
      const totalSisa = draftInvoices.reduce((s, inv) => s + (inv.total - inv.terbayar), 0);
      const batchEligible =
        draft.status === "pending_approval" &&
        policy.persetujuan.batch_hanya_untuk.includes(draft.tahap) &&
        policy.persetujuan.batch_hanya_risiko.includes(draft.risiko) &&
        !approval.perlu_konfirmasi_kedua;

      return {
        approval,
        draft: {
          ...draft,
          penerima_masked: maskRecipient(draft.kanal, draft.penerima),
        },
        customer: customer
          ? {
              customer_id: customer.customer_id,
              nama_resmi: customer.nama_resmi,
              nama_panggilan_pic: customer.nama_panggilan_pic,
              segmen: customer.segmen,
              lama_pelanggan_bulan: customer.lama_pelanggan_bulan,
              zona_waktu: customer.zona_waktu,
              status_kontak: customer.status_kontak,
            }
          : null,
        invoices: draftInvoices.map((inv) => ({
          ...inv,
          hari_terlambat: calculateDaysOverdue(inv, customer?.zona_waktu ?? policy.agent.zona_waktu_default, simulatedNow),
        })),
        total_sisa: totalSisa,
        batch_eligible: batchEligible,
        card_text: tools.formatApprovalCard(draft, approval),
      };
    })
    .filter((x): x is NonNullable<typeof x> => Boolean(x))
    .sort((a, b) => b.draft.skor_prioritas - a.draft.skor_prioritas);

  const enrichedInvoices = invoices.map((inv) => {
    const cust = customersById.get(inv.customer_id);
    const tz = cust?.zona_waktu ?? policy.agent.zona_waktu_default;
    const overdue = calculateDaysOverdue(inv, tz, simulatedNow);
    return {
      ...inv,
      customer_name: cust?.nama_resmi ?? inv.customer_id,
      customer_status: cust?.status_kontak ?? "aktif",
      customer_segments: cust?.segmen ?? [],
      hari_terlambat: overdue,
      bucket: getAgingBucket(overdue),
    };
  });

  const maskedCustomers = customers.map((c) => ({
    ...c,
    kontak: {
      ...c.kontak,
      whatsapp_masked: c.kontak.whatsapp ? maskRecipient("whatsapp", c.kontak.whatsapp) : undefined,
      email_masked: c.kontak.email?.map((e) => maskRecipient("email", e)),
    },
  }));

  const sentMessages = db.listSentMessages(undefined, 80).map((m) => ({
    ...m,
    customer_name: customersById.get(m.customer_id)?.nama_resmi ?? m.customer_id,
    penerima_masked: maskRecipient(m.kanal as Channel, m.penerima),
  }));

  const replies = db.listReplies().map((r) => ({
    ...r,
    customer_name: customersById.get(r.customer_id)?.nama_resmi ?? r.customer_id,
    pengirim_masked: maskRecipient(r.kanal, r.pengirim),
  }));

  return {
    meta: {
      agent_nama: policy.agent.nama,
      usaha_nama: policy.usaha.nama,
      pemilik_nama: policy.usaha.pemilik.nama,
      owner_id: DEFAULT_OWNER_ID,
      mode: db.getMode(policy.agent.mode),
      kill_switch_active: db.isKillSwitchActive(),
      last_sync_at: db.getLastSyncAt(),
      now_iso: simulatedNow.toISOString(),
      ambang_persetujuan_kuat: policy.kebijakan_penagihan.ambang_persetujuan_kuat,
      ambang_nominal_minimum: policy.kebijakan_penagihan.ambang_nominal_minimum,
      pin_demo_hint: "2026",
    },
    daily_report: tools.generateDailyReport(),
    weekly_report: tools.generateWeeklyReport(),
    queue,
    flags: db.listFlags(),
    invoices: enrichedInvoices,
    customers: maskedCustomers,
    promises: db.listPromises(),
    sent_messages: sentMessages,
    replies,
    audit_events: db.listAuditEvents(150),
  };
}

function resetDemoDatabase() {
  // Bersihkan seluruh tabel operasional selain audit_events (tetap append-only sesuai HR-11!)
  const tables = [
    "approval_requests",
    "message_drafts",
    "promises_to_pay",
    "sent_messages",
    "inbound_replies",
    "owner_flags",
    "followups",
    "owner_edit_diffs",
    "payments",
    "invoices",
    "customers",
    "payment_details",
    "holidays",
    "system_state",
  ];
  for (const t of tables) {
    db.db.exec(`DELETE FROM ${t};`);
  }
  simulatedNow = new Date(process.env.DEMO_NOW ?? "2026-12-02T09:05:00+07:00");
  seedDemoData(db, simulatedNow.toISOString());
  tools.log_event({
    aktor: "owner",
    jenis: "demo_reset",
    entitas: { tipe: "system", id: "demo" },
    ringkasan: "Data simulasi direset ulang (audit log tetap dipertahankan append-only sesuai HR-11)",
    rujukan_aturan: ["HR-11"],
  });
  return engine.runDailyCycle();
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    const pathname = url.pathname;
    const method = req.method ?? "GET";

    // --- API ROUTES ---
    if (pathname === "/api/state" && method === "GET") {
      return sendJson(res, 200, buildDashboardState());
    }

    if (pathname === "/api/sync" && method === "POST") {
      db.setLastSyncAt(simulatedNow.toISOString());
      const result = engine.runDailyCycle();
      return sendJson(res, 200, { ok: true, cycle: result, state: buildDashboardState() });
    }

    if (pathname === "/api/reset-demo" && method === "POST") {
      const cycle = resetDemoDatabase();
      return sendJson(res, 200, { ok: true, cycle, state: buildDashboardState() });
    }

    if (pathname === "/api/mode" && method === "POST") {
      const body = await readBody(req);
      const mode = body.mode as AgentMode;
      if (!["shadow", "approval", "paused"].includes(mode)) {
        return sendJson(res, 400, { ok: false, error: "Mode harus shadow, approval, atau paused" });
      }
      const r = tools.setAgentMode(mode, DEFAULT_OWNER_ID);
      return sendJson(res, r.ok ? 200 : 400, { ...r, state: buildDashboardState() });
    }

    if (pathname === "/api/kill-switch" && method === "POST") {
      const body = await readBody(req);
      const active = Boolean(body.active);
      const r = active
        ? tools.activateKillSwitch(DEFAULT_OWNER_ID)
        : tools.resumeFromKillSwitch(DEFAULT_OWNER_ID);
      return sendJson(res, 200, { ...r, state: buildDashboardState() });
    }

    if (pathname === "/api/command" && method === "POST") {
      const body = await readBody(req);
      const command = String(body.command ?? "");
      const pin = body.pin ? String(body.pin) : undefined;
      const result = engine.executeOwnerCommand(command, DEFAULT_OWNER_ID, pin);
      return sendJson(res, result.ok ? 200 : 400, { ...result, state: buildDashboardState() });
    }

    if (pathname === "/api/approvals/batch" && method === "POST") {
      const result = tools.approveBatchS1S2(DEFAULT_OWNER_ID);
      return sendJson(res, result.ok ? 200 : 400, { ...result, state: buildDashboardState() });
    }

    const approvalActionMatch = pathname.match(/^\/api\/approvals\/([A-Za-z0-9-]+)\/(approve|revise|edit|reject|postpone)$/);
    if (approvalActionMatch && method === "POST") {
      const [, approvalId, action] = approvalActionMatch;
      const body = await readBody(req);
      if (action === "approve") {
        const r = tools.approveDraft(approvalId, DEFAULT_OWNER_ID, {
          pin: body.pin ? String(body.pin) : undefined,
        });
        return sendJson(res, r.ok ? 200 : 400, { ...r, state: buildDashboardState() });
      }
      if (action === "revise") {
        const r = engine.reviseDraftWithInstruction(approvalId, DEFAULT_OWNER_ID, String(body.instruction ?? ""));
        return sendJson(res, r.ok ? 200 : 400, { ...r, state: buildDashboardState() });
      }
      if (action === "edit") {
        const r = tools.editDraftByOwner(approvalId, DEFAULT_OWNER_ID, String(body.text ?? ""));
        return sendJson(res, r.ok ? 200 : 400, { ...r, state: buildDashboardState() });
      }
      if (action === "reject") {
        const r = tools.rejectDraft(approvalId, DEFAULT_OWNER_ID, String(body.reason ?? "Ditolak pemilik"));
        return sendJson(res, r.ok ? 200 : 400, { ...r, state: buildDashboardState() });
      }
      if (action === "postpone") {
        const days = Math.max(1, Number(body.days ?? 3));
        const r = tools.postponeDraft(approvalId, DEFAULT_OWNER_ID, days);
        return sendJson(res, r.ok ? 200 : 400, { ...r, state: buildDashboardState() });
      }
    }

    const custFreezeMatch = pathname.match(/^\/api\/customers\/([A-Za-z0-9-]+)\/(freeze|unfreeze)$/);
    if (custFreezeMatch && method === "POST") {
      const [, customerId, action] = custFreezeMatch;
      const r =
        action === "freeze"
          ? tools.skipCustomer(customerId, DEFAULT_OWNER_ID)
          : tools.unfreezeCustomer(customerId, DEFAULT_OWNER_ID);
      return sendJson(res, r.ok ? 200 : 400, { ...r, state: buildDashboardState() });
    }

    const flagResolveMatch = pathname.match(/^\/api\/flags\/([A-Za-z0-9-]+)\/resolve$/);
    if (flagResolveMatch && method === "POST") {
      const flag = db.getFlag(flagResolveMatch[1]);
      if (!flag) return sendJson(res, 404, { ok: false, error: "Flag tidak ditemukan" });
      const body = await readBody(req);
      flag.status = "selesai";
      flag.keputusan_pemilik = String(body.decision ?? "Ditangani oleh pemilik");
      db.upsertFlag(flag);
      tools.log_event({
        aktor: "owner",
        jenis: "flag_resolved",
        entitas: { tipe: "flag", id: flag.flag_id },
        ringkasan: `Pemilik menyelesaikan eskalasi ${flag.flag_id}: ${flag.keputusan_pemilik}`,
        rujukan_aturan: ["HR-11"],
      });
      return sendJson(res, 200, { ok: true, flag, state: buildDashboardState() });
    }

    if (pathname === "/api/simulate/reply" && method === "POST") {
      const body = await readBody(req);
      const customerId = String(body.customer_id ?? "");
      const customer = db.getCustomer(customerId);
      if (!customer) return sendJson(res, 404, { ok: false, error: "Pelanggan tidak ditemukan" });
      const kanal = (body.kanal as Channel) || "whatsapp";
      const pengirim =
        kanal === "email"
          ? customer.kontak.email?.[0] ?? "pelanggan@example.com"
          : customer.kontak.whatsapp ?? "+6281200000000";
      const teks = String(body.teks ?? "").trim();
      if (!teks) return sendJson(res, 400, { ok: false, error: "Isi balasan wajib diisi" });
      const lampiran = body.lampiran ? [String(body.lampiran)] : undefined;
      const outcome = engine.handleCustomerReply({
        customer_id: customerId,
        kanal,
        pengirim,
        teks,
        lampiran,
      });
      return sendJson(res, 200, { ok: true, outcome, state: buildDashboardState() });
    }

    if (pathname === "/api/simulate/payment" && method === "POST") {
      const body = await readBody(req);
      const invoiceId = String(body.invoice_id ?? "");
      const nominal = Number(body.nominal ?? 0);
      if (!invoiceId || !Number.isFinite(nominal) || nominal <= 0) {
        return sendJson(res, 400, { ok: false, error: "Invoice dan nominal positif wajib diisi" });
      }
      const r = tools.recordExternalPaymentFromAccounting({
        invoice_id: invoiceId,
        nominal,
        referensi: String(body.referensi ?? `MUTASI-${invoiceId}`),
        nama_pengirim: String(body.nama_pengirim ?? "TRANSFER PELANGGAN"),
      });
      return sendJson(res, r.ok ? 200 : 400, { ...r, state: buildDashboardState() });
    }

    // --- STATIC FILES ---
    const safeRel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    const resolved = path.resolve(PUBLIC_DIR, safeRel);
    if (!resolved.startsWith(PUBLIC_DIR) || !fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }

    const ext = path.extname(resolved);
    res.writeHead(200, {
      "Content-Type": MIME[ext] ?? "application/octet-stream",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'self'; style-src 'self'; script-src 'self'; img-src 'self' data:",
    });
    fs.createReadStream(resolved).pipe(res);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Terjadi kesalahan internal";
    sendJson(res, 500, { ok: false, error: message });
  }
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`Dasbor Agen Penagihan Piutang aktif di http://127.0.0.1:${PORT}`);
});
