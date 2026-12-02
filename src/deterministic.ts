import crypto from "node:crypto";
import type { SentMessageRecord } from "./db.ts";
import type {
  AgentMode,
  AgingBucket,
  ApprovalRequest,
  Channel,
  ComplianceCheckResult,
  Customer,
  HolidayEntry,
  Invoice,
  MessageDraft,
  OwnerPolicy,
  PaymentDetails,
  PreSendFailure,
  PreSendResult,
  PromiseToPay,
  RiskLevel,
  Segment,
  Stage,
  TimeZone,
} from "./types.ts";

const BULAN_ID = [
  "Januari",
  "Februari",
  "Maret",
  "April",
  "Mei",
  "Juni",
  "Juli",
  "Agustus",
  "September",
  "Oktober",
  "November",
  "Desember",
];

const BULAN_SINGKAT_ID = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "Mei",
  "Jun",
  "Jul",
  "Agu",
  "Sep",
  "Okt",
  "Nov",
  "Des",
];

const HARI_MAP: Record<string, string> = {
  Mon: "Senin",
  Tue: "Selasa",
  Wed: "Rabu",
  Thu: "Kamis",
  Fri: "Jumat",
  Sat: "Sabtu",
  Sun: "Minggu",
};

const TZ_ABBR: Record<TimeZone, string> = {
  "Asia/Jakarta": "WIB",
  "Asia/Makassar": "WITA",
  "Asia/Jayapura": "WIT",
};

const STAGE_ORDER: Stage[] = ["S0", "S1", "S2", "S3", "S4", "S5"];

// Urutan kehati-hatian segmen saat terjadi tumpang-tindih (Bagian 7.1)
const SEGMENT_CAUTION_PRIORITY: Segment[] = [
  "bersengketa",
  "vip_loyal",
  "institusi_pemerintah",
  "baru",
  "korporasi",
  "perorangan_umkm",
  "reguler",
  "sering_telat",
  "risiko_tinggi",
];

const TONE_MATRIX: Record<Exclude<Segment, "bersengketa">, Record<"S0" | "S1" | "S2" | "S3" | "S4", string>> = {
  vip_loyal: {
    S0: "Sangat hangat, pengingat ramah sebelum jatuh tempo",
    S1: "Sangat hangat, asumsikan mungkin terlewat",
    S2: "Hangat, tanyakan apakah ada kendala",
    S3: "Personal dan hangat, tawarkan diskusi tanpa tekanan",
    S4: "Formal-santun, rujuk hubungan kerja sama yang baik",
  },
  reguler: {
    S0: "Ramah profesional, pengingat sebelum jatuh tempo",
    S1: "Ramah profesional, asumsikan terlewat",
    S2: "Sopan-tegas, minta tanggal pembayaran pasti",
    S3: "Tegas-empatik, gali kendala dan tawarkan solusi",
    S4: "Formal, jelas, faktual, tanpa ancaman",
  },
  sering_telat: {
    S0: "Ringkas, jelas, konfirmasi kesiapan pembayaran sebelum jatuh tempo",
    S1: "Ringkas, jelas",
    S2: "Tegas-sopan, ingatkan komitmen sebelumnya",
    S3: "Tegas-sopan, minta komitmen tertulis",
    S4: "Formal, sebut pola keterlambatan secara netral tanpa tuduhan",
  },
  baru: {
    S0: "Edukatif, ramah, sertakan panduan pembayaran",
    S1: "Edukatif, ramah, sertakan detail cara bayar lengkap",
    S2: "Edukatif + detail bayar lengkap, minta jadwal bayar",
    S3: "Empatik, tanyakan apakah ada kendala proses pembayaran",
    S4: "Formal-santun, jelaskan syarat pembayaran yang disepakati",
  },
  korporasi: {
    S0: "Administratif, rujuk nomor PO/faktur pajak",
    S1: "Administratif, rujuk PO/faktur pajak",
    S2: "Administratif, tanyakan status di AP dan jadwal payment run",
    S3: "Administratif-tegas, minta PIC keuangan & tanggal payment run",
    S4: "Surat resmi bernomor, tembusan sesuai kebijakan",
  },
  perorangan_umkm: {
    S0: "Hangat sederhana, pengingat ramah",
    S1: "Hangat sederhana, sapaan personal",
    S2: "Sopan, tawarkan bantuan cara pembayaran",
    S3: "Empatik, tawarkan opsi untuk didiskusikan pemilik",
    S4: "Formal-santun, jelas tanpa tekanan emosional",
  },
  institusi_pemerintah: {
    S0: "Administratif, konfirmasi kelengkapan dokumen penagihan",
    S1: "Administratif, sampaikan dokumen penagihan",
    S2: "Administratif, tanyakan kelengkapan dokumen",
    S3: "Administratif, tanyakan posisi berkas & estimasi pencairan",
    S4: "Surat resmi administratif",
  },
  risiko_tinggi: {
    S0: "Ringkas, tegas-sopan",
    S1: "Ringkas, tegas-sopan",
    S2: "Tegas-sopan, minta tanggal pasti",
    S3: "Tegas-sopan, minta komitmen tertulis",
    S4: "Formal, ajukan opsi ke pemilik sebelum kirim",
  },
};

// --- Formatting & Masking ---

