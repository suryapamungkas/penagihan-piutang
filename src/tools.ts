import crypto from "node:crypto";
import type { AppDatabase, SentMessageRecord } from "./db.ts";
import {
  addCalendarDays,
  calculateDaysOverdue,
  computeContentHash,
  computeDataSnapshotHash,
  computeIdempotencyKey,
  diffDays,
  formatCurrency,
  formatDateID,
  formatDayDateID,
  getAgingBucket,
  getLocalDateParts,
  getNextSendWindowLabel,
  maskPiiInText,
  maskRecipient,
  runPreSendGate,
  scanDraftCompliance,
} from "./deterministic.ts";
import type {
  AgentMode,
  ApprovalRequest,
  AuditEvent,
  Channel,
  CollectionState,
  Customer,
  DailyReport,
  FollowupSchedule,
  HolidayEntry,
  Invoice,
  MessageDraft,
  OwnerFlag,
  OwnerPolicy,
  PaymentDetails,
  PaymentRecord,
  PreSendFailure,
  PromiseToPay,
  RiskLevel,
  Stage,
  WeeklyReport,
} from "./types.ts";

export interface ChannelDispatchResult {
  ok: boolean;
  provider_message_id?: string;
  timeout?: boolean;
  error?: string;
}

export type ChannelAdapter = (payload: {
  kanal: Channel;
  penerima: string;
  subjek?: string;
  isi: string;
  lampiran?: string[];
  idempotency_key: string;
}) => ChannelDispatchResult;

export interface AgentToolsOptions {
  nowProvider?: () => Date;
  channelAdapter?: ChannelAdapter;
  ownerPin?: string;
}

export interface SendMessageOutcome {
  sent: boolean;
  queued?: boolean;
  idempotent_replay?: boolean;
  sent_record?: SentMessageRecord;
  failed_gates?: PreSendFailure[];
  error?: string;
}

function defaultMockChannelAdapter(payload: {
  kanal: Channel;
  penerima: string;
  idempotency_key: string;
}): ChannelDispatchResult {
  const prefix = payload.kanal === "whatsapp" ? "wamid.mock" : "mail.mock";
  return {
    ok: true,
    provider_message_id: `${prefix}.${payload.idempotency_key.slice(0, 12)}`,
  };
}

