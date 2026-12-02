import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  AgentMode,
  ApprovalRequest,
  AuditEvent,
  Customer,
  FollowupSchedule,
  HolidayEntry,
  InboundReply,
  Invoice,
  MessageDraft,
  OwnerFlag,
  PaymentDetails,
  PaymentRecord,
  PromiseToPay,
  Stage,
} from "./types.ts";

export interface SentMessageRecord {
  sent_id: string;
  approval_id: string;
  draft_id: string;
  customer_id: string;
  invoice_ids: string[];
  tahap: Stage;
  kanal: string;
  penerima: string;
  subjek?: string;
  isi: string;
  content_hash: string;
  idempotency_key: string;
  status: "sent" | "delivered" | "read" | "replied" | "failed";
  sent_at: string;
  delivered_at?: string;
  read_at?: string;
  provider_message_id: string;
}

export interface OwnerEditDiff {
  diff_id: string;
  draft_id: string;
  approval_id: string;
  original_text: string;
  edited_text: string;
  created_at: string;
}

export class AppDatabase {
  public readonly db: DatabaseSync;

  constructor(dbPath: string = path.join(process.cwd(), "data", "penagihan.sqlite")) {
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.initSchema();
  }

  close(): void {
    this.db.close();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS system_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS payment_details (
        rincian_pembayaran_id TEXT PRIMARY KEY,
        data TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS customers (
        customer_id TEXT PRIMARY KEY,
        data TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS invoices (
        invoice_id TEXT PRIMARY KEY,
        customer_id TEXT NOT NULL,
        nomor TEXT NOT NULL,
        status TEXT NOT NULL,
        collection_state TEXT NOT NULL,
        data TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS payments (
        payment_id TEXT PRIMARY KEY,
        customer_id TEXT NOT NULL,
        invoice_id TEXT,
        tanggal TEXT NOT NULL,
        data TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS message_drafts (
        draft_id TEXT PRIMARY KEY,
        customer_id TEXT NOT NULL,
        status TEXT NOT NULL,
        dibuat_pada TEXT NOT NULL,
        data TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS approval_requests (
        approval_id TEXT PRIMARY KEY,
        draft_id TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        diajukan_pada TEXT NOT NULL,
        kedaluwarsa_pada TEXT NOT NULL,
        keputusan TEXT,
        data TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS promises_to_pay (
        promise_id TEXT PRIMARY KEY,
        customer_id TEXT NOT NULL,
        status TEXT NOT NULL,
        tanggal_janji TEXT,
        data TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sent_messages (
        sent_id TEXT PRIMARY KEY,
        approval_id TEXT NOT NULL,
        draft_id TEXT NOT NULL,
        customer_id TEXT NOT NULL,
        idempotency_key TEXT NOT NULL UNIQUE,
        sent_at TEXT NOT NULL,
        data TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS inbound_replies (
        reply_id TEXT PRIMARY KEY,
        customer_id TEXT NOT NULL,
        diterima_pada TEXT NOT NULL,
        data TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS owner_flags (
        flag_id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        prioritas TEXT NOT NULL,
        dibuat_pada TEXT NOT NULL,
        data TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS followups (
        followup_id TEXT PRIMARY KEY,
        invoice_id TEXT NOT NULL,
        customer_id TEXT NOT NULL,
        tanggal TEXT NOT NULL,
        status TEXT NOT NULL,
        data TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS owner_edit_diffs (
        diff_id TEXT PRIMARY KEY,
        draft_id TEXT NOT NULL,
        approval_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        data TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS holidays (
        tanggal TEXT PRIMARY KEY,
        nama TEXT NOT NULL,
        jenis TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS audit_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id TEXT NOT NULL UNIQUE,
        waktu TEXT NOT NULL,
        aktor TEXT NOT NULL,
        jenis TEXT NOT NULL,
        entitas_tipe TEXT NOT NULL,
        entitas_id TEXT NOT NULL,
        data TEXT NOT NULL
      );

      -- HR-11 & 14.2: audit_events bersifat append-only, tidak boleh diubah atau dihapus
      CREATE TRIGGER IF NOT EXISTS audit_events_no_update
      BEFORE UPDATE ON audit_events
      BEGIN
        SELECT RAISE(ABORT, 'HR-11: audit_events bersifat append-only dan tidak dapat diubah');
      END;

      CREATE TRIGGER IF NOT EXISTS audit_events_no_delete
      BEFORE DELETE ON audit_events
      BEGIN
        SELECT RAISE(ABORT, 'HR-11: audit_events bersifat append-only dan tidak dapat dihapus');
      END;
    `);
  }

  // --- System State ---
  getState(key: string): string | undefined {
    const row = this.db.prepare("SELECT value FROM system_state WHERE key = ?").get(key) as
      | { value: string }
      | undefined;
    return row?.value;
  }

  setState(key: string, value: string): void {
    this.db
      .prepare(
        "INSERT INTO system_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
      )
      .run(key, value);
  }

  getMode(fallback: AgentMode = "approval"): AgentMode {
    const v = this.getState("mode");
    if (v === "shadow" || v === "approval" || v === "paused") return v;
    return fallback;
  }

  setMode(mode: AgentMode): void {
    this.setState("mode", mode);
  }

  isKillSwitchActive(): boolean {
    return this.getState("kill_switch_active") === "1";
  }

  setKillSwitch(active: boolean): void {
    this.setState("kill_switch_active", active ? "1" : "0");
  }

  isChannelQuotaAvailable(): boolean {
    return this.getState("channel_quota_ok") !== "0";
  }

  setChannelQuotaAvailable(ok: boolean): void {
    this.setState("channel_quota_ok", ok ? "1" : "0");
  }

  getLastSyncAt(): string | undefined {
    return this.getState("last_sync_at");
  }

  setLastSyncAt(iso: string): void {
    this.setState("last_sync_at", iso);
  }

  // --- Payment Details ---
  upsertPaymentDetails(details: PaymentDetails): void {
    this.db
      .prepare(
        "INSERT INTO payment_details (rincian_pembayaran_id, data) VALUES (?, ?) ON CONFLICT(rincian_pembayaran_id) DO UPDATE SET data = excluded.data"
      )
      .run(details.rincian_pembayaran_id, JSON.stringify(details));
  }

  getPaymentDetails(id: string): PaymentDetails | undefined {
    const row = this.db
      .prepare("SELECT data FROM payment_details WHERE rincian_pembayaran_id = ?")
      .get(id) as { data: string } | undefined;
    return row ? (JSON.parse(row.data) as PaymentDetails) : undefined;
  }

  listPaymentDetails(): PaymentDetails[] {
    const rows = this.db.prepare("SELECT data FROM payment_details").all() as Array<{ data: string }>;
    return rows.map((r) => JSON.parse(r.data) as PaymentDetails);
  }

  // --- Customers ---
  upsertCustomer(customer: Customer): void {
    this.db
      .prepare(
        "INSERT INTO customers (customer_id, data) VALUES (?, ?) ON CONFLICT(customer_id) DO UPDATE SET data = excluded.data"
      )
      .run(customer.customer_id, JSON.stringify(customer));
  }

  getCustomer(customerId: string): Customer | undefined {
    const row = this.db
      .prepare("SELECT data FROM customers WHERE customer_id = ?")
      .get(customerId) as { data: string } | undefined;
    return row ? (JSON.parse(row.data) as Customer) : undefined;
  }

  listCustomers(): Customer[] {
    const rows = this.db.prepare("SELECT data FROM customers ORDER BY customer_id").all() as Array<{
      data: string;
    }>;
    return rows.map((r) => JSON.parse(r.data) as Customer);
  }

  // --- Invoices ---
  upsertInvoice(invoice: Invoice): void {
    // Selalu hitung sisa secara deterministik di lapisan kode (HR-05 / Bagian 4)
    const normalized: Invoice = {
      ...invoice,
      sisa: Math.round((invoice.total - invoice.terbayar) * 100) / 100,
    };
    this.db
      .prepare(
        `INSERT INTO invoices (invoice_id, customer_id, nomor, status, collection_state, data)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(invoice_id) DO UPDATE SET
           customer_id = excluded.customer_id,
           nomor = excluded.nomor,
           status = excluded.status,
           collection_state = excluded.collection_state,
           data = excluded.data`
      )
      .run(
        normalized.invoice_id,
        normalized.customer_id,
        normalized.nomor,
        normalized.status,
        normalized.collection_state,
        JSON.stringify(normalized)
      );
  }

  getInvoice(invoiceId: string): Invoice | undefined {
    const row = this.db
      .prepare("SELECT data FROM invoices WHERE invoice_id = ?")
      .get(invoiceId) as { data: string } | undefined;
    return row ? (JSON.parse(row.data) as Invoice) : undefined;
  }

  listInvoices(filter?: {
    customer_id?: string;
    status?: string[];
    collection_state?: string[];
  }): Invoice[] {
    const rows = this.db.prepare("SELECT data FROM invoices ORDER BY invoice_id").all() as Array<{
      data: string;
    }>;
    let items = rows.map((r) => JSON.parse(r.data) as Invoice);
    if (filter?.customer_id) {
      items = items.filter((inv) => inv.customer_id === filter.customer_id);
    }
    if (filter?.status && filter.status.length > 0) {
      items = items.filter((inv) => filter.status!.includes(inv.status));
    }
    if (filter?.collection_state && filter.collection_state.length > 0) {
      items = items.filter((inv) => filter.collection_state!.includes(inv.collection_state));
    }
    return items;
  }

  // --- Payments ---
  upsertPayment(payment: PaymentRecord): void {
    this.db
      .prepare(
        `INSERT INTO payments (payment_id, customer_id, invoice_id, tanggal, data)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(payment_id) DO UPDATE SET
           customer_id = excluded.customer_id,
           invoice_id = excluded.invoice_id,
           tanggal = excluded.tanggal,
           data = excluded.data`
      )
      .run(
        payment.payment_id,
        payment.customer_id,
        payment.invoice_id ?? null,
        payment.tanggal,
        JSON.stringify(payment)
      );
  }

  listPayments(customerId?: string): PaymentRecord[] {
    const rows = customerId
      ? (this.db
          .prepare("SELECT data FROM payments WHERE customer_id = ? ORDER BY tanggal DESC")
          .all(customerId) as Array<{ data: string }>)
      : (this.db.prepare("SELECT data FROM payments ORDER BY tanggal DESC").all() as Array<{
          data: string;
        }>);
    return rows.map((r) => JSON.parse(r.data) as PaymentRecord);
  }

  // --- Drafts ---
  upsertDraft(draft: MessageDraft): void {
    this.db
      .prepare(
        `INSERT INTO message_drafts (draft_id, customer_id, status, dibuat_pada, data)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(draft_id) DO UPDATE SET
           customer_id = excluded.customer_id,
           status = excluded.status,
           dibuat_pada = excluded.dibuat_pada,
           data = excluded.data`
      )
      .run(draft.draft_id, draft.customer_id, draft.status, draft.dibuat_pada, JSON.stringify(draft));
  }

  getDraft(draftId: string): MessageDraft | undefined {
    const row = this.db
      .prepare("SELECT data FROM message_drafts WHERE draft_id = ?")
      .get(draftId) as { data: string } | undefined;
    return row ? (JSON.parse(row.data) as MessageDraft) : undefined;
  }

  listDrafts(filter?: { customer_id?: string; status?: string[] }): MessageDraft[] {
    const rows = this.db
      .prepare("SELECT data FROM message_drafts ORDER BY dibuat_pada DESC")
      .all() as Array<{ data: string }>;
    let items = rows.map((r) => JSON.parse(r.data) as MessageDraft);
    if (filter?.customer_id) {
      items = items.filter((d) => d.customer_id === filter.customer_id);
    }
    if (filter?.status && filter.status.length > 0) {
      items = items.filter((d) => filter.status!.includes(d.status));
    }
    return items;
  }

  // --- Approvals ---
  upsertApproval(req: ApprovalRequest): void {
    this.db
      .prepare(
        `INSERT INTO approval_requests (approval_id, draft_id, content_hash, diajukan_pada, kedaluwarsa_pada, keputusan, data)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(approval_id) DO UPDATE SET
           draft_id = excluded.draft_id,
           content_hash = excluded.content_hash,
           diajukan_pada = excluded.diajukan_pada,
           kedaluwarsa_pada = excluded.kedaluwarsa_pada,
           keputusan = excluded.keputusan,
           data = excluded.data`
      )
      .run(
        req.approval_id,
        req.draft_id,
        req.content_hash,
        req.diajukan_pada,
        req.kedaluwarsa_pada,
        req.keputusan ?? null,
        JSON.stringify(req)
      );
  }

  getApproval(approvalId: string): ApprovalRequest | undefined {
    const row = this.db
      .prepare("SELECT data FROM approval_requests WHERE approval_id = ?")
      .get(approvalId) as { data: string } | undefined;
    return row ? (JSON.parse(row.data) as ApprovalRequest) : undefined;
  }

  getApprovalByDraftId(draftId: string): ApprovalRequest | undefined {
    const row = this.db
      .prepare("SELECT data FROM approval_requests WHERE draft_id = ? ORDER BY diajukan_pada DESC, rowid DESC LIMIT 1")
      .get(draftId) as { data: string } | undefined;
    return row ? (JSON.parse(row.data) as ApprovalRequest) : undefined;
  }

  listApprovals(): ApprovalRequest[] {
    const rows = this.db
      .prepare("SELECT data FROM approval_requests ORDER BY diajukan_pada DESC, rowid DESC")
      .all() as Array<{ data: string }>;
    return rows.map((r) => JSON.parse(r.data) as ApprovalRequest);
  }

  // --- Promises to Pay ---
  upsertPromise(ptp: PromiseToPay): void {
    this.db
      .prepare(
        `INSERT INTO promises_to_pay (promise_id, customer_id, status, tanggal_janji, data)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(promise_id) DO UPDATE SET
           customer_id = excluded.customer_id,
           status = excluded.status,
           tanggal_janji = excluded.tanggal_janji,
           data = excluded.data`
      )
      .run(ptp.promise_id, ptp.customer_id, ptp.status, ptp.tanggal_janji, JSON.stringify(ptp));
  }

  listPromises(filter?: { customer_id?: string; status?: string }): PromiseToPay[] {
    const rows = this.db
      .prepare("SELECT data FROM promises_to_pay ORDER BY promise_id DESC")
      .all() as Array<{ data: string }>;
    let items = rows.map((r) => JSON.parse(r.data) as PromiseToPay);
    if (filter?.customer_id) items = items.filter((p) => p.customer_id === filter.customer_id);
    if (filter?.status) items = items.filter((p) => p.status === filter.status);
    return items;
  }

  // --- Sent Messages ---
  insertSentMessage(msg: SentMessageRecord): void {
    this.db
      .prepare(
        `INSERT INTO sent_messages (sent_id, approval_id, draft_id, customer_id, idempotency_key, sent_at, data)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        msg.sent_id,
        msg.approval_id,
        msg.draft_id,
        msg.customer_id,
        msg.idempotency_key,
        msg.sent_at,
        JSON.stringify(msg)
      );
  }

  updateSentMessage(msg: SentMessageRecord): void {
    this.db
      .prepare("UPDATE sent_messages SET data = ? WHERE sent_id = ?")
      .run(JSON.stringify(msg), msg.sent_id);
  }

  getSentByIdempotencyKey(key: string): SentMessageRecord | undefined {
    const row = this.db
      .prepare("SELECT data FROM sent_messages WHERE idempotency_key = ?")
      .get(key) as { data: string } | undefined;
    return row ? (JSON.parse(row.data) as SentMessageRecord) : undefined;
  }

  listSentMessages(customerId?: string, limit = 100): SentMessageRecord[] {
    const rows = customerId
      ? (this.db
          .prepare("SELECT data FROM sent_messages WHERE customer_id = ? ORDER BY sent_at DESC LIMIT ?")
          .all(customerId, limit) as Array<{ data: string }>)
      : (this.db
          .prepare("SELECT data FROM sent_messages ORDER BY sent_at DESC LIMIT ?")
          .all(limit) as Array<{ data: string }>);
    return rows.map((r) => JSON.parse(r.data) as SentMessageRecord);
  }

  // --- Inbound Replies ---
  upsertReply(reply: InboundReply): void {
    this.db
      .prepare(
        `INSERT INTO inbound_replies (reply_id, customer_id, diterima_pada, data)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(reply_id) DO UPDATE SET data = excluded.data`
      )
      .run(reply.reply_id, reply.customer_id, reply.diterima_pada, JSON.stringify(reply));
  }

  listReplies(customerId?: string): InboundReply[] {
    const rows = customerId
      ? (this.db
          .prepare("SELECT data FROM inbound_replies WHERE customer_id = ? ORDER BY diterima_pada DESC")
          .all(customerId) as Array<{ data: string }>)
      : (this.db
          .prepare("SELECT data FROM inbound_replies ORDER BY diterima_pada DESC")
          .all() as Array<{ data: string }>);
    return rows.map((r) => JSON.parse(r.data) as InboundReply);
  }

  // --- Owner Flags ---
  upsertFlag(flag: OwnerFlag): void {
    this.db
      .prepare(
        `INSERT INTO owner_flags (flag_id, status, prioritas, dibuat_pada, data)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(flag_id) DO UPDATE SET status = excluded.status, prioritas = excluded.prioritas, data = excluded.data`
      )
      .run(flag.flag_id, flag.status, flag.prioritas, flag.dibuat_pada, JSON.stringify(flag));
  }

  getFlag(flagId: string): OwnerFlag | undefined {
    const row = this.db
      .prepare("SELECT data FROM owner_flags WHERE flag_id = ?")
      .get(flagId) as { data: string } | undefined;
    return row ? (JSON.parse(row.data) as OwnerFlag) : undefined;
  }

  listFlags(status?: "terbuka" | "selesai"): OwnerFlag[] {
    const rows = status
      ? (this.db
          .prepare("SELECT data FROM owner_flags WHERE status = ? ORDER BY dibuat_pada DESC")
          .all(status) as Array<{ data: string }>)
      : (this.db
          .prepare("SELECT data FROM owner_flags ORDER BY dibuat_pada DESC")
          .all() as Array<{ data: string }>);
    return rows.map((r) => JSON.parse(r.data) as OwnerFlag);
  }

  // --- Followups ---
  upsertFollowup(followup: FollowupSchedule): void {
    this.db
      .prepare(
        `INSERT INTO followups (followup_id, invoice_id, customer_id, tanggal, status, data)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(followup_id) DO UPDATE SET tanggal = excluded.tanggal, status = excluded.status, data = excluded.data`
      )
      .run(
        followup.followup_id,
        followup.invoice_id,
        followup.customer_id,
        followup.tanggal,
        followup.status,
        JSON.stringify(followup)
      );
  }

  listFollowups(invoiceId?: string): FollowupSchedule[] {
    const rows = invoiceId
      ? (this.db
          .prepare("SELECT data FROM followups WHERE invoice_id = ? ORDER BY tanggal ASC")
          .all(invoiceId) as Array<{ data: string }>)
      : (this.db.prepare("SELECT data FROM followups ORDER BY tanggal ASC").all() as Array<{
          data: string;
        }>);
    return rows.map((r) => JSON.parse(r.data) as FollowupSchedule);
  }

  // --- Owner Edit Diffs ---
  insertEditDiff(diff: OwnerEditDiff): void {
    this.db
      .prepare(
        "INSERT INTO owner_edit_diffs (diff_id, draft_id, approval_id, created_at, data) VALUES (?, ?, ?, ?, ?)"
      )
      .run(diff.diff_id, diff.draft_id, diff.approval_id, diff.created_at, JSON.stringify(diff));
  }

  listEditDiffs(): OwnerEditDiff[] {
    const rows = this.db
      .prepare("SELECT data FROM owner_edit_diffs ORDER BY created_at DESC")
      .all() as Array<{ data: string }>;
    return rows.map((r) => JSON.parse(r.data) as OwnerEditDiff);
  }

  // --- Holidays ---
  upsertHoliday(holiday: HolidayEntry): void {
    this.db
      .prepare(
        "INSERT INTO holidays (tanggal, nama, jenis) VALUES (?, ?, ?) ON CONFLICT(tanggal) DO UPDATE SET nama = excluded.nama, jenis = excluded.jenis"
      )
      .run(holiday.tanggal, holiday.nama, holiday.jenis);
  }

  listHolidays(year?: number): HolidayEntry[] {
    const rows = year
      ? (this.db
          .prepare("SELECT tanggal, nama, jenis FROM holidays WHERE tanggal LIKE ? ORDER BY tanggal")
          .all(`${year}-%`) as unknown as HolidayEntry[])
      : (this.db
          .prepare("SELECT tanggal, nama, jenis FROM holidays ORDER BY tanggal")
          .all() as unknown as HolidayEntry[]);
    return rows;
  }

  // --- Audit Events (append-only) ---
  appendAuditEvent(event: AuditEvent): void {
    this.db
      .prepare(
        `INSERT INTO audit_events (event_id, waktu, aktor, jenis, entitas_tipe, entitas_id, data)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        event.event_id,
        event.waktu,
        event.aktor,
        event.jenis,
        event.entitas.tipe,
        event.entitas.id,
        JSON.stringify(event)
      );
  }

  listAuditEvents(limit = 200, entityId?: string): AuditEvent[] {
    const rows = entityId
      ? (this.db
          .prepare("SELECT data FROM audit_events WHERE entitas_id = ? ORDER BY seq DESC LIMIT ?")
          .all(entityId, limit) as Array<{ data: string }>)
      : (this.db
          .prepare("SELECT data FROM audit_events ORDER BY seq DESC LIMIT ?")
          .all(limit) as Array<{ data: string }>);
    return rows.map((r) => JSON.parse(r.data) as AuditEvent);
  }
}

export function seedIndonesianHolidays2026(store: AppDatabase): void {
  const holidays: HolidayEntry[] = [
    { tanggal: "2026-01-01", nama: "Tahun Baru 2026 Masehi", jenis: "libur_nasional" },
    { tanggal: "2026-01-16", nama: "Isra Mikraj Nabi Muhammad SAW", jenis: "libur_nasional" },
    { tanggal: "2026-02-17", nama: "Tahun Baru Imlek 2577 Kongzili", jenis: "libur_nasional" },
    { tanggal: "2026-03-19", nama: "Hari Suci Nyepi", jenis: "libur_nasional" },
    { tanggal: "2026-03-20", nama: "Idulfitri 1447 H (Hari 1)", jenis: "libur_nasional" },
    { tanggal: "2026-03-21", nama: "Idulfitri 1447 H (Hari 2)", jenis: "libur_nasional" },
    { tanggal: "2026-03-23", nama: "Cuti Bersama Idulfitri", jenis: "cuti_bersama" },
    { tanggal: "2026-04-03", nama: "Wafat Yesus Kristus", jenis: "libur_nasional" },
    { tanggal: "2026-05-01", nama: "Hari Buruh Internasional", jenis: "libur_nasional" },
    { tanggal: "2026-05-14", nama: "Kenaikan Yesus Kristus", jenis: "libur_nasional" },
    { tanggal: "2026-05-27", nama: "Iduladha 1447 H", jenis: "libur_nasional" },
    { tanggal: "2026-05-31", nama: "Hari Raya Waisak 2570 BE", jenis: "libur_nasional" },
    { tanggal: "2026-06-01", nama: "Hari Lahir Pancasila", jenis: "libur_nasional" },
    { tanggal: "2026-06-16", nama: "Tahun Baru Islam 1448 H", jenis: "libur_nasional" },
    { tanggal: "2026-08-17", nama: "Hari Kemerdekaan RI", jenis: "libur_nasional" },
    { tanggal: "2026-08-25", nama: "Maulid Nabi Muhammad SAW", jenis: "libur_nasional" },
    { tanggal: "2026-12-25", nama: "Hari Raya Natal", jenis: "libur_nasional" },
    { tanggal: "2026-12-26", nama: "Cuti Bersama Natal", jenis: "cuti_bersama" },
  ];
  for (const h of holidays) store.upsertHoliday(h);
}

export function seedDemoData(store: AppDatabase, nowIso = "2026-12-02T09:05:00+07:00"): void {
  store.setMode("approval");
  store.setKillSwitch(false);
  store.setChannelQuotaAvailable(true);
  store.setLastSyncAt("2026-12-02T06:00:00+07:00");
  store.setState("demo_seeded_at", nowIso);

  seedIndonesianHolidays2026(store);

  // Payment details resmi
  store.upsertPaymentDetails({
    rincian_pembayaran_id: "PAY-BCA-MAIN",
    nama_bank: "Bank BCA",
    nomor_rekening: "5210-8899-1234",
    atas_nama: "PT Maju Jaya Teknik",
    qris_info: "QRIS resmi Maju Jaya Teknik tersedia di invoice PDF",
    aktif: true,
  });
  store.upsertPaymentDetails({
    rincian_pembayaran_id: "PAY-MANDIRI-CORP",
    nama_bank: "Bank Mandiri",
    nomor_rekening: "124-00-0987654-3",
    atas_nama: "PT Maju Jaya Teknik",
    va_number: "88908-0001-2026",
    aktif: true,
  });

  // 1. CV Berkah Sentosa — Kasus End-to-End Bagian 18!
  store.upsertCustomer({
    customer_id: "CUST-001",
    nama_resmi: "CV Berkah Sentosa",
    nama_panggilan_pic: "Pak Hendra",
    jabatan_pic: "Direktur Operasional",
    sapaan: "Bapak",
    tipe: "umkm",
    lama_pelanggan_bulan: 22,
    segmen: ["reguler"],
    kontak: {
      whatsapp: "+6281234567890",
      email: ["keuangan@berkahsentosa.co.id"],
      jam_terbaik: "09:00-11:00",
      bahasa: "id",
    },
    zona_waktu: "Asia/Jakarta",
    status_kontak: "aktif",
    catatan_pemilik: "Pelanggan baik, biasanya bayar maksimal 10 hari setelah jatuh tempo.",
    riwayat: {
      jumlah_invoice_12bln: 12,
      rata_rata_hari_telat: 6,
      pct_dibayar_tepat_waktu: 75,
      janji_bayar_diingkari: 0,
      telat_6_terakhir: 2,
    },
  });

  store.upsertInvoice({
    invoice_id: "INV-2026-0412",
    nomor: "INV-2026-0412",
    customer_id: "CUST-001",
    tanggal_terbit: "2026-10-19",
    jatuh_tempo: "2026-11-18",
    mata_uang: "IDR",
    total: 18_750_000,
    terbayar: 0,
    sisa: 18_750_000,
    status: "open",
    syarat: { termin: "NET 30", denda_keterlambatan: { aktif: false } },
    tautan_invoice: "https://invoice.majujayateknik.id/INV-2026-0412",
    rincian_pembayaran_id: "PAY-BCA-MAIN",
    collection_state: "awaiting_response",
    tahap_terakhir: "S2",
    terakhir_dihubungi: "2026-11-25T09:15:00+07:00",
  });

  // Riwayat pesan S1 & S2 CV Berkah Sentosa (Bagian 18 langkah 2)
  if (!store.getSentByIdempotencyKey("seed-cust001-s1")) {
    store.insertSentMessage({
      sent_id: "SENT-SEED-001",
      approval_id: "A-20261119-001",
      draft_id: "DRF-SEED-001",
      customer_id: "CUST-001",
      invoice_ids: ["INV-2026-0412"],
      tahap: "S1",
      kanal: "whatsapp",
      penerima: "+6281234567890",
      isi: "Selamat pagi, Pak Hendra 🙏 Pengingat invoice INV-2026-0412 sebesar Rp18.750.000.",
      content_hash: "seed-hash-001",
      idempotency_key: "seed-cust001-s1",
      status: "replied",
      sent_at: "2026-11-19T09:10:00+07:00",
      delivered_at: "2026-11-19T09:10:03+07:00",
      read_at: "2026-11-19T09:20:00+07:00",
      provider_message_id: "wamid.seed.001",
    });
  }
  store.upsertReply({
    reply_id: "REP-SEED-001",
    customer_id: "CUST-001",
    invoice_ids: ["INV-2026-0412"],
    kanal: "whatsapp",
    pengirim: "+6281234567890",
    diterima_pada: "2026-11-19T10:05:00+07:00",
    teks: "Baik, kami proses pembayarannya ya.",
    intent: "janji_bayar_tidak_spesifik",
    confidence: 0.86,
    ringkasan_tindakan: "Pembayaran sedang diproses oleh pelanggan.",
  });
  if (!store.getSentByIdempotencyKey("seed-cust001-s2")) {
    store.insertSentMessage({
      sent_id: "SENT-SEED-002",
      approval_id: "A-20261125-002",
      draft_id: "DRF-SEED-002",
      customer_id: "CUST-001",
      invoice_ids: ["INV-2026-0412"],
      tahap: "S2",
      kanal: "whatsapp",
      penerima: "+6281234567890",
      isi: "Selamat pagi, Pak Hendra. Menindaklanjuti pengingat sebelumnya untuk INV-2026-0412 Rp18.750.000.",
      content_hash: "seed-hash-002",
      idempotency_key: "seed-cust001-s2",
      status: "read",
      sent_at: "2026-11-25T09:15:00+07:00",
      delivered_at: "2026-11-25T09:15:04+07:00",
      read_at: "2026-11-25T10:00:00+07:00",
      provider_message_id: "wamid.seed.002",
    });
  }

  // 2. PT Nusantara Konstruksi Tbk — VIP Loyal + Korporasi + Nominal >= 25jt (butuh konfirmasi kedua PIN!)
  store.upsertCustomer({
    customer_id: "CUST-002",
    nama_resmi: "PT Nusantara Konstruksi Tbk",
    nama_panggilan_pic: "Sari Dewi",
    jabatan_pic: "AP Supervisor",
    sapaan: "Ibu",
    tipe: "korporasi",
    lama_pelanggan_bulan: 36,
    segmen: ["vip_loyal", "korporasi"],
    kontak: {
      whatsapp: "+6281398765432",
      email: ["ap@nusantarakonstruksi.co.id"],
      jam_terbaik: "09:00-12:00",
      bahasa: "id",
    },
    zona_waktu: "Asia/Jakarta",
    status_kontak: "aktif",
    catatan_pemilik: "Klien VIP lama, selalu sertakan nomor PO & faktur pajak.",
    riwayat: {
      jumlah_invoice_12bln: 24,
      rata_rata_hari_telat: 1,
      pct_dibayar_tepat_waktu: 96,
      janji_bayar_diingkari: 0,
      telat_6_terakhir: 0,
    },
  });
  store.upsertInvoice({
    invoice_id: "INV-2026-0435",
    nomor: "INV-2026-0435",
    customer_id: "CUST-002",
    tanggal_terbit: "2026-11-01",
    jatuh_tempo: "2026-12-01",
    mata_uang: "IDR",
    total: 32_500_000,
    terbayar: 0,
    sisa: 32_500_000,
    status: "open",
    nomor_po: "PO-NK-2026-881",
    faktur_pajak: "010.004-26.00018422",
    tautan_invoice: "https://invoice.majujayateknik.id/INV-2026-0435",
    rincian_pembayaran_id: "PAY-MANDIRI-CORP",
    collection_state: "none",
  });

  // 3. Toko Sinar Makmur — Konsolidasi 3 invoice (termasuk 1 di bawah ambang Rp100.000!) -> S1 risiko rendah (lolos batch)
  store.upsertCustomer({
    customer_id: "CUST-003",
    nama_resmi: "Toko Sinar Makmur",
    nama_panggilan_pic: "Budi",
    sapaan: "Bapak",
    tipe: "umkm",
    lama_pelanggan_bulan: 14,
    segmen: ["perorangan_umkm", "reguler"],
    kontak: {
      whatsapp: "+6281577788899",
      jam_terbaik: "08:30-11:30",
      bahasa: "id",
    },
    zona_waktu: "Asia/Jakarta",
    status_kontak: "aktif",
    riwayat: {
      jumlah_invoice_12bln: 10,
      rata_rata_hari_telat: 3,
      pct_dibayar_tepat_waktu: 85,
      janji_bayar_diingkari: 0,
      telat_6_terakhir: 1,
    },
  });
  store.upsertInvoice({
    invoice_id: "INV-2026-0428",
    nomor: "INV-2026-0428",
    customer_id: "CUST-003",
    tanggal_terbit: "2026-10-30",
    jatuh_tempo: "2026-11-29",
    mata_uang: "IDR",
    total: 3_200_000,
    terbayar: 0,
    sisa: 3_200_000,
    status: "open",
    rincian_pembayaran_id: "PAY-BCA-MAIN",
    collection_state: "none",
  });
  store.upsertInvoice({
    invoice_id: "INV-2026-0429",
    nomor: "INV-2026-0429",
    customer_id: "CUST-003",
    tanggal_terbit: "2026-10-31",
    jatuh_tempo: "2026-11-30",
    mata_uang: "IDR",
    total: 1_850_000,
    terbayar: 0,
    sisa: 1_850_000,
    status: "open",
    rincian_pembayaran_id: "PAY-BCA-MAIN",
    collection_state: "none",
  });
  store.upsertInvoice({
    invoice_id: "INV-2026-0430",
    nomor: "INV-2026-0430",
    customer_id: "CUST-003",
    tanggal_terbit: "2026-11-01",
    jatuh_tempo: "2026-12-01",
    mata_uang: "IDR",
    total: 85_000,
    terbayar: 0,
    sisa: 85_000,
    status: "open",
    rincian_pembayaran_id: "PAY-BCA-MAIN",
    collection_state: "none",
  });

  // 4. UD Jaya Abadi — Sering telat, bayar sebagian, tahap S2
  store.upsertCustomer({
    customer_id: "CUST-004",
    nama_resmi: "UD Jaya Abadi",
    nama_panggilan_pic: "Wati",
    sapaan: "Ibu",
    tipe: "umkm",
    lama_pelanggan_bulan: 18,
    segmen: ["sering_telat", "perorangan_umkm"],
    kontak: {
      whatsapp: "+6281766655544",
      email: ["admin@udjayaabadi.id"],
      jam_terbaik: "10:00-14:00",
      bahasa: "id",
    },
    zona_waktu: "Asia/Jakarta",
    status_kontak: "aktif",
    riwayat: {
      jumlah_invoice_12bln: 9,
      rata_rata_hari_telat: 11,
      pct_dibayar_tepat_waktu: 40,
      janji_bayar_diingkari: 1,
      telat_6_terakhir: 4,
    },
  });
  store.upsertInvoice({
    invoice_id: "INV-2026-0419",
    nomor: "INV-2026-0419",
    customer_id: "CUST-004",
    tanggal_terbit: "2026-10-25",
    jatuh_tempo: "2026-11-24",
    mata_uang: "IDR",
    total: 7_400_000,
    terbayar: 2_000_000,
    sisa: 5_400_000,
    status: "partially_paid",
    rincian_pembayaran_id: "PAY-BCA-MAIN",
    collection_state: "awaiting_response",
    tahap_terakhir: "S1",
    terakhir_dihubungi: "2026-11-25T10:00:00+07:00",
  });

  // 5. CV Prima Karya — Pelanggan baru, S1 risiko rendah (lolos batch)
  store.upsertCustomer({
    customer_id: "CUST-005",
    nama_resmi: "CV Prima Karya",
    nama_panggilan_pic: "Andi",
    sapaan: "Bapak/Ibu",
    tipe: "umkm",
    lama_pelanggan_bulan: 3,
    segmen: ["baru"],
    kontak: {
      whatsapp: "+6281911223344",
      email: ["finance@primakarya.id"],
      bahasa: "id",
    },
    zona_waktu: "Asia/Jakarta",
    status_kontak: "aktif",
    riwayat: {
      jumlah_invoice_12bln: 2,
      rata_rata_hari_telat: 2,
      pct_dibayar_tepat_waktu: 100,
      janji_bayar_diingkari: 0,
      telat_6_terakhir: 0,
    },
  });
  store.upsertInvoice({
    invoice_id: "INV-2026-0431",
    nomor: "INV-2026-0431",
    customer_id: "CUST-005",
    tanggal_terbit: "2026-10-31",
    jatuh_tempo: "2026-11-30",
    mata_uang: "IDR",
    total: 4_600_000,
    terbayar: 0,
    sisa: 4_600_000,
    status: "open",
    rincian_pembayaran_id: "PAY-BCA-MAIN",
    collection_state: "none",
  });

  // 6. PT Sinar Baja Mandiri — Risiko tinggi, H+31 -> S4 Email formal (review isi wajib)
  store.upsertCustomer({
    customer_id: "CUST-006",
    nama_resmi: "PT Sinar Baja Mandiri",
    nama_panggilan_pic: "Gunawan",
    jabatan_pic: "Manajer Keuangan",
    sapaan: "Bapak",
    tipe: "korporasi",
    lama_pelanggan_bulan: 20,
    segmen: ["risiko_tinggi", "korporasi"],
    kontak: {
      whatsapp: "+6281288899900",
      email: ["gunawan@sinarbaja.co.id"],
      bahasa: "id",
    },
    zona_waktu: "Asia/Jakarta",
    status_kontak: "aktif",
    riwayat: {
      jumlah_invoice_12bln: 8,
      rata_rata_hari_telat: 21,
      pct_dibayar_tepat_waktu: 25,
      janji_bayar_diingkari: 2,
      telat_6_terakhir: 5,
    },
  });
  store.upsertInvoice({
    invoice_id: "INV-2026-0388",
    nomor: "INV-2026-0388",
    customer_id: "CUST-006",
    tanggal_terbit: "2026-10-02",
    jatuh_tempo: "2026-11-01",
    mata_uang: "IDR",
    total: 14_200_000,
    terbayar: 0,
    sisa: 14_200_000,
    status: "open",
    rincian_pembayaran_id: "PAY-MANDIRI-CORP",
    collection_state: "awaiting_response",
    tahap_terakhir: "S3",
    terakhir_dihubungi: "2026-11-16T09:30:00+07:00",
  });

  // 7. PT Karya Abadi Logistik — H+48 -> S5 Eskalasi pemilik (tanpa pesan otomatis!)
  store.upsertCustomer({
    customer_id: "CUST-007",
    nama_resmi: "PT Karya Abadi Logistik",
    nama_panggilan_pic: "Darmo",
    sapaan: "Bapak",
    tipe: "korporasi",
    lama_pelanggan_bulan: 16,
    segmen: ["risiko_tinggi"],
    kontak: {
      whatsapp: "+6281211112222",
      email: ["finance@karyaabadi.co.id"],
      bahasa: "id",
    },
    zona_waktu: "Asia/Jakarta",
    status_kontak: "aktif",
    riwayat: {
      jumlah_invoice_12bln: 6,
      rata_rata_hari_telat: 30,
      pct_dibayar_tepat_waktu: 16,
      janji_bayar_diingkari: 2,
      telat_6_terakhir: 5,
    },
  });
  store.upsertInvoice({
    invoice_id: "INV-2026-0351",
    nomor: "INV-2026-0351",
    customer_id: "CUST-007",
    tanggal_terbit: "2026-09-15",
    jatuh_tempo: "2026-10-15",
    mata_uang: "IDR",
    total: 22_000_000,
    terbayar: 0,
    sisa: 22_000_000,
    status: "open",
    rincian_pembayaran_id: "PAY-MANDIRI-CORP",
    collection_state: "awaiting_response",
    tahap_terakhir: "S4",
    terakhir_dihubungi: "2026-11-15T10:00:00+07:00",
  });

  // 8. CV Karya Mandiri — Status disputed (dilewati PS-05)
  store.upsertCustomer({
    customer_id: "CUST-008",
    nama_resmi: "CV Karya Mandiri",
    nama_panggilan_pic: "Rina",
    sapaan: "Ibu",
    tipe: "umkm",
    lama_pelanggan_bulan: 11,
    segmen: ["bersengketa"],
    kontak: { whatsapp: "+6281344445555", bahasa: "id" },
    zona_waktu: "Asia/Jakarta",
    status_kontak: "aktif",
    riwayat: {
      jumlah_invoice_12bln: 5,
      rata_rata_hari_telat: 5,
      pct_dibayar_tepat_waktu: 80,
      janji_bayar_diingkari: 0,
    },
  });
  store.upsertInvoice({
    invoice_id: "INV-2026-0402",
    nomor: "INV-2026-0402",
    customer_id: "CUST-008",
    tanggal_terbit: "2026-10-11",
    jatuh_tempo: "2026-11-10",
    mata_uang: "IDR",
    total: 9_800_000,
    terbayar: 0,
    sisa: 9_800_000,
    status: "disputed",
    rincian_pembayaran_id: "PAY-BCA-MAIN",
    collection_state: "paused",
  });

  // 9. Bengkel Harapan — Opt-out (dilewati PS-06)
  store.upsertCustomer({
    customer_id: "CUST-009",
    nama_resmi: "Bengkel Harapan",
    nama_panggilan_pic: "Joko",
    sapaan: "Bapak",
    tipe: "perorangan",
    lama_pelanggan_bulan: 8,
    segmen: ["perorangan_umkm"],
    kontak: { whatsapp: "+6281655556666", bahasa: "id" },
    zona_waktu: "Asia/Jakarta",
    status_kontak: "opt_out",
    riwayat: {
      jumlah_invoice_12bln: 4,
      rata_rata_hari_telat: 9,
      pct_dibayar_tepat_waktu: 50,
      janji_bayar_diingkari: 0,
    },
  });
  store.upsertInvoice({
    invoice_id: "INV-2026-0405",
    nomor: "INV-2026-0405",
    customer_id: "CUST-009",
    tanggal_terbit: "2026-10-13",
    jatuh_tempo: "2026-11-12",
    mata_uang: "IDR",
    total: 2_900_000,
    terbayar: 0,
    sisa: 2_900_000,
    status: "open",
    rincian_pembayaran_id: "PAY-BCA-MAIN",
    collection_state: "paused",
  });

  // 10. Dinas PU Kota — Institusi Pemerintah, WITA (Asia/Makassar), S2
  store.upsertCustomer({
    customer_id: "CUST-010",
    nama_resmi: "Dinas Pekerjaan Umum Kota Makassar",
    nama_panggilan_pic: "Ratih",
    jabatan_pic: "Bendahara Pengeluaran",
    sapaan: "Ibu",
    tipe: "institusi_pemerintah",
    lama_pelanggan_bulan: 26,
    segmen: ["institusi_pemerintah"],
    kontak: {
      whatsapp: "+628114440099",
      email: ["keuangan@dpu-makassar.go.id"],
      jam_terbaik: "09:00-15:00",
      bahasa: "id",
    },
    zona_waktu: "Asia/Makassar",
    status_kontak: "aktif",
    riwayat: {
      jumlah_invoice_12bln: 6,
      rata_rata_hari_telat: 12,
      pct_dibayar_tepat_waktu: 67,
      janji_bayar_diingkari: 0,
      telat_6_terakhir: 2,
    },
  });
  store.upsertInvoice({
    invoice_id: "INV-2026-0420",
    nomor: "INV-2026-0420",
    customer_id: "CUST-010",
    tanggal_terbit: "2026-10-25",
    jatuh_tempo: "2026-11-24",
    mata_uang: "IDR",
    total: 16_500_000,
    terbayar: 0,
    sisa: 16_500_000,
    status: "open",
    rincian_pembayaran_id: "PAY-MANDIRI-CORP",
    collection_state: "awaiting_response",
    tahap_terakhir: "S1",
    terakhir_dihubungi: "2026-11-26T09:00:00+08:00",
  });

  // 11. CV Mandiri Sukses — Janji bayar jatuh tempo hari ini (2026-12-02)
  store.upsertCustomer({
    customer_id: "CUST-011",
    nama_resmi: "CV Mandiri Sukses",
    nama_panggilan_pic: "Taufik",
    sapaan: "Bapak",
    tipe: "umkm",
    lama_pelanggan_bulan: 15,
    segmen: ["reguler"],
    kontak: { whatsapp: "+628127770011", bahasa: "id" },
    zona_waktu: "Asia/Jakarta",
    status_kontak: "aktif",
    riwayat: {
      jumlah_invoice_12bln: 8,
      rata_rata_hari_telat: 4,
      pct_dibayar_tepat_waktu: 88,
      janji_bayar_diingkari: 0,
    },
  });
  store.upsertInvoice({
    invoice_id: "INV-2026-0422",
    nomor: "INV-2026-0422",
    customer_id: "CUST-011",
    tanggal_terbit: "2026-10-27",
    jatuh_tempo: "2026-11-26",
    mata_uang: "IDR",
    total: 6_300_000,
    terbayar: 0,
    sisa: 6_300_000,
    status: "open",
    rincian_pembayaran_id: "PAY-BCA-MAIN",
    collection_state: "promise_to_pay",
    tahap_terakhir: "S1",
    terakhir_dihubungi: "2026-11-27T09:00:00+07:00",
  });
  store.upsertPromise({
    promise_id: "PTP-20261127-001",
    customer_id: "CUST-011",
    invoice_ids: ["INV-2026-0422"],
    tanggal_janji: "2026-12-02",
    nominal_janji: 6_300_000,
    sumber_pesan_id: "REP-SEED-PTP-001",
    status: "aktif",
    dibuat_pada: "2026-11-27T11:20:00+07:00",
  });

  // Pembayaran lunas kemarin (2026-12-01) untuk laporan harian & metrik DSO/CEI
  store.upsertInvoice({
    invoice_id: "INV-2026-0415",
    nomor: "INV-2026-0415",
    customer_id: "CUST-002",
    tanggal_terbit: "2026-10-20",
    jatuh_tempo: "2026-11-20",
    mata_uang: "IDR",
    total: 24_000_000,
    terbayar: 24_000_000,
    sisa: 0,
    status: "paid",
    rincian_pembayaran_id: "PAY-MANDIRI-CORP",
    collection_state: "closed",
  });
  store.upsertPayment({
    payment_id: "PAYREC-20261201-001",
    invoice_id: "INV-2026-0415",
    customer_id: "CUST-002",
    tanggal: "2026-12-01",
    nominal: 24_000_000,
    mata_uang: "IDR",
    referensi: "TRF INV-2026-0415",
    nama_pengirim: "PT NUSANTARA KONSTRUKSI TBK",
    status_rekonsiliasi: "tercatat",
  });
  store.upsertPayment({
    payment_id: "PAYREC-20261201-002",
    customer_id: "CUST-004",
    invoice_id: "INV-2026-0419",
    tanggal: "2026-12-01",
    nominal: 2_000_000,
    mata_uang: "IDR",
    referensi: "CICILAN 1 INV-2026-0419",
    nama_pengirim: "WATI UD JAYA ABADI",
    status_rekonsiliasi: "tercatat",
  });

  // 1 flag terbuka untuk sengketa CV Karya Mandiri agar muncul di bagian "Perlu keputusan Anda"
  store.upsertFlag({
    flag_id: "FLG-SEED-001",
    dibuat_pada: "2026-11-15T14:00:00+07:00",
    prioritas: "tinggi",
    kategori: "sengketa",
    customer_id: "CUST-008",
    invoice_ids: ["INV-2026-0402"],
    ringkasan: "CV Karya Mandiri melaporkan ketidaksesuaian jumlah barang pada INV-2026-0402 (Rp9.800.000). Penagihan dibekukan.",
    usulan: [
      "Cocokkan surat jalan dengan bagian gudang",
      "Hubungi Ibu Rina untuk klarifikasi dan terbitkan nota kredit jika ada selisih",
    ],
    status: "terbuka",
  });
}