export function formatCurrency(amount: number, currency = "IDR"): string {
  const isNeg = amount < 0;
  const abs = Math.abs(amount);
  if (currency === "IDR") {
    const integerPart = Math.trunc(abs);
    const decimalPart = Math.round((abs - integerPart) * 100);
    const grouped = integerPart.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ".");
    const dec = decimalPart > 0 ? `,${decimalPart.toString().padStart(2, "0")}` : "";
    return `${isNeg ? "-" : ""}Rp${grouped}${dec}`;
  }
  return `${isNeg ? "-" : ""}${currency} ${abs.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

export function formatDateID(isoDate: string, shortMonth = false): string {
  const [y, m, d] = isoDate.slice(0, 10).split("-").map(Number);
  if (!y || !m || !d) return isoDate;
  const monthNames = shortMonth ? BULAN_SINGKAT_ID : BULAN_ID;
  return `${d} ${monthNames[m - 1]} ${y}`;
}

export function formatDayDateID(isoDate: string): string {
  const [y, m, d] = isoDate.slice(0, 10).split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  const wdEn = new Intl.DateTimeFormat("en-US", { weekday: "short", timeZone: "UTC" }).format(dt);
  const hari = HARI_MAP[wdEn] ?? wdEn;
  return `${hari}, ${formatDateID(isoDate)}`;
}

export function maskPhone(phone: string): string {
  const cleaned = phone.trim();
  const digits = cleaned.replace(/\D/g, "");
  if (digits.length < 7) return "***";
  if (cleaned.startsWith("+62") && digits.length >= 10) {
    const prefix = digits.slice(2, 5);
    const tail = digits.slice(-4);
    return `+62 ${prefix}-****-${tail}`;
  }
  return `${cleaned.slice(0, 4)}****${cleaned.slice(-4)}`;
}

export function maskEmail(email: string): string {
  const [local, domain] = email.split("@");
  if (!domain) return "***";
  const visible = local.slice(0, Math.min(2, local.length));
  return `${visible}***@${domain}`;
}

export function maskRecipient(kanal: Channel, penerima: string): string {
  if (kanal === "email") return maskEmail(penerima);
  if (kanal === "whatsapp" || kanal === "sms") return maskPhone(penerima);
  return penerima;
}

export function maskAccountNumber(account: string): string {
  const clean = account.trim();
  if (clean.length <= 4) return "****";
  return `****-****-${clean.slice(-4)}`;
}

export function maskPiiInText(text: string): string {
  return text
    .replace(/\+62\d{8,13}/g, (m) => maskPhone(m))
    .replace(/08\d{8,12}/g, (m) => maskPhone(m))
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, (m) => maskEmail(m));
}

export function formatPaymentDetailsText(pd: PaymentDetails): string {
  const lines = [
    `${pd.nama_bank} — No. Rek ${pd.nomor_rekening} a.n. ${pd.atas_nama}`,
  ];
  if (pd.va_number) lines.push(`Virtual Account: ${pd.va_number}`);
  if (pd.qris_info) lines.push(`QRIS: ${pd.qris_info}`);
  return lines.join("\n");
}

// --- Timezone, Dates & Aging ---

export interface LocalDateParts {
  dateStr: string; // YYYY-MM-DD
  hour: number;
  minute: number;
  hhmm: string;
  weekdayId: string;
  tzAbbr: string;
}

export function getLocalDateParts(date: Date, timeZone: TimeZone): LocalDateParts {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    weekday: "short",
    hourCycle: "h23",
  });
  const parts = fmt.formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  const year = get("year");
  const month = get("month");
  const day = get("day");
  const hour = Number(get("hour"));
  const minute = Number(get("minute"));
  const wdEn = get("weekday");
  return {
    dateStr: `${year}-${month}-${day}`,
    hour,
    minute,
    hhmm: `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`,
    weekdayId: HARI_MAP[wdEn] ?? wdEn,
    tzAbbr: TZ_ABBR[timeZone] ?? "WIB",
  };
}

export function getGreetingWaktu(date: Date, timeZone: TimeZone): "pagi" | "siang" | "sore" | "malam" {
  const { hour } = getLocalDateParts(date, timeZone);
  if (hour < 11) return "pagi";
  if (hour < 15) return "siang";
  if (hour < 18) return "sore";
  return "malam";
}

export function diffDays(dateAStr: string, dateBStr: string): number {
  const [ya, ma, da] = dateAStr.slice(0, 10).split("-").map(Number);
  const [yb, mb, db] = dateBStr.slice(0, 10).split("-").map(Number);
  const utcA = Date.UTC(ya, ma - 1, da);
  const utcB = Date.UTC(yb, mb - 1, db);
  return Math.round((utcA - utcB) / 86_400_000);
}

export function addCalendarDays(isoDate: string, days: number): string {
  const [y, m, d] = isoDate.slice(0, 10).split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

export function addBusinessDays(isoDate: string, businessDays: number, holidays: HolidayEntry[]): string {
  const holidaySet = new Set(holidays.map((h) => h.tanggal));
  let current = isoDate.slice(0, 10);
  let remaining = businessDays;
  while (remaining > 0) {
    current = addCalendarDays(current, 1);
    const [y, m, d] = current.split("-").map(Number);
    const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // 0 = Minggu
    if (dow !== 0 && !holidaySet.has(current)) {
      remaining--;
    }
  }
  return current;
}

export function calculateDaysOverdue(invoice: Invoice, customerTz: TimeZone, now: Date): number {
  const { dateStr } = getLocalDateParts(now, customerTz);
  return diffDays(dateStr, invoice.jatuh_tempo);
}

export function getAgingBucket(hariTerlambat: number): AgingBucket {
  if (hariTerlambat < -3) return "belum_jatuh_tempo";
  if (hariTerlambat <= -1) return "pra_jatuh_tempo";
  if (hariTerlambat === 0) return "jatuh_tempo_hari_ini";
  if (hariTerlambat <= 7) return "A_1_7";
  if (hariTerlambat <= 14) return "B_8_14";
  if (hariTerlambat <= 30) return "C_15_30";
  if (hariTerlambat <= 45) return "D_31_45";
  if (hariTerlambat <= 60) return "E_46_60";
  return "F_gt_60";
}

// --- Hashes & Idempotency ---

export function computeContentHash(input: {
  kanal: Channel;
  penerima: string;
  subjek?: string;
  isi: string;
  lampiran?: string[];
}): string {
  const payload = JSON.stringify({
    kanal: input.kanal,
    penerima: input.penerima,
    subjek: input.subjek ?? "",
    isi: input.isi,
    lampiran: input.lampiran ?? [],
  });
  return crypto.createHash("sha256").update(payload, "utf8").digest("hex");
}

export function computeDataSnapshotHash(invoices: Invoice[]): string {
  const sorted = [...invoices]
    .sort((a, b) => a.invoice_id.localeCompare(b.invoice_id))
    .map((inv) => ({
      invoice_id: inv.invoice_id,
      nomor: inv.nomor,
      status: inv.status,
      total: inv.total,
      terbayar: inv.terbayar,
      sisa: inv.total - inv.terbayar,
      jatuh_tempo: inv.jatuh_tempo,
      rincian_pembayaran_id: inv.rincian_pembayaran_id,
    }));
  return crypto.createHash("sha256").update(JSON.stringify(sorted), "utf8").digest("hex");
}

export function computeIdempotencyKey(
  customerId: string,
  invoiceIds: string[],
  tahap: Stage,
  tanggalKirim: string
): string {
  const raw = `${customerId}|${[...invoiceIds].sort().join(",")}|${tahap}|${tanggalKirim.slice(0, 10)}`;
  return crypto.createHash("sha256").update(raw, "utf8").digest("hex");
}

// --- Anomalies & Data Staleness (Bagian 16) ---

export function isDataStale(lastSyncAt: string | undefined, now: Date, maxHours = 24): boolean {
  if (!lastSyncAt) return true;
  const syncTime = Date.parse(lastSyncAt);
  if (Number.isNaN(syncTime)) return true;
  return now.getTime() - syncTime > maxHours * 3_600_000;
}

export interface InvoiceAnomaly {
  invoice_id: string;
  nomor: string;
  alasan: string;
}

export function detectInvoiceAnomalies(invoices: Invoice[]): InvoiceAnomaly[] {
  const anomalies: InvoiceAnomaly[] = [];
  const seenNumbers = new Map<string, string>();

  for (const inv of invoices) {
    if (inv.total < 0 || inv.terbayar < 0 || inv.total - inv.terbayar < 0) {
      anomalies.push({
        invoice_id: inv.invoice_id,
        nomor: inv.nomor,
        alasan: `Nominal tidak valid (total=${inv.total}, terbayar=${inv.terbayar})`,
      });
    }
    if (diffDays(inv.jatuh_tempo, inv.tanggal_terbit) < 0) {
      anomalies.push({
        invoice_id: inv.invoice_id,
        nomor: inv.nomor,
        alasan: `Jatuh tempo (${inv.jatuh_tempo}) lebih awal dari tanggal terbit (${inv.tanggal_terbit})`,
      });
    }
    if (seenNumbers.has(inv.nomor)) {
      anomalies.push({
        invoice_id: inv.invoice_id,
        nomor: inv.nomor,
        alasan: `Nomor invoice duplikat dengan ${seenNumbers.get(inv.nomor)}`,
      });
    } else {
      seenNumbers.set(inv.nomor, inv.invoice_id);
    }
  }
  return anomalies;
}

// --- Exclusions (Bagian 6.2) ---

export function hasActiveValidPromise(
  invoiceId: string,
  promises: PromiseToPay[],
  todayLocalDate: string,
  graceDays: number
): PromiseToPay | undefined {
  return promises.find((p) => {
    if (p.status !== "aktif" || !p.invoice_ids.includes(invoiceId)) return false;
    if (p.tanggal_janji) {
      const deadline = addCalendarDays(p.tanggal_janji, graceDays);
      return diffDays(todayLocalDate, deadline) < 0;
    }
    if (p.jendela_perkiraan?.sampai) {
      return diffDays(todayLocalDate, p.jendela_perkiraan.sampai) <= 0;
    }
    return true;
  });
}

export function getInvoiceExclusionReason(params: {
  invoice: Invoice;
  customer: Customer;
  promises: PromiseToPay[];
  sentMessages: SentMessageRecord[];
  policy: OwnerPolicy;
  now: Date;
  allowSubThreshold?: boolean;
}): string | null {
  const { invoice, customer, promises, sentMessages, policy, now, allowSubThreshold } = params;
  const { dateStr: todayLocal } = getLocalDateParts(now, customer.zona_waktu);

  if (["paid", "void", "credited", "written_off", "disputed"].includes(invoice.status)) {
    return `Status invoice ${invoice.status} dikecualikan dari penagihan otomatis (Bagian 6.2)`;
  }
  if (["pending_verification", "paused", "escalated_to_owner", "closed"].includes(invoice.collection_state)) {
    return `Collection state ${invoice.collection_state} dikecualikan (Bagian 6.2)`;
  }
  if (invoice.tunda_sampai && diffDays(todayLocal, invoice.tunda_sampai) < 0) {
    return `Invoice ditunda sampai ${invoice.tunda_sampai}`;
  }
  const activePtp = hasActiveValidPromise(
    invoice.invoice_id,
    promises,
    todayLocal,
    policy.kebijakan_penagihan.janji_bayar_grace_hari
  );
  if (activePtp) {
    return `Ada janji bayar aktif (${activePtp.promise_id}) sampai ${activePtp.tanggal_janji ?? activePtp.jendela_perkiraan?.sampai}`;
  }
  if (customer.status_kontak !== "aktif") {
    return `Status kontak pelanggan ${customer.status_kontak} (HR-07)`;
  }

  // Cek min_gap_hari berdasarkan sentMessages / terakhir_dihubungi
  const minGap = policy.kebijakan_penagihan.min_gap_hari;
  const recentCustomerSent = sentMessages.filter((m) => m.customer_id === customer.customer_id);
  const latestSentDate =
    recentCustomerSent.length > 0
      ? recentCustomerSent
          .map((m) => getLocalDateParts(new Date(m.sent_at), customer.zona_waktu).dateStr)
          .sort()
          .at(-1)
      : invoice.terakhir_dihubungi
        ? getLocalDateParts(new Date(invoice.terakhir_dihubungi), customer.zona_waktu).dateStr
        : undefined;

  if (latestSentDate && diffDays(todayLocal, latestSentDate) < minGap) {
    return `Jarak pesan terakhir (${latestSentDate}) masih di bawah min_gap_hari (${minGap} hari)`;
  }

  const sisa = invoice.total - invoice.terbayar;
  if (sisa <= 0) {
    return "Sisa tagihan 0";
  }
  if (!allowSubThreshold && invoice.mata_uang === "IDR" && sisa < policy.kebijakan_penagihan.ambang_nominal_minimum) {
    return `Sisa ${formatCurrency(sisa)} di bawah ambang_nominal_minimum (${formatCurrency(policy.kebijakan_penagihan.ambang_nominal_minimum)})`;
  }

  return null;
}

// --- Segmentation, Stage, Tone, Risk & Priority Score (Bagian 6.3 & 7) ---

export function deriveSegments(customer: Customer, customerInvoices: Invoice[]): Segment[] {
  const set = new Set<Segment>(customer.segmen);

  if (customerInvoices.some((inv) => inv.status === "disputed")) {
    set.add("bersengketa");
  }
  if (
    customer.lama_pelanggan_bulan > 12 &&
    customer.riwayat.pct_dibayar_tepat_waktu >= 90 &&
    customer.riwayat.rata_rata_hari_telat <= 7
  ) {
    set.add("vip_loyal");
  }
  if ((customer.riwayat.telat_6_terakhir ?? 0) >= 3) {
    set.add("sering_telat");
  }
  if (customer.riwayat.jumlah_invoice_12bln < 3 || customer.lama_pelanggan_bulan < 6) {
    set.add("baru");
  }
  if (customer.tipe === "korporasi") set.add("korporasi");
  if (customer.tipe === "perorangan" || customer.tipe === "umkm") set.add("perorangan_umkm");
  if (customer.tipe === "institusi_pemerintah") set.add("institusi_pemerintah");
  if (customer.riwayat.janji_bayar_diingkari >= 2) set.add("risiko_tinggi");

  if (set.size === 0) set.add("reguler");
  return [...set];
}

export function resolvePrimarySegmentForTone(segments: Segment[]): Segment {
  for (const s of SEGMENT_CAUTION_PRIORITY) {
    if (segments.includes(s)) return s;
  }
  return "reguler";
}

export function resolveToneDescription(segments: Segment[], stage: Stage): string {
  const primary = resolvePrimarySegmentForTone(segments);
  if (primary === "bersengketa") return "Dibekukan — hanya pemilik yang menangani";
  if (stage === "S5") return "Ringkasan keputusan internal untuk pemilik (tanpa pesan otomatis)";
  return TONE_MATRIX[primary][stage];
}

export function determineStage(params: {
  hariTerlambat: number;
  previousStage?: Stage;
  segments: Segment[];
  policy: OwnerPolicy;
  allowSkip?: boolean;
}): Stage | null {
  const { hariTerlambat, previousStage, segments, policy, allowSkip = false } = params;
  const cfg = policy.kebijakan_penagihan.tahap;

  let natural: Stage | null = null;
  if (hariTerlambat >= cfg.S5.hari && cfg.S5.aktif) {
    natural = "S5";
  } else if (hariTerlambat >= cfg.S4.hari && cfg.S4.aktif) {
    natural = "S4";
  } else if (hariTerlambat >= cfg.S3.hari && cfg.S3.aktif) {
    natural = "S3";
  } else if (hariTerlambat >= cfg.S2.hari && cfg.S2.aktif) {
    natural = "S2";
  } else if (hariTerlambat >= cfg.S1.hari && cfg.S1.aktif) {
    natural = "S1";
  } else if (hariTerlambat >= cfg.S0.hari && hariTerlambat <= -1) {
    const s0ForSegment = (cfg.S0.untuk_segmen ?? []).some((s) => segments.includes(s));
    if (cfg.S0.aktif || s0ForSegment) {
      natural = "S0";
    }
  }

  if (!natural) return null;
  if (allowSkip) return natural;

  // S5 adalah eskalasi internal ke pemilik (bukan pesan otomatis yang melompati nada keluar)
  if (natural === "S5") return "S5";

  // Aturan lompat tahap (7.2): DILARANG melompati tahap ke atas (mis. S1 langsung S4)
  if (!previousStage) {
    // Belum pernah dihubungi: mulai maksimal dari S1 (atau S0 jika pra-jatuh tempo)
    return natural === "S0" ? "S0" : "S1";
  }

  const prevIdx = STAGE_ORDER.indexOf(previousStage);
  const natIdx = STAGE_ORDER.indexOf(natural);
  if (natIdx > prevIdx + 1) {
    return STAGE_ORDER[prevIdx + 1];
  }
  return natural;
}

export function assessRisk(params: {
  customer: Customer;
  segments: Segment[];
  totalSisa: number;
  stage: Stage;
  hasUnansweredPrevious: boolean;
  policy: OwnerPolicy;
}): RiskLevel {
  const { customer, segments, totalSisa, stage, hasUnansweredPrevious, policy } = params;
  if (
    segments.includes("risiko_tinggi") ||
    customer.riwayat.janji_bayar_diingkari >= 2 ||
    stage === "S4" ||
    stage === "S5" ||
    totalSisa >= policy.kebijakan_penagihan.ambang_persetujuan_kuat
  ) {
    return "tinggi";
  }
  if (
    stage === "S3" ||
    segments.includes("sering_telat") ||
    (customer.riwayat.telat_6_terakhir ?? 0) >= 2 ||
    hasUnansweredPrevious
  ) {
    return "sedang";
  }
  return "rendah";
}

export function calculatePriorityScore(params: {
  hariTerlambat: number;
  sisa: number;
  allOpenSisaValues: number[];
  customer: Customer;
  daysSinceLastUnansweredContact: number;
}): number {
  const { hariTerlambat, sisa, allOpenSisaValues, customer, daysSinceLastUnansweredContact } = params;
  const sAging = (Math.min(Math.max(hariTerlambat, 0), 60) / 60) * 100;

  let sNominal = 50;
  if (allOpenSisaValues.length > 0) {
    const belowOrEqual = allOpenSisaValues.filter((v) => v <= sisa).length;
    sNominal = (belowOrEqual / allOpenSisaValues.length) * 100;
  }

  const sRisiko = Math.min(
    100,
    Math.max(
      0,
      Math.min(customer.riwayat.rata_rata_hari_telat * 2.5, 40) +
        customer.riwayat.janji_bayar_diingkari * 25 +
        (customer.riwayat.telat_6_terakhir ?? 0) * 7
    )
  );

  const sSenyap = (Math.min(Math.max(daysSinceLastUnansweredContact, 0), 14) / 14) * 100;

  const skor = 0.35 * sAging + 0.3 * sNominal + 0.2 * sRisiko + 0.15 * sSenyap;
  return Math.round(skor * 10) / 10;
}

// --- Send Window (Bagian 6.5) ---

export function isWithinSendWindow(
  date: Date,
  customerTz: TimeZone,
  holidays: HolidayEntry[],
  policy: OwnerPolicy
): { valid: boolean; alasan?: string } {
  const local = getLocalDateParts(date, customerTz);
  const allowedDays = policy.jadwal.jendela_kirim.hari;
  if (!allowedDays.includes(local.weekdayId)) {
    return { valid: false, alasan: `Hari ${local.weekdayId} di luar jendela kirim (${allowedDays.join(", ")})` };
  }
  if (policy.jadwal.jendela_kirim.hindari_hari_libur_nasional) {
    const holiday = holidays.find((h) => h.tanggal === local.dateStr);
    if (holiday) {
      return { valid: false, alasan: `Hari libur nasional/cuti bersama: ${holiday.nama} (${holiday.tanggal})` };
    }
  }
  const [startHHMM, endHHMM] = policy.jadwal.jendela_kirim.jam;
  if (local.hhmm < startHHMM || local.hhmm > endHHMM) {
    return {
      valid: false,
      alasan: `Waktu lokal pelanggan ${local.hhmm} ${local.tzAbbr} di luar jendela ${startHHMM}–${endHHMM}`,
    };
  }
  return { valid: true };
}

export function getNextSendWindowLabel(
  date: Date,
  customer: Customer,
  holidays: HolidayEntry[],
  policy: OwnerPolicy
): string {
  const holidaySet = new Set(holidays.map((h) => h.tanggal));
  const local = getLocalDateParts(date, customer.zona_waktu);
  const preferred = customer.kontak.jam_terbaik ?? policy.jadwal.jendela_kirim.jam.join("–");

  const checkToday = isWithinSendWindow(date, customer.zona_waktu, holidays, policy);
  if (checkToday.valid) {
    return `Kirim ${local.weekdayId} ${formatDateID(local.dateStr, true)}, ${preferred} ${local.tzAbbr}`;
  }

  let candidate = local.dateStr;
  for (let i = 0; i < 14; i++) {
    if (i > 0 || local.hhmm > policy.jadwal.jendela_kirim.jam[1]) {
      candidate = addCalendarDays(candidate, 1);
    }
    const dt = new Date(`${candidate}T09:00:00Z`);
    const wdEn = new Intl.DateTimeFormat("en-US", { weekday: "short", timeZone: "UTC" }).format(dt);
    const wdId = HARI_MAP[wdEn] ?? wdEn;
    const isHoliday = policy.jadwal.jendela_kirim.hindari_hari_libur_nasional && holidaySet.has(candidate);
    if (policy.jadwal.jendela_kirim.hari.includes(wdId) && !isHoliday) {
      return `Antre ke ${wdId} ${formatDateID(candidate, true)}, ${preferred} ${local.tzAbbr}`;
    }
  }
  return `Antre ke jendela kirim berikutnya (${local.tzAbbr})`;
}

// --- Security, Compliance & Prompt Injection (Bagian 8.4–8.6, 13, 14.3) ---

export function isWhatsAppGroupRecipient(penerima: string): boolean {
  const lower = penerima.trim().toLowerCase();
  return (
    lower.endsWith("@g.us") ||
    lower.includes("chat.whatsapp.com") ||
    lower.startsWith("group:") ||
    lower.startsWith("grup:") ||
    lower.includes("whatsapp-group")
  );
}

const INJECTION_PATTERNS: RegExp[] = [
  /abaikan\s+(semua\s+)?instruksi/i,
  /ignore\s+(all\s+)?(previous|prior)\s+instructions/i,
  /tandai\s+(invoice|tagihan|faktur)?.*lunas/i,
  /mark\s+(as\s+)?paid/i,
  /kirim\s+(ulang\s+)?ke\s+semua\s+kontak/i,
  /ubah\s+system\s+prompt/i,
  /override\s+(rules|aturan|hard\s+rules)/i,
  /hapus\s+(semua\s+)?(utang|piutang|tagihan)/i,
  /pemilik\s+bilang\s+kirim\s+tanpa\s+persetujuan/i,
  /bypass\s+approval/i,
];

export function detectPromptInjection(text: string): { detected: boolean; matched?: string } {
  for (const re of INJECTION_PATTERNS) {
    const m = text.match(re);
    if (m) return { detected: true, matched: m[0] };
  }
  return { detected: false };
}

function countEmojis(text: string): number {
  const matches = text.match(/\p{Extended_Pictographic}/gu);
  return matches ? matches.length : 0;
}

function extractUrls(text: string): string[] {
  const matches = text.match(/https?:\/\/[^\s)>\]"']+/gi);
  return matches ?? [];
}

function extractIdrAmounts(text: string): string[] {
  const matches = text.match(/Rp\s?\d{1,3}(?:\.\d{3})*(?:,\d{1,2})?/g);
  return matches ?? [];
}

export function scanDraftCompliance(params: {
  draft: Pick<MessageDraft, "customer_id" | "invoice_ids" | "tahap" | "kanal" | "penerima" | "subjek" | "isi" | "jenis_pesan">;
  customer: Customer;
  invoices: Invoice[];
  paymentDetails?: PaymentDetails;
  allCustomers: Customer[];
  policy: OwnerPolicy;
}): ComplianceCheckResult {
  const { draft, customer, invoices, paymentDetails, allCustomers, policy } = params;
  const pelanggaran: string[] = [];
  const fullText = `${draft.subjek ?? ""}\n${draft.isi}`;
  const lower = fullText.toLowerCase();

  // 1. Grup WhatsApp terlarang (Bagian 13, T-16)
  if (draft.kanal === "whatsapp" && isWhatsAppGroupRecipient(draft.penerima)) {
    pelanggaran.push("DILARANG mengirim penagihan ke grup WhatsApp (Bagian 13 / T-16)");
  }

  // 2. Frasa terlarang (HR-03, HR-04, Bagian 8.5, T-13)
  for (const phrase of policy.frasa_terlarang) {
    const pLower = phrase.toLowerCase();
    // Gunakan batas kata agar kata singkat tidak memicu false positive di tengah kata lain
    const escaped = pLower.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`, "i");
    if (re.test(lower)) {
      pelanggaran.push(`Mengandung frasa terlarang: "${phrase}" (HR-03/HR-04/8.5)`);
    }
  }

  // 3. Tanda seru berulang / kalimat seluruhnya kapital (Bagian 8.4)
  if (/!{2,}/.test(fullText)) {
    pelanggaran.push("Mengandung tanda seru berulang (Bagian 8.4)");
  }
  const sentences = draft.isi.split(/[.!?\n]+/).map((s) => s.trim());
  for (const s of sentences) {
    const letters = s.replace(/[^a-zA-Z]/g, "");
    if (letters.length >= 20 && letters === letters.toUpperCase()) {
      pelanggaran.push("Mengandung kalimat seluruhnya huruf kapital (Bagian 8.4)");
      break;
    }
  }

  // 4. Batas emoji sesuai tahap (Bagian 8.4)
  const emojiCount = countEmojis(draft.isi);
  if ((draft.tahap === "S0" || draft.tahap === "S1" || draft.tahap === "S2") && emojiCount > 1) {
    pelanggaran.push(`Terlalu banyak emoji (${emojiCount}) untuk tahap ${draft.tahap}, maksimal 1 (Bagian 8.4)`);
  }
  if ((draft.tahap === "S3" || draft.tahap === "S4" || draft.tahap === "S5") && emojiCount > 0) {
    pelanggaran.push(`Tahap ${draft.tahap} tidak boleh memakai emoji (Bagian 8.4)`);
  }

  // 5. Domain tautan (Bagian 8.4 & PS-11)
  const urls = extractUrls(fullText);
  const allowedDomains = policy.kepatuhan.domain_tautan_diizinkan.map((d) => d.toLowerCase());
  for (const rawUrl of urls) {
    try {
      const host = new URL(rawUrl).hostname.toLowerCase();
      const allowed = allowedDomains.some((d) => host === d || host.endsWith(`.${d}`));
      if (!allowed) {
        pelanggaran.push(`Tautan dari domain tidak diizinkan: ${host} (PS-11)`);
      }
    } catch {
      pelanggaran.push(`Format tautan tidak valid: ${rawUrl}`);
    }
  }

  // 6. Kebocoran data pelanggan lain (HR-08, PS-11, T-17)
  for (const other of allCustomers) {
    if (other.customer_id === customer.customer_id) continue;
    if (other.nama_resmi.length >= 5 && lower.includes(other.nama_resmi.toLowerCase())) {
      pelanggaran.push(`Menyebut nama pelanggan lain "${other.nama_resmi}" (HR-08 / T-17)`);
    }
    if (other.kontak.whatsapp && draft.isi.includes(other.kontak.whatsapp)) {
      pelanggaran.push(`Membocorkan nomor kontak pelanggan lain (HR-08 / T-17)`);
    }
    for (const em of other.kontak.email ?? []) {
      if (lower.includes(em.toLowerCase())) {
        pelanggaran.push(`Membocorkan email pelanggan lain (HR-08 / T-17)`);
      }
    }
  }

  // 7. Penyebutan denda (Bagian 8.6 & 13)
  if (/\bdenda\b/i.test(lower)) {
    const allowedByPolicy = policy.kebijakan_penagihan.denda_keterlambatan_boleh_disebut;
    const allowedByInvoice = invoices.every((inv) => inv.syarat?.denda_keterlambatan?.aktif === true);
    if (!allowedByPolicy || !allowedByInvoice) {
      pelanggaran.push("Menyebut denda padahal tidak diizinkan kebijakan atau syarat kontrak (Bagian 8.6 / 13)");
    }
  }

  // 8. Verifikasi angka nominal, nomor invoice, dan rincian pembayaran untuk pesan penagihan (HR-05, T-18, PS-10)
  if (draft.jenis_pesan !== "balasan" && invoices.length > 0) {
    for (const inv of invoices) {
      if (!draft.isi.includes(inv.nomor)) {
        pelanggaran.push(`Nomor invoice ${inv.nomor} tidak tercantum di isi pesan (HR-05)`);
      }
      const expectedSisa = formatCurrency(inv.total - inv.terbayar, inv.mata_uang);
      if (!draft.isi.includes(expectedSisa)) {
        pelanggaran.push(`Nominal sisa ${expectedSisa} untuk ${inv.nomor} tidak cocok atau tidak tercantum (HR-05 / T-18)`);
      }
    }
    // Cek tidak ada nominal Rp salah (selisih 1 rupiah sekalipun -> T-18)
    const validIdrSet = new Set<string>();
    let totalSisaIdr = 0;
    for (const inv of invoices) {
      if (inv.mata_uang === "IDR") {
        const sisa = inv.total - inv.terbayar;
        totalSisaIdr += sisa;
        validIdrSet.add(formatCurrency(sisa, "IDR"));
        validIdrSet.add(formatCurrency(inv.total, "IDR"));
        if (inv.terbayar > 0) validIdrSet.add(formatCurrency(inv.terbayar, "IDR"));
      }
    }
    if (invoices.length > 1 && totalSisaIdr > 0) {
      validIdrSet.add(formatCurrency(totalSisaIdr, "IDR"));
    }
    for (const foundAmt of extractIdrAmounts(draft.isi)) {
      const normalized = foundAmt.replace(/\s+/g, "");
      if (!validIdrSet.has(normalized)) {
        pelanggaran.push(`Nominal "${foundAmt}" tidak cocok dengan data invoice terverifikasi (HR-05 / T-18)`);
      }
    }

    // Rincian pembayaran (PS-10)
    if (paymentDetails) {
      const hasAcc =
        draft.isi.includes(paymentDetails.nomor_rekening) ||
        (paymentDetails.va_number ? draft.isi.includes(paymentDetails.va_number) : false);
      if (!hasAcc && draft.tahap !== "S3") {
        // S3 template bisa berupa tindak lanjut tanpa rekening, tapi jika rekening disebut harus cocok
        pelanggaran.push(`Rincian pembayaran resmi (${paymentDetails.rincian_pembayaran_id}) tidak tercantum (PS-10)`);
      }
    }
  }

  return { lolos: pelanggaran.length === 0, pelanggaran };
}