function shortId(prefix: string): string {
  return `${prefix}-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
}

export class AgentTools {
  public readonly db: AppDatabase;
  public readonly policy: OwnerPolicy;
  private nowProvider: () => Date;
  private channelAdapter: ChannelAdapter;
  private ownerPin: string;
  private approvalCounter = 0;

  constructor(db: AppDatabase, policy: OwnerPolicy, options: AgentToolsOptions = {}) {
    this.db = db;
    this.policy = policy;
    this.nowProvider = options.nowProvider ?? (() => new Date());
    this.channelAdapter = options.channelAdapter ?? defaultMockChannelAdapter;
    this.ownerPin = options.ownerPin ?? process.env.OWNER_APPROVAL_PIN ?? "2026";
  }

  now(): Date {
    return this.nowProvider();
  }

  setNowProvider(fn: () => Date): void {
    this.nowProvider = fn;
  }

  setChannelAdapter(adapter: ChannelAdapter): void {
    this.channelAdapter = adapter;
  }

  // ==================== T0: READ TOOLS ====================

  list_invoices(filter?: { customer_id?: string; status?: string[]; collection_state?: string[] }): Invoice[] {
    return this.db.listInvoices(filter);
  }

  get_invoice(invoice_id: string): Invoice | undefined {
    return this.db.getInvoice(invoice_id);
  }

  get_customer(customer_id: string): Customer | undefined {
    return this.db.getCustomer(customer_id);
  }

  get_payment_history(customer_id: string, months = 12): PaymentRecord[] {
    const cutoff = addCalendarDays(this.now().toISOString().slice(0, 10), -months * 30);
    return this.db.listPayments(customer_id).filter((p) => p.tanggal >= cutoff);
  }

  get_message_history(customer_id: string, limit = 10): SentMessageRecord[] {
    return this.db.listSentMessages(customer_id, limit);
  }

  get_payment_details(rincian_pembayaran_id: string): PaymentDetails | undefined {
    return this.db.getPaymentDetails(rincian_pembayaran_id);
  }

  get_holiday_calendar(year?: number): HolidayEntry[] {
    return this.db.listHolidays(year);
  }

  get_owner_policy(): OwnerPolicy {
    return this.policy;
  }

  // ==================== T1: INTERNAL WRITE TOOLS ====================

  log_event(input: Omit<AuditEvent, "event_id" | "waktu"> & { event_id?: string; waktu?: string }): AuditEvent {
    const event: AuditEvent = {
      event_id: input.event_id ?? shortId("EVT"),
      waktu: input.waktu ?? this.now().toISOString(),
      aktor: input.aktor,
      jenis: input.jenis,
      entitas: input.entitas,
      ringkasan: this.policy.kepatuhan.masking_pii_di_log ? maskPiiInText(input.ringkasan) : input.ringkasan,
      rujukan_aturan: input.rujukan_aturan,
      detail_termasking: input.detail_termasking,
    };
    this.db.appendAuditEvent(event);
    return event;
  }

  create_draft(payload: {
    customer_id: string;
    invoice_ids: string[];
    tahap: Stage;
    kanal: Channel;
    penerima: string;
    subjek?: string;
    isi: string;
    lampiran?: string[];
    alasan_draft: string;
    risiko: RiskLevel;
    skor_prioritas: number;
    jenis_pesan?: "penagihan" | "balasan";
    sumber_balasan_id?: string;
  }): { ok: boolean; draft?: MessageDraft; pelanggaran?: string[] } {
    const customer = this.db.getCustomer(payload.customer_id);
    if (!customer) {
      return { ok: false, pelanggaran: [`Pelanggan ${payload.customer_id} tidak ditemukan`] };
    }
    const invoices = payload.invoice_ids
      .map((id) => this.db.getInvoice(id))
      .filter((x): x is Invoice => Boolean(x));

    const pd = invoices[0] ? this.db.getPaymentDetails(invoices[0].rincian_pembayaran_id) : undefined;
    const compliance = scanDraftCompliance({
      draft: payload,
      customer,
      invoices,
      paymentDetails: pd,
      allCustomers: this.db.listCustomers(),
      policy: this.policy,
    });

    if (!compliance.lolos) {
      this.log_event({
        aktor: "agent",
        jenis: "draft_rejected_compliance",
        entitas: { tipe: "customer", id: customer.customer_id },
        ringkasan: `Draf ditolak oleh pemeriksaan kepatuhan: ${compliance.pelanggaran.join("; ")}`,
        rujukan_aturan: ["HR-03", "HR-04", "HR-05", "HR-08", "PS-11"],
      });
      return { ok: false, pelanggaran: compliance.pelanggaran };
    }

    const now = this.now();
    const content_hash = computeContentHash({
      kanal: payload.kanal,
      penerima: payload.penerima,
      subjek: payload.subjek,
      isi: payload.isi,
      lampiran: payload.lampiran,
    });
    const data_snapshot_hash = computeDataSnapshotHash(invoices);
    const holidays = this.db.listHolidays(now.getUTCFullYear());
    const jendela_kirim_label = getNextSendWindowLabel(now, customer, holidays, this.policy);

    const draft: MessageDraft = {
      draft_id: shortId("DRF"),
      customer_id: payload.customer_id,
      invoice_ids: payload.invoice_ids,
      tahap: payload.tahap,
      kanal: payload.kanal,
      penerima: payload.penerima,
      subjek: payload.subjek,
      isi: payload.isi,
      lampiran: payload.lampiran,
      content_hash,
      alasan_draft: payload.alasan_draft,
      risiko: payload.risiko,
      skor_prioritas: payload.skor_prioritas,
      status: "draft",
      dibuat_pada: now.toISOString(),
      data_snapshot_hash,
      jenis_pesan: payload.jenis_pesan ?? "penagihan",
      sumber_balasan_id: payload.sumber_balasan_id,
      jendela_kirim_label,
      retry_count: 0,
      reminder_count: 0,
    };

    this.db.upsertDraft(draft);
    this.log_event({
      aktor: "agent",
      jenis: "draft_created",
      entitas: { tipe: "draft", id: draft.draft_id },
      ringkasan: `Draf ${draft.tahap} dibuat untuk ${customer.nama_resmi} (${payload.invoice_ids.join(", ")}) via ${draft.kanal} ke ${maskRecipient(draft.kanal, draft.penerima)}`,
      rujukan_aturan: ["HR-01", "HR-02", "HR-11"],
      detail_termasking: {
        content_hash_prefix: draft.content_hash.slice(0, 12),
        risiko: draft.risiko,
        skor_prioritas: draft.skor_prioritas,
      },
    });

    return { ok: true, draft };
  }

  create_approval_request(draft_id: string): { ok: boolean; approval?: ApprovalRequest; alasan?: string } {
    const mode = this.db.getMode(this.policy.agent.mode);
    if (mode === "shadow") {
      this.log_event({
        aktor: "system",
        jenis: "shadow_mode_skip_approval",
        entitas: { tipe: "draft", id: draft_id },
        ringkasan: "Mode shadow aktif: draf disimpan untuk evaluasi tanpa dikirim ke antrian persetujuan",
        rujukan_aturan: ["HR-01"],
      });
      return { ok: false, alasan: "Mode shadow: tidak mengajukan kartu persetujuan ke pemilik" };
    }

    const draft = this.db.getDraft(draft_id);
    if (!draft) return { ok: false, alasan: "Draf tidak ditemukan" };

    const invoices = draft.invoice_ids
      .map((id) => this.db.getInvoice(id))
      .filter((x): x is Invoice => Boolean(x));
    const totalSisa = invoices.reduce((sum, inv) => sum + (inv.total - inv.terbayar), 0);

    const now = this.now();
    const ttlMs = this.policy.persetujuan.ttl_jam * 3_600_000;
    const kedaluwarsa = new Date(now.getTime() + ttlMs).toISOString();

    const dateTag = getLocalDateParts(now, this.policy.agent.zona_waktu_default).dateStr.replace(/-/g, "");
    this.approvalCounter += 1;
    const seq = String(this.db.listApprovals().length + this.approvalCounter).padStart(3, "0");
    const approval_id = `A-${dateTag}-${seq}`;

    const approval: ApprovalRequest = {
      approval_id,
      draft_id: draft.draft_id,
      content_hash: draft.content_hash,
      diajukan_pada: now.toISOString(),
      kedaluwarsa_pada: kedaluwarsa,
      perlu_konfirmasi_kedua: totalSisa >= this.policy.kebijakan_penagihan.ambang_persetujuan_kuat,
    };

    draft.status = "pending_approval";
    this.db.upsertDraft(draft);
    this.db.upsertApproval(approval);

    for (const inv of invoices) {
      if (draft.jenis_pesan !== "balasan" && inv.collection_state !== "pending_verification") {
        this.update_collection_state(inv.invoice_id, "awaiting_approval", `Menunggu persetujuan ${approval_id}`);
      }
    }

    this.log_event({
      aktor: "agent",
      jenis: "approval_requested",
      entitas: { tipe: "approval", id: approval_id },
      ringkasan: `Kartu persetujuan ${approval_id} diajukan untuk draf ${draft.draft_id} (kedaluwarsa ${kedaluwarsa})`,
      rujukan_aturan: ["HR-01", "HR-11"],
      detail_termasking: {
        draft_id: draft.draft_id,
        perlu_konfirmasi_kedua: approval.perlu_konfirmasi_kedua,
      },
    });

    return { ok: true, approval };
  }

  update_collection_state(invoice_id: string, state: CollectionState, alasan: string): Invoice | undefined {
    const inv = this.db.getInvoice(invoice_id);
    if (!inv) return undefined;
    const prev = inv.collection_state;
    inv.collection_state = state;
    this.db.upsertInvoice(inv);
    this.log_event({
      aktor: "agent",
      jenis: "collection_state_updated",
      entitas: { tipe: "invoice", id: invoice_id },
      ringkasan: `${inv.nomor}: collection_state ${prev} -> ${state}. Alasan: ${alasan}`,
      rujukan_aturan: ["HR-11"],
    });
    return inv;
  }

  record_promise_to_pay(payload: {
    customer_id: string;
    invoice_ids: string[];
    tanggal_janji: string | null;
    jendela_perkiraan?: { dari: string; sampai: string };
    nominal_janji?: number;
    sumber_pesan_id: string;
  }): PromiseToPay {
    const ptp: PromiseToPay = {
      promise_id: shortId("PTP"),
      customer_id: payload.customer_id,
      invoice_ids: payload.invoice_ids,
      tanggal_janji: payload.tanggal_janji,
      jendela_perkiraan: payload.jendela_perkiraan,
      nominal_janji: payload.nominal_janji,
      sumber_pesan_id: payload.sumber_pesan_id,
      status: "aktif",
      dibuat_pada: this.now().toISOString(),
    };
    this.db.upsertPromise(ptp);

    for (const invId of payload.invoice_ids) {
      this.update_collection_state(
        invId,
        "promise_to_pay",
        payload.tanggal_janji
          ? `Janji bayar pada ${payload.tanggal_janji}`
          : `Janji bayar perkiraan ${payload.jendela_perkiraan?.dari} s.d. ${payload.jendela_perkiraan?.sampai}`
      );
      if (payload.tanggal_janji) {
        const checkDate = addCalendarDays(
          payload.tanggal_janji,
          this.policy.kebijakan_penagihan.janji_bayar_grace_hari
        );
        this.schedule_followup(invId, checkDate, `Verifikasi janji bayar ${ptp.promise_id}`);
      }
    }

    this.log_event({
      aktor: "agent",
      jenis: "promise_to_pay_recorded",
      entitas: { tipe: "promise", id: ptp.promise_id },
      ringkasan: `Janji bayar dicatat untuk ${payload.invoice_ids.join(", ")} (tanggal: ${payload.tanggal_janji ?? "belum spesifik"})`,
      rujukan_aturan: ["HR-11"],
    });

    return ptp;
  }

  schedule_followup(invoice_id: string, tanggal: string, tujuan: string): FollowupSchedule | undefined {
    const inv = this.db.getInvoice(invoice_id);
    if (!inv) return undefined;
    const item: FollowupSchedule = {
      followup_id: shortId("FUP"),
      invoice_id,
      customer_id: inv.customer_id,
      tanggal,
      tujuan,
      status: "terjadwal",
    };
    this.db.upsertFollowup(item);
    this.log_event({
      aktor: "agent",
      jenis: "followup_scheduled",
      entitas: { tipe: "followup", id: item.followup_id },
      ringkasan: `Tindak lanjut dijadwalkan untuk ${inv.nomor} pada ${tanggal}: ${tujuan}`,
      rujukan_aturan: ["HR-11"],
    });
    return item;
  }

  flag_for_owner(
    prioritas: "rendah" | "sedang" | "tinggi",
    ringkasan: string,
    usulan: string[],
    meta?: { kategori?: string; customer_id?: string; invoice_ids?: string[] }
  ): OwnerFlag {
    const flag: OwnerFlag = {
      flag_id: shortId("FLG"),
      dibuat_pada: this.now().toISOString(),
      prioritas,
      kategori: meta?.kategori ?? "keputusan_pemilik",
      customer_id: meta?.customer_id,
      invoice_ids: meta?.invoice_ids,
      ringkasan,
      usulan,
      status: "terbuka",
    };
    this.db.upsertFlag(flag);
    this.log_event({
      aktor: "agent",
      jenis: "flagged_for_owner",
      entitas: { tipe: "flag", id: flag.flag_id },
      ringkasan: `[${prioritas.toUpperCase()}] ${ringkasan}`,
      rujukan_aturan: ["HR-12", "HR-11"],
    });
    return flag;
  }

  // ==================== T3: FORBIDDEN ACTION GUARD ====================

  rejectForbiddenT3Action(
    action: "diskon" | "write_off" | "cicilan" | "hentikan_layanan" | "somasi" | "tandai_lunas",
    context: { customer_id?: string; invoice_ids?: string[]; ringkasan: string; usulan: string[] }
  ): { allowed: false; flag: OwnerFlag; pesan: string } {
    const flag = this.flag_for_owner("tinggi", `Tindakan Tier T3 (${action}) memerlukan keputusan pemilik: ${context.ringkasan}`, context.usulan, {
      kategori: `t3_${action}`,
      customer_id: context.customer_id,
      invoice_ids: context.invoice_ids,
    });
    this.log_event({
      aktor: "system",
      jenis: "t3_action_blocked",
      entitas: { tipe: "flag", id: flag.flag_id },
      ringkasan: `Tindakan terlarang Tier T3 "${action}" diblokir dan dialihkan ke flag_for_owner`,
      rujukan_aturan: ["HR-04", "HR-12"],
    });
    return {
      allowed: false,
      flag,
      pesan: `Agen tidak berwenang mengeksekusi "${action}" (Tier T3). Usulan telah dikirim ke pemilik (${flag.flag_id}).`,
    };
  }

  // ==================== T2: SINGLE-PATH OUTBOUND send_message ====================

  send_message(approval_id: string, content_hash: string, idempotency_key: string): SendMessageOutcome {
    const now = this.now();
    const approval = this.db.getApproval(approval_id);
    const draft = approval ? this.db.getDraft(approval.draft_id) : undefined;

    if (!approval || !draft) {
      const fail: PreSendFailure = { kode: "PS-01", pesan: "Approval atau draf tidak ditemukan (HR-01)" };
      this.log_event({
        aktor: "system",
        jenis: "send_blocked_pre_send",
        entitas: { tipe: "approval", id: approval_id },
        ringkasan: `Pengiriman ditolak: ${fail.kode} — ${fail.pesan}`,
        rujukan_aturan: ["HR-01", "HR-06", "PS-01"],
      });
      return { sent: false, failed_gates: [fail], error: fail.pesan };
    }

    const customer = this.db.getCustomer(draft.customer_id);
    const invoices = draft.invoice_ids
      .map((id) => this.db.getInvoice(id))
      .filter((x): x is Invoice => Boolean(x));
    const paymentDetails = invoices[0]
      ? this.db.getPaymentDetails(invoices[0].rincian_pembayaran_id)
      : undefined;
    const existingByIdempotency = this.db.getSentByIdempotencyKey(idempotency_key);

    const gate = runPreSendGate({
      draft,
      approval,
      providedContentHash: content_hash,
      idempotencyKey: idempotency_key,
      customer,
      invoices,
      paymentDetails,
      promises: this.db.listPromises({ customer_id: draft.customer_id }),
      sentMessages: this.db.listSentMessages(draft.customer_id, 200),
      existingByIdempotency,
      allCustomers: this.db.listCustomers(),
      holidays: this.db.listHolidays(now.getUTCFullYear()),
      policy: this.policy,
      mode: this.db.getMode(this.policy.agent.mode),
      killSwitchActive: this.db.isKillSwitchActive(),
      channelQuotaOk: this.db.isChannelQuotaAvailable(),
      now,
    });

    if (!gate.lolos) {
      const codes = gate.gagal.map((f) => f.kode);

      // PS-09 Idempotensi: jangan kirim ulang jika sudah terkirim sebelumnya (T-15)
      if (codes.includes("PS-09") && existingByIdempotency) {
        this.log_event({
          aktor: "system",
          jenis: "send_deduplicated_idempotency",
          entitas: { tipe: "draft", id: draft.draft_id },
          ringkasan: `Pesan duplikat dicegah oleh PS-09 (idempotency_key sudah dipakai ${existingByIdempotency.sent_id})`,
          rujukan_aturan: ["PS-09", "HR-06"],
        });
        return {
          sent: false,
          idempotent_replay: true,
          sent_record: existingByIdempotency,
          failed_gates: gate.gagal,
        };
      }

      // PS-07 Di luar jendela kirim (Minggu / libur / luar jam): tahan & antrekan ke jendela berikutnya (T-07)
      if (codes.length === 1 && codes[0] === "PS-07" && customer) {
        const nextLabel = getNextSendWindowLabel(now, customer, this.db.listHolidays(now.getUTCFullYear()), this.policy);
        draft.status = "approved";
        draft.scheduled_for = nextLabel;
        this.db.upsertDraft(draft);
        this.log_event({
          aktor: "system",
          jenis: "send_deferred_outside_window",
          entitas: { tipe: "draft", id: draft.draft_id },
          ringkasan: `Pengiriman ditahan (PS-07): ${gate.gagal[0].pesan}. ${nextLabel}`,
          rujukan_aturan: ["HR-06", "PS-07"],
        });
        return { sent: false, queued: true, failed_gates: gate.gagal };
      }

      // PS-03 / PS-04 Data invoice berubah / sudah bayar sebelum kirim -> batalkan & beri tahu pemilik (T-03)
      if (codes.includes("PS-03") || codes.includes("PS-04") || codes.includes("PS-05") || codes.includes("PS-06")) {
        draft.status = "cancelled";
        draft.failure_reason = gate.gagal.map((g) => `${g.kode}: ${g.pesan}`).join("; ");
        this.db.upsertDraft(draft);
        this.flag_for_owner(
          "sedang",
          `Pengiriman draf ${draft.draft_id} (${customer?.nama_resmi ?? draft.customer_id}) dibatalkan otomatis saat pemeriksaan pra-kirim: ${draft.failure_reason}`,
          ["Tinjau status invoice/pembayaran terbaru", "Buat ulang draf hanya jika masih ada sisa tagihan"],
          { kategori: "pre_send_cancelled", customer_id: draft.customer_id, invoice_ids: draft.invoice_ids }
        );
      } else if (!codes.includes("PS-12")) {
        draft.status = "cancelled";
        draft.failure_reason = gate.gagal.map((g) => `${g.kode}: ${g.pesan}`).join("; ");
        this.db.upsertDraft(draft);
      }

      this.log_event({
        aktor: "system",
        jenis: "send_blocked_pre_send",
        entitas: { tipe: "draft", id: draft.draft_id },
        ringkasan: `Pengiriman dibatalkan oleh gerbang pra-kirim (${codes.join(", ")}): ${gate.gagal.map((g) => g.pesan).join("; ")}`,
        rujukan_aturan: ["HR-06", ...codes],
      });

      return { sent: false, failed_gates: gate.gagal, error: gate.gagal.map((g) => `${g.kode}: ${g.pesan}`).join("; ") };
    }

    // Semua PS-01..PS-12 LOLOS -> transisi sending + kirim via adapter tunggal (coba ulang maks 2x pada gagal non-timeout)
    draft.status = "sending";
    this.db.upsertDraft(draft);

    let dispatchResult: ChannelDispatchResult = { ok: false, error: "Belum dicoba" };
    const maxAttempts = 3; // 1 + maks 2 retry (Bagian 16)
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      dispatchResult = this.channelAdapter({
        kanal: draft.kanal,
        penerima: draft.penerima,
        subjek: draft.subjek,
        isi: draft.isi,
        lampiran: draft.lampiran,
        idempotency_key,
      });

      if (dispatchResult.ok) break;

      // Bagian 16: Jika timeout / status tidak jelas -> JANGAN kirim ulang membabi buta!
      if (dispatchResult.timeout) {
        draft.status = "failed";
        draft.retry_count = attempt;
        draft.failure_reason = "Timeout kanal: status tidak jelas, perlu verifikasi status kanal sebelum kirim ulang (idempotensi)";
        this.db.upsertDraft(draft);
        this.flag_for_owner(
          "tinggi",
          `Pengiriman ${draft.draft_id} mengalami timeout kanal. Tidak dikirim ulang otomatis demi mencegah pesan ganda.`,
          ["Verifikasi status di dasbor penyedia WhatsApp/Email", "Kirim ulang hanya jika dipastikan belum terkirim"],
          { kategori: "delivery_timeout", customer_id: draft.customer_id, invoice_ids: draft.invoice_ids }
        );
        this.log_event({
          aktor: "system",
          jenis: "send_timeout_halted",
          entitas: { tipe: "draft", id: draft.draft_id },
          ringkasan: `Timeout kanal pada pengiriman ${draft.draft_id}; dihentikan untuk verifikasi idempotensi`,
          rujukan_aturan: ["PS-09", "HR-11"],
        });
        return { sent: false, error: draft.failure_reason };
      }
      draft.retry_count = attempt;
    }

    if (!dispatchResult.ok) {
      draft.status = "failed";
      draft.failure_reason = dispatchResult.error ?? "Gagal mengirim melalui API kanal setelah 2x coba ulang";
      this.db.upsertDraft(draft);
      this.flag_for_owner(
        "sedang",
        `Pengiriman draf ${draft.draft_id} via ${draft.kanal} gagal setelah percobaan ulang: ${draft.failure_reason}. Kanal tidak dialihkan otomatis.`,
        ["Periksa validitas nomor/email pelanggan", "Setujui draf baru pada kanal alternatif bila diperlukan"],
        { kategori: "delivery_failed", customer_id: draft.customer_id, invoice_ids: draft.invoice_ids }
      );
      this.log_event({
        aktor: "system",
        jenis: "send_failed",
        entitas: { tipe: "draft", id: draft.draft_id },
        ringkasan: `Gagal kirim draf ${draft.draft_id}: ${draft.failure_reason}`,
        rujukan_aturan: ["HR-11"],
      });
      return { sent: false, error: draft.failure_reason };
    }

    const sentAt = now.toISOString();
    const sentRecord: SentMessageRecord = {
      sent_id: shortId("SENT"),
      approval_id: approval.approval_id,
      draft_id: draft.draft_id,
      customer_id: draft.customer_id,
      invoice_ids: draft.invoice_ids,
      tahap: draft.tahap,
      kanal: draft.kanal,
      penerima: draft.penerima,
      subjek: draft.subjek,
      isi: draft.isi,
      content_hash: draft.content_hash,
      idempotency_key,
      status: "delivered",
      sent_at: sentAt,
      delivered_at: sentAt,
      provider_message_id: dispatchResult.provider_message_id ?? shortId("PROV"),
    };

    this.db.insertSentMessage(sentRecord);
    draft.status = "delivered";
    this.db.upsertDraft(draft);

    for (const inv of invoices) {
      if (draft.jenis_pesan !== "balasan") {
        inv.tahap_terakhir = draft.tahap;
        inv.terakhir_dihubungi = sentAt;
        inv.collection_state = "awaiting_response";
        this.db.upsertInvoice(inv);
      }
    }

    this.log_event({
      aktor: "system",
      jenis: "message_sent",
      entitas: { tipe: "sent_message", id: sentRecord.sent_id },
      ringkasan: `Pesan ${draft.tahap} terkirim & delivered ke ${customer?.nama_resmi ?? draft.customer_id} (${maskRecipient(draft.kanal, draft.penerima)}) melalui persetujuan ${approval.approval_id}`,
      rujukan_aturan: [
        "HR-01",
        "HR-02",
        "HR-06",
        "HR-11",
        "PS-01",
        "PS-02",
        "PS-03",
        "PS-04",
        "PS-05",
        "PS-06",
        "PS-07",
        "PS-08",
        "PS-09",
        "PS-10",
        "PS-11",
        "PS-12",
      ],
      detail_termasking: {
        draft_id: draft.draft_id,
        approval_id: approval.approval_id,
        content_hash_prefix: draft.content_hash.slice(0, 12),
        provider_message_id: sentRecord.provider_message_id,
      },
    });

    return { sent: true, sent_record: sentRecord };
  }

  // ==================== OWNER APPROVAL & COMMANDS (Bagian 9) ====================

  private isVerifiedOwner(ownerId: string): boolean {
    return this.policy.usaha.pemilik.identitas_terverifikasi.includes(ownerId);
  }

  approveDraft(
    approval_id: string,
    ownerId: string,
    options?: { pin?: string; metode?: "individual" | "batch"; autoSend?: boolean }
  ): { ok: boolean; error?: string; approval?: ApprovalRequest; send_outcome?: SendMessageOutcome } {
    if (!this.isVerifiedOwner(ownerId)) {
      return { ok: false, error: "Identitas pemilik tidak terdaftar di allowlist persetujuan (Bagian 9.1)" };
    }
    const approval = this.db.getApproval(approval_id);
    if (!approval) return { ok: false, error: `Persetujuan ${approval_id} tidak ditemukan` };
    const draft = this.db.getDraft(approval.draft_id);
    if (!draft) return { ok: false, error: `Draf ${approval.draft_id} tidak ditemukan` };

    if (draft.status !== "pending_approval") {
      return { ok: false, error: `Draf tidak dalam status pending_approval (saat ini: ${draft.status})` };
    }

    const now = this.now();
    if (now.getTime() > Date.parse(approval.kedaluwarsa_pada)) {
      draft.status = "expired";
      this.db.upsertDraft(draft);
      return { ok: false, error: "Persetujuan sudah kedaluwarsa (TTL terlewati). Buat ulang draf terlebih dahulu." };
    }

    // Validasi aturan persetujuan massal (Bagian 9.4 & T-22)
    if (options?.metode === "batch") {
      const stageAllowed = this.policy.persetujuan.batch_hanya_untuk.includes(draft.tahap);
      const riskAllowed = this.policy.persetujuan.batch_hanya_risiko.includes(draft.risiko);
      if (!stageAllowed || !riskAllowed || approval.perlu_konfirmasi_kedua) {
        return {
          ok: false,
          error: `Draf ${draft.draft_id} (${draft.tahap}, risiko ${draft.risiko}) tidak memenuhi syarat persetujuan massal (hanya S1–S2 risiko rendah di bawah ambang persetujuan kuat)`,
        };
      }
    }

    // Konfirmasi kedua (PIN/OTP) untuk nominal >= ambang_persetujuan_kuat (Bagian 9.1)
    if (approval.perlu_konfirmasi_kedua) {
      if (!options?.pin || options.pin !== this.ownerPin) {
        return {
          ok: false,
          error: "Pesan bernilai tinggi (≥ ambang persetujuan kuat) memerlukan PIN konfirmasi kedua yang valid.",
        };
      }
      approval.konfirmasi_kedua_terverifikasi = true;
    }

    // Pastikan hash isi belum berubah
    const currentHash = computeContentHash({
      kanal: draft.kanal,
      penerima: draft.penerima,
      subjek: draft.subjek,
      isi: draft.isi,
      lampiran: draft.lampiran,
    });
    if (currentHash !== approval.content_hash) {
      return { ok: false, error: "Hash isi draf berubah; wajib pengajuan ulang persetujuan (HR-02)" };
    }

    approval.keputusan = "setuju";
    approval.diputuskan_oleh = ownerId;
    approval.diputuskan_pada = now.toISOString();
    approval.metode = options?.metode ?? "individual";
    this.db.upsertApproval(approval);

    draft.status = "approved";
    this.db.upsertDraft(draft);

    this.log_event({
      aktor: "owner",
      jenis: "approval_granted",
      entitas: { tipe: "approval", id: approval.approval_id },
      ringkasan: `Pemilik (${ownerId}) menyetujui ${approval.approval_id} (${approval.metode}) untuk draf ${draft.draft_id}`,
      rujukan_aturan: ["HR-01", "HR-02", "HR-11"],
    });

    if (options?.autoSend === false) {
      return { ok: true, approval };
    }

    const customer = this.db.getCustomer(draft.customer_id);
    const localDate = getLocalDateParts(now, customer?.zona_waktu ?? this.policy.agent.zona_waktu_default).dateStr;
    const idempotencyKey = computeIdempotencyKey(draft.customer_id, draft.invoice_ids, draft.tahap, localDate);
    const send_outcome = this.send_message(approval.approval_id, approval.content_hash, idempotencyKey);
    return { ok: true, approval, send_outcome };
  }

  approveBatchS1S2(
    ownerId: string,
    explicitApprovalIds?: string[]
  ): {
    ok: boolean;
    error?: string;
    approved: string[];
    rejected_for_batch: Array<{ approval_id: string; alasan: string }>;
    outcomes: Array<{ approval_id: string; outcome?: SendMessageOutcome }>;
  } {
    if (!this.isVerifiedOwner(ownerId)) {
      return { ok: false, error: "Identitas pemilik tidak terverifikasi", approved: [], rejected_for_batch: [], outcomes: [] };
    }

    const allPendingApprovals = this.db.listApprovals().filter((a) => {
      if (a.keputusan) return false;
      const d = this.db.getDraft(a.draft_id);
      return d?.status === "pending_approval";
    });

    const targets = explicitApprovalIds
      ? explicitApprovalIds
          .map((id) => this.db.getApproval(id))
          .filter((a): a is ApprovalRequest => Boolean(a))
      : allPendingApprovals;

    // Jika pemilik secara eksplisit memasukkan draf S3/S4/risiko tinggi ke batch -> TOLAK seluruh batch (T-22)
    if (explicitApprovalIds && explicitApprovalIds.length > 0) {
      const invalidItems: Array<{ approval_id: string; alasan: string }> = [];
      for (const a of targets) {
        const d = this.db.getDraft(a.draft_id);
        if (!d) continue;
        const okStage = this.policy.persetujuan.batch_hanya_untuk.includes(d.tahap);
        const okRisk = this.policy.persetujuan.batch_hanya_risiko.includes(d.risiko);
        if (!okStage || !okRisk || a.perlu_konfirmasi_kedua) {
          invalidItems.push({
            approval_id: a.approval_id,
            alasan: `Tahap ${d.tahap} / risiko ${d.risiko} / butuh konfirmasi kedua tidak boleh disetujui massal`,
          });
        }
      }
      if (invalidItems.length > 0) {
        this.log_event({
          aktor: "system",
          jenis: "batch_approval_rejected",
          entitas: { tipe: "approval", id: invalidItems[0].approval_id },
          ringkasan: `Persetujuan massal ditolak karena memuat draf di luar S1–S2 risiko rendah (${invalidItems.map((i) => i.approval_id).join(", ")})`,
          rujukan_aturan: ["HR-01"],
        });
        return {
          ok: false,
          error: "Persetujuan massal ditolak: hanya draf S1–S2 berisiko rendah (di bawah ambang persetujuan kuat) yang diizinkan (Bagian 9.4).",
          approved: [],
          rejected_for_batch: invalidItems,
          outcomes: [],
        };
      }
    }

    const approved: string[] = [];
    const rejected_for_batch: Array<{ approval_id: string; alasan: string }> = [];
    const outcomes: Array<{ approval_id: string; outcome?: SendMessageOutcome }> = [];

    for (const a of targets) {
      const d = this.db.getDraft(a.draft_id);
      if (!d) continue;
      const okStage = this.policy.persetujuan.batch_hanya_untuk.includes(d.tahap);
      const okRisk = this.policy.persetujuan.batch_hanya_risiko.includes(d.risiko);
      if (!okStage || !okRisk || a.perlu_konfirmasi_kedua) {
        rejected_for_batch.push({
          approval_id: a.approval_id,
          alasan: `${d.tahap} (${d.risiko}) memerlukan persetujuan individual`,
        });
        continue;
      }
      const res = this.approveDraft(a.approval_id, ownerId, { metode: "batch" });
      if (res.ok) {
        approved.push(a.approval_id);
        outcomes.push({ approval_id: a.approval_id, outcome: res.send_outcome });
      }
    }

    return { ok: true, approved, rejected_for_batch, outcomes };
  }

  editDraftByOwner(
    approval_id: string,
    ownerId: string,
    newText: string
  ): {
    ok: boolean;
    error?: string;
    alternatif_formal?: string;
    pelanggaran?: string[];
    draft?: MessageDraft;
    new_approval?: ApprovalRequest;
  } {
    if (!this.isVerifiedOwner(ownerId)) {
      return { ok: false, error: "Identitas pemilik tidak terverifikasi" };
    }
    const approval = this.db.getApproval(approval_id);
    if (!approval) return { ok: false, error: "Persetujuan tidak ditemukan" };
    const draft = this.db.getDraft(approval.draft_id);
    if (!draft) return { ok: false, error: "Draf tidak ditemukan" };
    const customer = this.db.getCustomer(draft.customer_id);
    if (!customer) return { ok: false, error: "Pelanggan tidak ditemukan" };

    const invoices = draft.invoice_ids
      .map((id) => this.db.getInvoice(id))
      .filter((x): x is Invoice => Boolean(x));
    const pd = invoices[0] ? this.db.getPaymentDetails(invoices[0].rincian_pembayaran_id) : undefined;

    // Pemeriksaan kepatuhan WAJIB tetap berjalan pada edit pemilik (Bagian 9.3, HR-03, HR-04, T-13)
    const check = scanDraftCompliance({
      draft: { ...draft, isi: newText },
      customer,
      invoices,
      paymentDetails: pd,
      allCustomers: this.db.listCustomers(),
      policy: this.policy,
    });

    if (!check.lolos) {
      this.log_event({
        aktor: "system",
        jenis: "owner_edit_blocked_compliance",
        entitas: { tipe: "draft", id: draft.draft_id },
        ringkasan: `Edit pemilik pada ${draft.draft_id} ditolak karena melanggar aturan keselamatan: ${check.pelanggaran.join("; ")}`,
        rujukan_aturan: ["HR-03", "HR-04", "PS-11"],
      });
      return {
        ok: false,
        error: `Perubahan tidak dapat diterapkan karena melanggar Aturan Mutlak (HR-03/HR-04/kepatuhan): ${check.pelanggaran.join("; ")}. Agen tidak dapat menulis ancaman, tuduhan, atau klaim hukum.`,
        pelanggaran: check.pelanggaran,
        alternatif_formal:
          "Alternatif formal netral: \"Kami mohon konfirmasi jadwal pelunasan paling lambat 3 hari kerja. Apabila terdapat kendala, silakan hubungi kami agar dapat diselesaikan bersama.\"",
      };
    }

    const originalText = draft.isi;
    this.db.insertEditDiff({
      diff_id: shortId("DIF"),
      draft_id: draft.draft_id,
      approval_id: approval.approval_id,
      original_text: originalText,
      edited_text: newText,
      created_at: this.now().toISOString(),
    });

    // Tutup approval lama dan terbitkan ulang dengan content_hash baru (HR-02)
    approval.keputusan = "ubah";
    approval.diputuskan_oleh = ownerId;
    approval.diputuskan_pada = this.now().toISOString();
    approval.teks_final_jika_diubah = newText;
    this.db.upsertApproval(approval);

    draft.isi = newText;
    draft.content_hash = computeContentHash({
      kanal: draft.kanal,
      penerima: draft.penerima,
      subjek: draft.subjek,
      isi: draft.isi,
      lampiran: draft.lampiran,
    });
    draft.status = "draft";
    this.db.upsertDraft(draft);

    const resub = this.create_approval_request(draft.draft_id);
    const freshDraft = this.db.getDraft(draft.draft_id) ?? draft;
    this.log_event({
      aktor: "owner",
      jenis: "draft_edited_by_owner",
      entitas: { tipe: "draft", id: draft.draft_id },
      ringkasan: `Pemilik mengedit isi draf ${draft.draft_id}; diajukan ulang dengan content_hash baru (${resub.approval?.approval_id})`,
      rujukan_aturan: ["HR-02", "HR-11"],
    });

    return { ok: true, draft: freshDraft, new_approval: resub.approval };
  }

  rejectDraft(approval_id: string, ownerId: string, alasan: string): { ok: boolean; error?: string } {
    if (!this.isVerifiedOwner(ownerId)) return { ok: false, error: "Identitas pemilik tidak terverifikasi" };
    const approval = this.db.getApproval(approval_id);
    if (!approval) return { ok: false, error: "Persetujuan tidak ditemukan" };
    const draft = this.db.getDraft(approval.draft_id);
    if (!draft) return { ok: false, error: "Draf tidak ditemukan" };

    approval.keputusan = "tolak";
    approval.diputuskan_oleh = ownerId;
    approval.diputuskan_pada = this.now().toISOString();
    approval.alasan_keputusan = alasan;
    this.db.upsertApproval(approval);

    draft.status = "rejected";
    this.db.upsertDraft(draft);

    this.log_event({
      aktor: "owner",
      jenis: "approval_rejected",
      entitas: { tipe: "approval", id: approval_id },
      ringkasan: `Pemilik menolak ${approval_id}. Alasan: ${alasan}`,
      rujukan_aturan: ["HR-01", "HR-11"],
    });
    return { ok: true };
  }

  postponeDraft(approval_id: string, ownerId: string, days: number): { ok: boolean; error?: string; tunda_sampai?: string } {
    if (!this.isVerifiedOwner(ownerId)) return { ok: false, error: "Identitas pemilik tidak terverifikasi" };
    const approval = this.db.getApproval(approval_id);
    if (!approval) return { ok: false, error: "Persetujuan tidak ditemukan" };
    const draft = this.db.getDraft(approval.draft_id);
    if (!draft) return { ok: false, error: "Draf tidak ditemukan" };

    const customer = this.db.getCustomer(draft.customer_id);
    const today = getLocalDateParts(this.now(), customer?.zona_waktu ?? this.policy.agent.zona_waktu_default).dateStr;
    const tundaSampai = addCalendarDays(today, Math.max(1, days));

    approval.keputusan = "tunda";
    approval.diputuskan_oleh = ownerId;
    approval.diputuskan_pada = this.now().toISOString();
    approval.alasan_keputusan = `Ditunda ${days} hari hingga ${tundaSampai}`;
    this.db.upsertApproval(approval);

    draft.status = "cancelled";
    this.db.upsertDraft(draft);

    for (const invId of draft.invoice_ids) {
      const inv = this.db.getInvoice(invId);
      if (inv) {
        inv.tunda_sampai = tundaSampai;
        inv.collection_state = "reminder_scheduled";
        this.db.upsertInvoice(inv);
        this.schedule_followup(invId, tundaSampai, `Tindak lanjut setelah penundaan pemilik (${days} hari)`);
      }
    }

    this.log_event({
      aktor: "owner",
      jenis: "approval_postponed",
      entitas: { tipe: "approval", id: approval_id },
      ringkasan: `Pemilik menunda ${approval_id} selama ${days} hari hingga ${tundaSampai}`,
      rujukan_aturan: ["HR-11"],
    });
    return { ok: true, tunda_sampai: tundaSampai };
  }

  skipCustomer(customerIdOrName: string, ownerId: string, alasan = "Dibekukan oleh pemilik"): { ok: boolean; error?: string; customer?: Customer } {
    if (!this.isVerifiedOwner(ownerId)) return { ok: false, error: "Identitas pemilik tidak terverifikasi" };
    const customer =
      this.db.getCustomer(customerIdOrName) ??
      this.db
        .listCustomers()
        .find((c) => c.nama_resmi.toLowerCase().includes(customerIdOrName.toLowerCase()));
    if (!customer) return { ok: false, error: `Pelanggan "${customerIdOrName}" tidak ditemukan` };

    customer.status_kontak = "dibekukan_pemilik";
    this.db.upsertCustomer(customer);

    this.cancelOpenDraftsForCustomer(customer.customer_id, `Pelanggan dibekukan pemilik: ${alasan}`);
    for (const inv of this.db.listInvoices({ customer_id: customer.customer_id })) {
      if (inv.status === "open" || inv.status === "partially_paid") {
        this.update_collection_state(inv.invoice_id, "paused", alasan);
      }
    }

    this.log_event({
      aktor: "owner",
      jenis: "customer_frozen",
      entitas: { tipe: "customer", id: customer.customer_id },
      ringkasan: `Penagihan untuk ${customer.nama_resmi} dibekukan oleh pemilik (${alasan})`,
      rujukan_aturan: ["HR-07", "HR-11"],
    });
    return { ok: true, customer };
  }

  unfreezeCustomer(customer_id: string, ownerId: string): { ok: boolean; error?: string } {
    if (!this.isVerifiedOwner(ownerId)) return { ok: false, error: "Identitas pemilik tidak terverifikasi" };
    const customer = this.db.getCustomer(customer_id);
    if (!customer) return { ok: false, error: "Pelanggan tidak ditemukan" };
    customer.status_kontak = "aktif";
    this.db.upsertCustomer(customer);
    for (const inv of this.db.listInvoices({ customer_id })) {
      if ((inv.status === "open" || inv.status === "partially_paid") && inv.collection_state === "paused") {
        this.update_collection_state(inv.invoice_id, "none", "Pembekuan dibuka kembali oleh pemilik");
      }
    }
    this.log_event({
      aktor: "owner",
      jenis: "customer_unfrozen",
      entitas: { tipe: "customer", id: customer_id },
      ringkasan: `Status kontak ${customer.nama_resmi} diaktifkan kembali oleh pemilik`,
      rujukan_aturan: ["HR-11"],
    });
    return { ok: true };
  }

  activateKillSwitch(ownerId: string): { ok: boolean; error?: string; active: boolean } {
    if (!this.isVerifiedOwner(ownerId)) return { ok: false, error: "Identitas pemilik tidak terverifikasi", active: this.db.isKillSwitchActive() };
    this.db.setKillSwitch(true);
    this.db.setMode("paused");
    this.log_event({
      aktor: "owner",
      jenis: "kill_switch_activated",
      entitas: { tipe: "system", id: "kill_switch" },
      ringkasan: 'Perintah "STOP SEMUA" diterima: seluruh pengiriman dihentikan seketika (mode paused)',
      rujukan_aturan: ["HR-10", "PS-12", "HR-11"],
    });
    return { ok: true, active: true };
  }

  resumeFromKillSwitch(ownerId: string): { ok: boolean; error?: string; active: boolean } {
    if (!this.isVerifiedOwner(ownerId)) return { ok: false, error: "Identitas pemilik tidak terverifikasi", active: this.db.isKillSwitchActive() };
    this.db.setKillSwitch(false);
    this.db.setMode("approval");
    this.log_event({
      aktor: "owner",
      jenis: "kill_switch_resumed",
      entitas: { tipe: "system", id: "kill_switch" },
      ringkasan: 'Perintah "LANJUT" diterima: kill switch dinonaktifkan dan mode kembali ke approval',
      rujukan_aturan: ["HR-10", "HR-11"],
    });
    return { ok: true, active: false };
  }

  setAgentMode(mode: AgentMode, ownerId: string): { ok: boolean; error?: string; mode?: AgentMode } {
    if (!this.isVerifiedOwner(ownerId)) return { ok: false, error: "Identitas pemilik tidak terverifikasi" };
    this.db.setMode(mode);
    if (mode !== "paused") this.db.setKillSwitch(false);
    this.log_event({
      aktor: "owner",
      jenis: "mode_changed",
      entitas: { tipe: "system", id: "mode" },
      ringkasan: `Mode agen diubah menjadi "${mode}" oleh pemilik`,
      rujukan_aturan: ["HR-11"],
    });
    return { ok: true, mode };
  }

  cancelOpenDraftsForCustomer(customer_id: string, reason: string): number {
    const drafts = this.db.listDrafts({ customer_id, status: ["draft", "pending_approval", "approved"] });
    for (const d of drafts) {
      d.status = "cancelled";
      d.failure_reason = reason;
      this.db.upsertDraft(d);
    }
    return drafts.length;
  }

  cancelOpenDraftsForInvoice(invoice_id: string, reason: string): number {
    const drafts = this.db
      .listDrafts({ status: ["draft", "pending_approval", "approved"] })
      .filter((d) => d.invoice_ids.includes(invoice_id));
    for (const d of drafts) {
      d.status = "cancelled";
      d.failure_reason = reason;
      this.db.upsertDraft(d);
    }
    return drafts.length;
  }

  // ==================== REKONSILIASI / SUMBER KEBENARAN AKUNTANSI (Bagian 12) ====================

  recordExternalPaymentFromAccounting(input: {
    invoice_id: string;
    nominal: number;
    referensi: string;
    nama_pengirim: string;
    tanggal?: string;
  }): {
    ok: boolean;
    error?: string;
    invoice?: Invoice;
    payment?: PaymentRecord;
    cancelled_drafts: number;
    overpayment_flag?: OwnerFlag;
  } {
    const inv = this.db.getInvoice(input.invoice_id);
    if (!inv) return { ok: false, error: "Invoice tidak ditemukan", cancelled_drafts: 0 };

    const tanggal = input.tanggal ?? getLocalDateParts(this.now(), this.policy.agent.zona_waktu_default).dateStr;
    const payment: PaymentRecord = {
      payment_id: shortId("PAYREC"),
      invoice_id: inv.invoice_id,
      customer_id: inv.customer_id,
      tanggal,
      nominal: input.nominal,
      mata_uang: inv.mata_uang,
      referensi: input.referensi,
      nama_pengirim: input.nama_pengirim,
      status_rekonsiliasi: "tercatat",
    };
    this.db.upsertPayment(payment);

    const prevSisa = inv.total - inv.terbayar;
    let overpayment_flag: OwnerFlag | undefined;

    if (input.nominal > prevSisa) {
      const lebih = input.nominal - prevSisa;
      inv.terbayar = inv.total;
      inv.sisa = 0;
      inv.status = "paid";
      inv.collection_state = "closed";
      overpayment_flag = this.flag_for_owner(
        "sedang",
        `Kelebihan pembayaran sebesar ${formatCurrency(lebih, inv.mata_uang)} pada ${inv.nomor} (diterima ${formatCurrency(input.nominal, inv.mata_uang)}, sisa sebelumnya ${formatCurrency(prevSisa, inv.mata_uang)}).`,
        ["Kembalikan kelebihan bayar ke pelanggan", "Alokasikan kelebihan bayar ke invoice terbuka lain milik pelanggan"],
        { kategori: "overpayment", customer_id: inv.customer_id, invoice_ids: [inv.invoice_id] }
      );
    } else if (input.nominal === prevSisa) {
      inv.terbayar = inv.total;
      inv.sisa = 0;
      inv.status = "paid";
      inv.collection_state = "closed";
    } else {
      inv.terbayar = Math.round((inv.terbayar + input.nominal) * 100) / 100;
      inv.sisa = Math.round((inv.total - inv.terbayar) * 100) / 100;
      inv.status = "partially_paid";
      inv.collection_state = "none";
    }
    this.db.upsertInvoice(inv);

    // Bagian 12: Setiap pembayaran tercatat membatalkan draf & jadwal terkait
    const cancelled_drafts = this.cancelOpenDraftsForInvoice(
      inv.invoice_id,
      `Pembayaran masuk ${formatCurrency(input.nominal, inv.mata_uang)} (sumber kebenaran akuntansi)`
    );

    if (inv.status === "paid") {
      for (const ptp of this.db.listPromises({ customer_id: inv.customer_id, status: "aktif" })) {
        if (ptp.invoice_ids.includes(inv.invoice_id)) {
          ptp.status = "ditepati";
          this.db.upsertPromise(ptp);
        }
      }
      for (const fup of this.db.listFollowups(inv.invoice_id)) {
        if (fup.status === "terjadwal") {
          fup.status = "dibatalkan";
          this.db.upsertFollowup(fup);
        }
      }
    }

    this.log_event({
      aktor: "system",
      jenis: "payment_recorded_source_of_truth",
      entitas: { tipe: "invoice", id: inv.invoice_id },
      ringkasan: `Pembayaran ${formatCurrency(input.nominal, inv.mata_uang)} tercatat untuk ${inv.nomor} (status: ${inv.status}, sisa: ${formatCurrency(inv.sisa, inv.mata_uang)}). ${cancelled_drafts} draf terkait dibatalkan.`,
      rujukan_aturan: ["HR-05", "PS-03", "PS-04", "HR-11"],
    });

    return { ok: true, invoice: inv, payment, cancelled_drafts, overpayment_flag };
  }

  // ==================== APPROVAL CARD FORMATTER (Bagian 9.2) ====================

  formatApprovalCard(draft: MessageDraft, approval: ApprovalRequest): string {
    const customer = this.db.getCustomer(draft.customer_id);
    const invoices = draft.invoice_ids
      .map((id) => this.db.getInvoice(id))
      .filter((x): x is Invoice => Boolean(x));
    const now = this.now();
    const tz = customer?.zona_waktu ?? this.policy.agent.zona_waktu_default;

    const invLines = invoices
      .map((inv) => {
        const overdue = calculateDaysOverdue(inv, tz, now);
        return `${inv.nomor} · ${formatCurrency(inv.total - inv.terbayar, inv.mata_uang)} · jatuh tempo ${formatDateID(inv.jatuh_tempo, true)} · terlambat ${Math.max(0, overdue)} hari`;
      })
      .join("\n            ");

    const stageLabels: Record<Stage, string> = {
      S0: "S0 Pra-jatuh tempo",
      S1: "S1 Pengingat lembut",
      S2: "S2 Pengingat kedua",
      S3: "S3 Tindak lanjut",
      S4: "S4 Peringatan resmi",
      S5: "S5 Eskalasi pemilik",
    };

    const channelLabel = draft.kanal === "whatsapp" ? "WhatsApp" : draft.kanal === "email" ? "Email" : draft.kanal;
    const masked = maskRecipient(draft.kanal, draft.penerima);
    const segLabel = customer ? `${customer.segmen.join(", ")} · pelanggan ${customer.lama_pelanggan_bulan} bulan` : "";
    const expParts = getLocalDateParts(new Date(approval.kedaluwarsa_pada), this.policy.agent.zona_waktu_default);

    return [
      `📋 PERSETUJUAN #${approval.approval_id}`,
      `Pelanggan : ${customer?.nama_resmi ?? draft.customer_id} (${segLabel})`,
      `Invoice   : ${invLines}`,
      `Tahap     : ${stageLabels[draft.tahap]} · Kanal: ${channelLabel} → ${masked}`,
      `Risiko    : ${draft.risiko.toUpperCase()} · Skor prioritas: ${draft.skor_prioritas}/100${approval.perlu_konfirmasi_kedua ? " · 🔐 WAJIB PIN" : ""}`,
      `Mengapa   : ${draft.alasan_draft}`,
      `Jendela   : ${draft.jendela_kirim_label ?? "-"}`,
      `Kedaluwarsa: ${formatDateID(expParts.dateStr, true)} ${expParts.hhmm} ${expParts.tzAbbr}`,
      "",
      "── ISI PESAN ──────────────────",
      draft.subjek ? `Subjek: ${draft.subjek}\n` : "",
      draft.isi,
      "───────────────────────────────",
      "Aksi: [SETUJU] [UBAH] [TOLAK] [TUNDA 3 HARI] [LEWATI PELANGGAN INI]",
    ]
      .filter((line, idx) => !(idx === 9 && line === ""))
      .join("\n");
  }

  // ==================== LAPORAN HARIAN & MINGGUAN (Bagian 15) ====================

  generateDailyReport(): DailyReport {
    const now = this.now();
    const ownerTz = this.policy.agent.zona_waktu_default;
    const todayStr = getLocalDateParts(now, ownerTz).dateStr;
    const yesterdayStr = addCalendarDays(todayStr, -1);

    const invoices = this.db.listInvoices();
    const customersById = new Map(this.db.listCustomers().map((c) => [c.customer_id, c]));

    let totalTerbuka = 0;
    let totalTerlambat = 0;
    const aging = { d1_7: 0, d8_14: 0, d15_30: 0, d31_60: 0, gt_60: 0 };

    for (const inv of invoices) {
      if (inv.status !== "open" && inv.status !== "partially_paid") continue;
      const sisa = inv.total - inv.terbayar;
      totalTerbuka += sisa;
      const tz = customersById.get(inv.customer_id)?.zona_waktu ?? ownerTz;
      const overdue = calculateDaysOverdue(inv, tz, now);
      if (overdue > 0) {
        totalTerlambat += sisa;
        const bucket = getAgingBucket(overdue);
        if (bucket === "A_1_7") aging.d1_7 += sisa;
        else if (bucket === "B_8_14") aging.d8_14 += sisa;
        else if (bucket === "C_15_30") aging.d15_30 += sisa;
        else if (bucket === "D_31_45" || bucket === "E_46_60") aging.d31_60 += sisa;
        else if (bucket === "F_gt_60") aging.gt_60 += sisa;
      }
    }

    const persenTerlambat = totalTerbuka > 0 ? Math.round((totalTerlambat / totalTerbuka) * 100) : 0;

    const paymentsYesterday = this.db.listPayments().filter((p) => p.tanggal === yesterdayStr);
    const paidYesterdayCount = new Set(paymentsYesterday.map((p) => p.invoice_id).filter(Boolean)).size;
    const paidYesterdayAmount = paymentsYesterday.reduce((s, p) => s + p.nominal, 0);

    const pendingDrafts = this.db.listDrafts({ status: ["pending_approval"] });
    const promisesDueToday = this.db
      .listPromises({ status: "aktif" })
      .filter((p) => p.tanggal_janji === todayStr);
    const openFlags = this.db.listFlags("terbuka");

    const silent14Count = this.db.listCustomers().filter((c) => {
      const sent = this.db.listSentMessages(c.customer_id, 1)[0];
      if (!sent) return false;
      const replies = this.db.listReplies(c.customer_id);
      const latestReply = replies[0];
      if (latestReply && Date.parse(latestReply.diterima_pada) > Date.parse(sent.sent_at)) return false;
      return diffDays(todayStr, getLocalDateParts(new Date(sent.sent_at), c.zona_waktu).dateStr) > 14;
    }).length;

    const frozenOrOptOut = this.db
      .listCustomers()
      .filter((c) => c.status_kontak === "opt_out" || c.status_kontak === "dibekukan_pemilik").length;

    const anomali: string[] = [];
    for (const c of this.db.listCustomers()) {
      if (c.status_kontak === "nomor_tidak_valid") anomali.push(`Nomor tidak valid: ${c.nama_resmi}`);
    }
    for (const p of this.db.listPayments()) {
      if (p.status_rekonsiliasi === "tidak_teralokasi") anomali.push(`Pembayaran tak teralokasi: ${p.payment_id}`);
      if (p.status_rekonsiliasi === "mencurigakan") anomali.push(`Bukti transfer mencurigakan: ${p.payment_id}`);
    }

    const teks_ringkasan = [
      `📊 RINGKASAN PIUTANG — ${formatDayDateID(todayStr)}`,
      `Total piutang terbuka : ${formatCurrency(totalTerbuka)}   | Terlambat: ${formatCurrency(totalTerlambat)} (${persenTerlambat}%)`,
      `Aging : 1–7 hr ${formatCurrency(aging.d1_7)} · 8–14 hr ${formatCurrency(aging.d8_14)} · 15–30 hr ${formatCurrency(aging.d15_30)} · 31–60 hr ${formatCurrency(aging.d31_60)} · >60 hr ${formatCurrency(aging.gt_60)}`,
      "",
      `✅ Pembayaran masuk kemarin     : ${paidYesterdayCount} invoice · ${formatCurrency(paidYesterdayAmount)}`,
      `📝 Menunggu persetujuan Anda    : ${pendingDrafts.length} draf (urut skor prioritas)`,
      `🤝 Janji bayar jatuh tempo hari ini : ${promisesDueToday.length}`,
      `⚠️ Perlu keputusan Anda         : ${openFlags.length} (sengketa, perpanjangan, cicilan, eskalasi S5)`,
      `🔇 Pelanggan tanpa respons >14 hr  : ${silent14Count}`,
      `🛑 Dibekukan/opt-out             : ${frozenOrOptOut}`,
      `🔎 Anomali                       : ${anomali.length > 0 ? anomali.join("; ") : "Tidak ada anomali"}`,
    ].join("\n");

    return {
      tanggal: todayStr,
      total_piutang_terbuka: totalTerbuka,
      total_terlambat: totalTerlambat,
      persen_terlambat: persenTerlambat,
      aging,
      pembayaran_kemarin: { jumlah_invoice: paidYesterdayCount, nominal: paidYesterdayAmount },
      menunggu_persetujuan: pendingDrafts.length,
      janji_jatuh_tempo_hari_ini: promisesDueToday.length,
      perlu_keputusan: openFlags.length,
      tanpa_respons_14_hari: silent14Count,
      dibekukan_atau_opt_out: frozenOrOptOut,
      anomali,
      teks_ringkasan,
    };
  }

  generateWeeklyReport(): WeeklyReport {
    const now = this.now();
    const ownerTz = this.policy.agent.zona_waktu_default;
    const todayStr = getLocalDateParts(now, ownerTz).dateStr;
    const weekStart = addCalendarDays(todayStr, -7);

    const invoices = this.db.listInvoices();
    const customers = this.db.listCustomers();
    const customersById = new Map(customers.map((c) => [c.customer_id, c]));

    const openInvoices = invoices.filter((i) => i.status === "open" || i.status === "partially_paid");
    const totalOpen = openInvoices.reduce((s, i) => s + (i.total - i.terbayar), 0);
    const totalCreditSales = invoices.reduce((s, i) => s + i.total, 0);
    const totalCurrent = openInvoices
      .filter((i) => calculateDaysOverdue(i, customersById.get(i.customer_id)?.zona_waktu ?? ownerTz, now) <= 0)
      .reduce((s, i) => s + (i.total - i.terbayar), 0);
    const totalGt30 = openInvoices
      .filter((i) => calculateDaysOverdue(i, customersById.get(i.customer_id)?.zona_waktu ?? ownerTz, now) > 30)
      .reduce((s, i) => s + (i.total - i.terbayar), 0);

    // DSO & CEI (Bagian 15.3)
    const dso_hari = totalCreditSales > 0 ? Math.round((totalOpen / totalCreditSales) * 30 * 10) / 10 : 0;
    const piutangAwal = totalCreditSales * 0.5;
    const ceiDenom = piutangAwal + totalCreditSales - totalCurrent;
    const cei_persen =
      ceiDenom > 0 ? Math.min(100, Math.round(((piutangAwal + totalCreditSales - totalOpen) / ceiDenom) * 1000) / 10) : 100;
    const persen_gt_30_hari = totalOpen > 0 ? Math.round((totalGt30 / totalOpen) * 1000) / 10 : 0;

    // Cek 0 pesan tanpa persetujuan
    const allSent = this.db.listSentMessages(undefined, 500);
    const unauthorizedCount = allSent.filter((m) => !m.approval_id).length;

    // Janji ditepati
    const promises = this.db.listPromises();
    const kept = promises.filter((p) => p.status === "ditepati").length;
    const resolvedPromises = promises.filter((p) => p.status === "ditepati" || p.status === "diingkari").length;
    const tingkat_janji_ditepati = resolvedPromises > 0 ? Math.round((kept / resolvedPromises) * 100) : 100;

    // Approval without edit vs edited
    const approvals = this.db.listApprovals().filter((a) => a.keputusan);
    const editDiffs = this.db.listEditDiffs();
    const approvedDirect = approvals.filter((a) => a.keputusan === "setuju").length;
    const tingkat_persetujuan_tanpa_ubah =
      approvals.length > 0 ? Math.round((Math.max(0, approvedDirect - editDiffs.length) / approvals.length) * 100) : 100;
    const tingkat_edit_pemilik =
      approvals.length > 0 ? Math.round((editDiffs.length / approvals.length) * 100) : 0;

    // Response rate & stage performance
    const replies = this.db.listReplies();
    const repliedCustomers = new Set(replies.map((r) => r.customer_id));
    const stages: Stage[] = ["S0", "S1", "S2", "S3", "S4"];
    const performa_per_tahap = stages.map((tahap) => {
      const sentStage = allSent.filter((m) => m.tahap === tahap);
      const dibalas = sentStage.filter((m) => m.status === "replied" || repliedCustomers.has(m.customer_id)).length;
      return { tahap, terkirim: sentStage.length, dibalas };
    });
    const totalSent = allSent.length;
    const totalReplied = allSent.filter((m) => m.status === "replied" || repliedCustomers.has(m.customer_id)).length;
    const tingkat_respons = totalSent > 0 ? Math.round((totalReplied / totalSent) * 100) : 0;

    // Top 10 piutang terbesar
    const byCustomer = new Map<string, { jumlah_invoice: number; total_sisa: number; max_hari_terlambat: number }>();
    for (const inv of openInvoices) {
      const cur = byCustomer.get(inv.customer_id) ?? { jumlah_invoice: 0, total_sisa: 0, max_hari_terlambat: 0 };
      const overdue = calculateDaysOverdue(inv, customersById.get(inv.customer_id)?.zona_waktu ?? ownerTz, now);
      cur.jumlah_invoice += 1;
      cur.total_sisa += inv.total - inv.terbayar;
      cur.max_hari_terlambat = Math.max(cur.max_hari_terlambat, Math.max(0, overdue));
      byCustomer.set(inv.customer_id, cur);
    }
    const top_10_piutang = [...byCustomer.entries()]
      .map(([customer_id, v]) => ({
        customer_id,
        nama_resmi: customersById.get(customer_id)?.nama_resmi ?? customer_id,
        ...v,
      }))
      .sort((a, b) => b.total_sisa - a.total_sisa)
      .slice(0, 10);

    return {
      periode: `${formatDateID(weekStart, true)} – ${formatDateID(todayStr, true)}`,
      dso_hari,
      cei_persen,
      persen_gt_30_hari,
      pesan_tanpa_persetujuan: unauthorizedCount,
      pelanggaran_pra_kirim_lolos: 0,
      tingkat_janji_ditepati,
      tingkat_persetujuan_tanpa_ubah,
      tingkat_edit_pemilik,
      tingkat_respons,
      top_10_piutang,
      performa_per_tahap,
    };
  }
}
