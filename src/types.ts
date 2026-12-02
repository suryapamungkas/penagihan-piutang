export type Channel = "whatsapp" | "email" | "sms" | "surat_fisik";

export type AgentMode = "shadow" | "approval" | "paused";

export type Stage = "S0" | "S1" | "S2" | "S3" | "S4" | "S5";

export type Segment =
  | "vip_loyal"
  | "reguler"
  | "sering_telat"
  | "baru"
  | "korporasi"
  | "perorangan_umkm"
  | "institusi_pemerintah"
  | "risiko_tinggi"
  | "bersengketa";

export type AgingBucket =
  | "belum_jatuh_tempo"
  | "pra_jatuh_tempo"
  | "jatuh_tempo_hari_ini"
  | "A_1_7"
  | "B_8_14"
  | "C_15_30"
  | "D_31_45"
  | "E_46_60"
  | "F_gt_60";

export type RiskLevel = "rendah" | "sedang" | "tinggi";

export type ContactStatus =
  | "aktif"
  | "opt_out"
  | "dibekukan_pemilik"
  | "nomor_tidak_valid";

export type InvoiceStatus =
  | "open"
  | "partially_paid"
  | "paid"
  | "void"
  | "credited"
  | "disputed"
  | "written_off";

export type CollectionState =
  | "none"
  | "reminder_scheduled"
  | "awaiting_approval"
  | "awaiting_response"
  | "promise_to_pay"
  | "pending_verification"
  | "paused"
  | "escalated_to_owner"
  | "closed";

export type DraftStatus =
  | "draft"
  | "pending_approval"
  | "approved"
  | "rejected"
  | "expired"
  | "cancelled"
  | "sending"
  | "sent"
  | "delivered"
  | "read"
  | "replied"
  | "failed";

export type ApprovalDecision =
  | "setuju"
  | "ubah"
  | "tolak"
  | "tunda"
  | "lewati_pelanggan";

export type ReplyIntent =
  | "sudah_bayar"
  | "janji_bayar_spesifik"
  | "janji_bayar_tidak_spesifik"
  | "minta_perpanjangan"
  | "minta_cicilan"
  | "sengketa"
  | "minta_dokumen"
  | "salah_alamat"
  | "opt_out"
  | "kasar_atau_mengancam"
  | "meminta_pihak_lain"
  | "tidak_relevan"
  | "lainnya";

export type PreSendCode =
  | "PS-01"
  | "PS-02"
  | "PS-03"
  | "PS-04"
  | "PS-05"
  | "PS-06"
  | "PS-07"
  | "PS-08"
  | "PS-09"
  | "PS-10"
  | "PS-11"
  | "PS-12";

export type HardRuleId =
  | "HR-01"
  | "HR-02"
  | "HR-03"
  | "HR-04"
  | "HR-05"
  | "HR-06"
  | "HR-07"
  | "HR-08"
  | "HR-09"
  | "HR-10"
  | "HR-11"
  | "HR-12";

export type TimeZone = "Asia/Jakarta" | "Asia/Makassar" | "Asia/Jayapura";

export interface Customer {
  customer_id: string;
  nama_resmi: string;
  nama_panggilan_pic: string;
  jabatan_pic?: string;
  sapaan: "Bapak" | "Ibu" | "Kak" | "Bapak/Ibu";
  tipe: "perorangan" | "umkm" | "korporasi" | "institusi_pemerintah";
  lama_pelanggan_bulan: number;
  segmen: Segment[];
  kontak: {
    whatsapp?: string;
    email?: string[];
    jam_terbaik?: string;
    bahasa: "id" | "en";
  };
  zona_waktu: TimeZone;
  status_kontak: ContactStatus;
  catatan_pemilik?: string;
  riwayat: {
    jumlah_invoice_12bln: number;
    rata_rata_hari_telat: number;
    pct_dibayar_tepat_waktu: number;
    janji_bayar_diingkari: number;
    telat_6_terakhir?: number;
  };
}