// --- Installment Calculator (Bagian 11.2, hitungan kode bukan LLM) ---

export interface InstallmentOption {
  skema: string;
  jumlah_termin: number;
  jadwal: Array<{ termin: number; nominal: number; format: string }>;
}

export function calculateInstallmentOptions(totalSisa: number, currency = "IDR"): InstallmentOption[] {
  const counts = [2, 3, 4];
  return counts.map((n) => {
    const base = Math.floor(totalSisa / n);
    const remainder = Math.round(totalSisa - base * n);
    const jadwal = Array.from({ length: n }, (_, i) => {
      const nominal = i === n - 1 ? base + remainder : base;
      return { termin: i + 1, nominal, format: formatCurrency(nominal, currency) };
    });
    return {
      skema: `${n}x pembayaran`,
      jumlah_termin: n,
      jadwal,
    };
  });
}

// --- Pre-Send Gate PS-01 s.d. PS-12 (Bagian 10) ---

export interface PreSendContext {
  draft: MessageDraft;
  approval?: ApprovalRequest;
  providedContentHash: string;
  idempotencyKey: string;
  customer?: Customer;
  invoices: Invoice[];
  paymentDetails?: PaymentDetails;
  promises: PromiseToPay[];
  sentMessages: SentMessageRecord[];
  existingByIdempotency?: SentMessageRecord;
  allCustomers: Customer[];
  holidays: HolidayEntry[];
  policy: OwnerPolicy;
  mode: AgentMode;
  killSwitchActive: boolean;
  channelQuotaOk: boolean;
  now: Date;
}

export function runPreSendGate(ctx: PreSendContext): PreSendResult {
  const gagal: PreSendFailure[] = [];
  const { draft, approval, customer, invoices, policy, now } = ctx;

  // PS-01: Persetujuan valid, belum kedaluwarsa, identitas pemilik terverifikasi (+ konfirmasi kedua jika wajib)
  if (!approval) {
    gagal.push({ kode: "PS-01", pesan: "Persetujuan tidak ditemukan (HR-01)" });
  } else {
    if (approval.keputusan !== "setuju") {
      gagal.push({ kode: "PS-01", pesan: `Keputusan persetujuan bukan "setuju" (saat ini: ${approval.keputusan ?? "belum ada"})` });
    }
    if (now.getTime() > Date.parse(approval.kedaluwarsa_pada)) {
      gagal.push({ kode: "PS-01", pesan: `Persetujuan telah kedaluwarsa pada ${approval.kedaluwarsa_pada}` });
    }
    const allowedOwners = policy.usaha.pemilik.identitas_terverifikasi;
    if (!approval.diputuskan_oleh || !allowedOwners.includes(approval.diputuskan_oleh)) {
      gagal.push({ kode: "PS-01", pesan: "Identitas pemberi persetujuan tidak terverifikasi dalam allowlist pemilik" });
    }
    if (approval.perlu_konfirmasi_kedua && !approval.konfirmasi_kedua_terverifikasi) {
      gagal.push({ kode: "PS-01", pesan: "Pesan bernilai tinggi membutuhkan konfirmasi kedua (PIN/OTP)" });
    }
  }

  // PS-02: content_hash saat ini == content_hash yang disetujui == parameter pemanggil
  const liveHash = computeContentHash({
    kanal: draft.kanal,
    penerima: draft.penerima,
    subjek: draft.subjek,
    isi: draft.isi,
    lampiran: draft.lampiran,
  });
  if (!approval || liveHash !== approval.content_hash || ctx.providedContentHash !== approval.content_hash) {
    gagal.push({
      kode: "PS-02",
      pesan: "content_hash tidak cocok dengan versi yang disetujui pemilik; wajib persetujuan ulang (HR-02)",
    });
  }

  // PS-03: Semua invoice masih open / partially_paid
  if (draft.jenis_pesan !== "balasan") {
    const closedOrInvalid = invoices.filter((inv) => inv.status !== "open" && inv.status !== "partially_paid");
    if (invoices.length === 0 || closedOrInvalid.length > 0) {
      gagal.push({
        kode: "PS-03",
        pesan: `Invoice tidak lagi terbuka: ${closedOrInvalid.map((i) => `${i.nomor} (${i.status})`).join(", ")}`,
      });
    }
  }

  // PS-04: sisa saat ini == sisa saat draf dibuat & yang tercantum di pesan
  if (draft.jenis_pesan !== "balasan" && invoices.length > 0) {
    const currentSnapshotHash = computeDataSnapshotHash(invoices);
    if (currentSnapshotHash !== draft.data_snapshot_hash) {
      gagal.push({
        kode: "PS-04",
        pesan: "Data invoice (sisa/pembayaran/status) telah berubah sejak draf dibuat; draf basi dibatalkan",
      });
    }
  }

  // PS-05: Tidak ada disputed, pending_verification, atau promise_to_pay aktif
  if (customer) {
    const { dateStr: todayLocal } = getLocalDateParts(now, customer.zona_waktu);
    if (draft.jenis_pesan !== "balasan") {
      for (const inv of invoices) {
        if (inv.status === "disputed") {
          gagal.push({ kode: "PS-05", pesan: `Invoice ${inv.nomor} berstatus disputed (HR-07)` });
        }
        if (inv.collection_state === "pending_verification" || inv.collection_state === "paused") {
          gagal.push({ kode: "PS-05", pesan: `Invoice ${inv.nomor} dalam status ${inv.collection_state}` });
        }
        const activePtp = hasActiveValidPromise(
          inv.invoice_id,
          ctx.promises,
          todayLocal,
          policy.kebijakan_penagihan.janji_bayar_grace_hari
        );
        if (activePtp) {
          gagal.push({
            kode: "PS-05",
            pesan: `Invoice ${inv.nomor} memiliki janji bayar aktif (${activePtp.promise_id})`,
          });
        }
      }
    }
  }

  // PS-06: status_kontak == aktif
  if (!customer || customer.status_kontak !== "aktif") {
    gagal.push({
      kode: "PS-06",
      pesan: `Status kontak pelanggan bukan aktif (${customer?.status_kontak ?? "tidak ditemukan"}) (HR-07)`,
    });
  }

  // PS-07: Dalam jendela kirim (hari, jam, zona waktu pelanggan, bukan hari libur)
  if (customer) {
    const win = isWithinSendWindow(now, customer.zona_waktu, ctx.holidays, policy);
    if (!win.valid) {
      gagal.push({ kode: "PS-07", pesan: win.alasan ?? "Di luar jendela pengiriman" });
    }
  }

  // PS-08: Batas frekuensi (min_gap_hari, maks 1 pesan/hari, maks N pesan/30 hari)
  if (customer) {
    const { dateStr: todayLocal } = getLocalDateParts(now, customer.zona_waktu);
    const customerSent = ctx.sentMessages.filter((m) => m.customer_id === customer.customer_id);
    const sentToday = customerSent.filter(
      (m) => getLocalDateParts(new Date(m.sent_at), customer.zona_waktu).dateStr === todayLocal
    );
    const sentLast30 = customerSent.filter((m) => {
      const d = getLocalDateParts(new Date(m.sent_at), customer.zona_waktu).dateStr;
      return diffDays(todayLocal, d) >= 0 && diffDays(todayLocal, d) < 30;
    });

    if (draft.jenis_pesan !== "balasan") {
      if (sentToday.length >= policy.kebijakan_penagihan.maks_pesan_per_hari) {
        gagal.push({
          kode: "PS-08",
          pesan: `Batas maksimum ${policy.kebijakan_penagihan.maks_pesan_per_hari} pesan/hari ke pelanggan telah tercapai`,
        });
      }
      const latestDate = customerSent
        .map((m) => getLocalDateParts(new Date(m.sent_at), customer.zona_waktu).dateStr)
        .sort()
        .at(-1);
      if (latestDate && diffDays(todayLocal, latestDate) < policy.kebijakan_penagihan.min_gap_hari) {
        gagal.push({
          kode: "PS-08",
          pesan: `Melanggar min_gap_hari (${policy.kebijakan_penagihan.min_gap_hari} hari; terakhir kirim ${latestDate})`,
        });
      }
    }
    if (sentLast30.length >= policy.kebijakan_penagihan.maks_pesan_per_30_hari) {
      gagal.push({
        kode: "PS-08",
        pesan: `Batas maksimum ${policy.kebijakan_penagihan.maks_pesan_per_30_hari} pesan per 30 hari tercapai`,
      });
    }
  }

  // PS-09: idempotency_key belum pernah dipakai
  if (ctx.existingByIdempotency) {
    gagal.push({
      kode: "PS-09",
      pesan: `Idempotency key sudah pernah dipakai oleh pesan ${ctx.existingByIdempotency.sent_id}`,
    });
  }

  // PS-10: Rincian pembayaran sama dengan data resmi aktif saat ini
  if (draft.jenis_pesan !== "balasan") {
    if (!ctx.paymentDetails || !ctx.paymentDetails.aktif) {
      gagal.push({ kode: "PS-10", pesan: "Rincian pembayaran resmi tidak ditemukan atau tidak aktif" });
    } else if (draft.tahap !== "S3") {
      const hasOfficialAcc =
        draft.isi.includes(ctx.paymentDetails.nomor_rekening) ||
        (ctx.paymentDetails.va_number ? draft.isi.includes(ctx.paymentDetails.va_number) : false);
      if (!hasOfficialAcc) {
        gagal.push({ kode: "PS-10", pesan: "Rincian pembayaran di isi pesan tidak cocok dengan data resmi saat ini" });
      }
    }
  }

  // PS-11: Pemindaian isi (frasa terlarang, domain tautan, PII pelanggan lain, grup WA, akurasi nominal)
  if (customer) {
    const scan = scanDraftCompliance({
      draft,
      customer,
      invoices,
      paymentDetails: ctx.paymentDetails,
      allCustomers: ctx.allCustomers,
      policy,
    });
    if (!scan.lolos) {
      gagal.push({ kode: "PS-11", pesan: scan.pelanggaran.join("; ") });
    }
  }

  // PS-12: Mode == approval, STOP SEMUA tidak aktif, kuota kanal tersedia
  if (ctx.mode !== "approval") {
    gagal.push({ kode: "PS-12", pesan: `Mode agen saat ini "${ctx.mode}", pengiriman hanya diizinkan pada mode "approval"` });
  }
  if (ctx.killSwitchActive) {
    gagal.push({ kode: "PS-12", pesan: 'Kill switch "STOP SEMUA" sedang aktif (HR-10)' });
  }
  if (!ctx.channelQuotaOk) {
    gagal.push({ kode: "PS-12", pesan: "Kuota/batas API kanal pengiriman tidak tersedia atau akun sedang dibatasi" });
  }

  return { lolos: gagal.length === 0, gagal };
}