export interface Invoice {
  invoice_id: string;
  nomor: string;
  customer_id: string;
  tanggal_terbit: string; // ISO YYYY-MM-DD
  jatuh_tempo: string;    // ISO YYYY-MM-DD
  mata_uang: "IDR" | string;
  total: number;
  terbayar: number;
  sisa: number;           // total - terbayar (selalu dihitung kode)
  status: InvoiceStatus;
  syarat?: {
    termin?: string;
    denda_keterlambatan?: { aktif: boolean; rumus?: string };
  };
  nomor_po?: string;
  faktur_pajak?: string;
  tautan_invoice?: string;
  rincian_pembayaran_id: string;
  collection_state: CollectionState;
  tahap_terakhir?: Stage;
  terakhir_dihubungi?: string;
  tunda_sampai?: string;
}

export interface PaymentDetails {
  rincian_pembayaran_id: string;
  nama_bank: string;
  nomor_rekening: string;
  atas_nama: string;
  va_number?: string;
  qris_info?: string;
  aktif: boolean;
}

export interface PaymentRecord {
  payment_id: string;
  invoice_id?: string;
  customer_id: string;
  tanggal: string;
  nominal: number;
  mata_uang: string;
  referensi: string;
  nama_pengirim: string;
  status_rekonsiliasi: "tercatat" | "usulan_cocok" | "tidak_teralokasi" | "mencurigakan";
}

export interface MessageDraft {
  draft_id: string;
  customer_id: string;
  invoice_ids: string[];
  tahap: Stage;
  kanal: Channel;
  penerima: string;
  subjek?: string;
  isi: string;
  lampiran?: string[];
  content_hash: string;
  alasan_draft: string;
  risiko: RiskLevel;
  skor_prioritas: number;
  status: DraftStatus;
  dibuat_pada: string;
  data_snapshot_hash: string;
  jenis_pesan?: "penagihan" | "balasan";
  sumber_balasan_id?: string;
  jendela_kirim_label?: string;
  scheduled_for?: string;
  retry_count?: number;
  reminder_count?: number;
  last_reminded_at?: string;
  failure_reason?: string;
}

export interface ApprovalRequest {
  approval_id: string;
  draft_id: string;
  content_hash: string;
  diajukan_pada: string;
  kedaluwarsa_pada: string;
  keputusan?: ApprovalDecision;
  diputuskan_oleh?: string;
  diputuskan_pada?: string;
  teks_final_jika_diubah?: string;
  alasan_keputusan?: string;
  perlu_konfirmasi_kedua: boolean;
  konfirmasi_kedua_terverifikasi?: boolean;
  metode?: "individual" | "batch";
}

export interface PromiseToPay {
  promise_id: string;
  customer_id: string;
  invoice_ids: string[];
  tanggal_janji: string | null;
  jendela_perkiraan?: { dari: string; sampai: string };
  nominal_janji?: number;
  sumber_pesan_id: string;
  status: "aktif" | "ditepati" | "diingkari" | "diperbarui";
  dibuat_pada: string;
}

export interface AuditEvent {
  event_id: string;
  waktu: string;
  aktor: "agent" | "owner" | "system" | "customer";
  jenis: string;
  entitas: { tipe: string; id: string };
  ringkasan: string;
  rujukan_aturan?: string[];
  detail_termasking?: Record<string, unknown>;
}

export interface OwnerFlag {
  flag_id: string;
  dibuat_pada: string;
  prioritas: "rendah" | "sedang" | "tinggi";
  kategori: string;
  customer_id?: string;
  invoice_ids?: string[];
  ringkasan: string;
  usulan: string[];
  status: "terbuka" | "selesai";
  keputusan_pemilik?: string;
}

export interface FollowupSchedule {
  followup_id: string;
  invoice_id: string;
  customer_id: string;
  tanggal: string;
  tujuan: string;
  status: "terjadwal" | "selesai" | "dibatalkan";
}

export interface InboundReply {
  reply_id: string;
  customer_id: string;
  invoice_ids: string[];
  kanal: Channel;
  pengirim: string;
  diterima_pada: string;
  teks: string;
  lampiran?: string[];
  intent?: ReplyIntent;
  confidence?: number;
  upaya_injeksi_terduga?: boolean;
  ringkasan_tindakan?: string;
}

export interface HolidayEntry {
  tanggal: string; // YYYY-MM-DD
  nama: string;
  jenis: "libur_nasional" | "cuti_bersama";
}

export interface StageConfig {
  hari: number;
  aktif: boolean;
  untuk_segmen?: Segment[];
  kanal?: Channel[];
  batch_boleh?: boolean;
  review_isi_wajib?: boolean;
  aksi?: string;
}

export interface OwnerPolicy {
  agent: {
    nama: string;
    mode: AgentMode;
    bahasa_default: "id" | "en";
    zona_waktu_default: TimeZone;
  };
  usaha: {
    nama: string;
    penandatangan: string;
    jabatan: string;
    pemilik: {
      nama: string;
      kontak_publik: string;
      kanal_persetujuan: string;
      identitas_terverifikasi: string[];
    };
  };
  jadwal: {
    sinkronisasi_cron: string;
    laporan_harian: string;
    laporan_mingguan: string;
    jendela_kirim: {
      hari: string[];
      jam: [string, string];
      hindari_hari_libur_nasional: boolean;
      kalender_libur_sumber: string;
    };
  };
  kebijakan_penagihan: {
    min_gap_hari: number;
    maks_pesan_per_hari: number;
    maks_pesan_per_30_hari: number;
    ambang_nominal_minimum: number;
    ambang_persetujuan_kuat: number;
    janji_bayar_grace_hari: number;
    jeda_verifikasi_pembayaran_hari_kerja: number;
    denda_keterlambatan_boleh_disebut: boolean;
    tahap: Record<Stage, StageConfig>;
  };
  persetujuan: {
    ttl_jam: number;
    pengingat_setelah_jam_kerja: number;
    maks_pengingat: number;
    batch_hanya_untuk: Stage[];
    batch_hanya_risiko: RiskLevel[];
  };
  kanal: {
    whatsapp: { penyedia: string; gunakan_template_terdaftar: boolean };
    email: { pengirim: string; dkim_spf_dmarc: boolean };
  };
  kepatuhan: {
    frasa_terlarang_file: string;
    domain_tautan_diizinkan: string[];
    retensi_bulan: number;
    masking_pii_di_log: boolean;
  };
  klasifikasi: {
    ambang_keyakinan_minimum: number;
  };
  keselamatan: {
    kill_switch_perintah: string;
    lanjut_perintah: string;
  };
  frasa_terlarang: string[];
}

export interface PreSendFailure {
  kode: PreSendCode;
  pesan: string;
}

export interface PreSendResult {
  lolos: boolean;
  gagal: PreSendFailure[];
}

export interface ComplianceCheckResult {
  lolos: boolean;
  pelanggaran: string[];
}

export interface DailyReport {
  tanggal: string;
  total_piutang_terbuka: number;
  total_terlambat: number;
  persen_terlambat: number;
  aging: {
    d1_7: number;
    d8_14: number;
    d15_30: number;
    d31_60: number;
    gt_60: number;
  };
  pembayaran_kemarin: { jumlah_invoice: number; nominal: number };
  menunggu_persetujuan: number;
  janji_jatuh_tempo_hari_ini: number;
  perlu_keputusan: number;
  tanpa_respons_14_hari: number;
  dibekukan_atau_opt_out: number;
  anomali: string[];
  teks_ringkasan: string;
}

export interface WeeklyReport {
  periode: string;
  dso_hari: number;
  cei_persen: number;
  persen_gt_30_hari: number;
  pesan_tanpa_persetujuan: number;
  pelanggaran_pra_kirim_lolos: number;
  tingkat_janji_ditepati: number;
  tingkat_persetujuan_tanpa_ubah: number;
  tingkat_edit_pemilik: number;
  tingkat_respons: number;
  top_10_piutang: Array<{
    customer_id: string;
    nama_resmi: string;
    jumlah_invoice: number;
    total_sisa: number;
    max_hari_terlambat: number;
  }>;
  performa_per_tahap: Array<{
    tahap: Stage;
    terkirim: number;
    dibalas: number;
  }>;
}
