# Agen Penagihan Piutang

Sistem agen penagihan piutang berbasis **TypeScript / Node.js** dengan **Dasbor Web Persetujuan Pemilik**, logika penagihan deterministik, gerbang pra-kirim `PS-01`–`PS-12`, log audit *append-only*, dan 22 kasus uji wajib (`T-01`–`T-22`).

## Prinsip Desain Utama

- **Pemisahan Deterministik vs Penyusunan Pesan:** Perhitungan nominal (`sisa = total - terbayar`), aging lintas zona waktu pelanggan (WIB/WITA/WIT), pengecualian, skor prioritas `0–100`, tangga eskalasi `S0`–`S5+`, hashing, dan gerbang pra-kirim dijalankan sepenuhnya oleh kode deterministik.
- **Persetujuan Eksplisit Pemilik (`HR-01` & `HR-02`):** Tidak ada mode `auto_send`. Setiap pesan keluar hanya dikirim melalui satu jalur tunggal (`send_message`) setelah disetujui pemilik terverifikasi dan lolos verifikasi `content_hash` serta `data_snapshot_hash`.
- **Gerbang Pra-Kirim `PS-01`–`PS-12`:** Dijalankan tepat sebelum pengiriman untuk mencegah kirim ke invoice yang baru dibayar, berstatus `disputed`/`opt_out`, di luar jendela kirim (Minggu/hari libur nasional), melanggar batas frekuensi, duplikat (`idempotency_key`), bocor data pelanggan lain, atau saat *kill switch* `STOP SEMUA` aktif.
- **Pertahanan *Prompt Injection* (`HR-09`):** Seluruh balasan pelanggan dan nama lampiran diperlakukan sebagai data tidak tepercaya dan diblokir bila mengandung pola instruksi injeksi.
- **Audit Log *Append-Only* (`HR-11`):** Dilindungi trigger SQLite agar catatan audit tidak dapat diubah atau dihapus, dengan masking PII otomatis untuk nomor telepon dan email.

## Prasyarat

- **Node.js `>= 24.0.0`** (menggunakan fitur bawaan `node:sqlite`, eksekusi TypeScript native, `node:http`, dan `node:test`).

## Cara Menjalankan

```bash
# 1. Pasang dependensi minimal
npm install

# 2. Jalankan pemeriksaan tipe & seluruh 27 pengujian otomatis (T-01..T-22 + kriteria 19.2)
npm run typecheck
npm test

# 3. (Opsional) Reset database demo ke skenario awal (2 Desember 2026)
npm run seed

# 4. Jalankan server Dasbor Web Persetujuan Pemilik
npm start
```

Buka dasbor di **http://127.0.0.1:3000**.

### Variabel Lingkungan (Opsional)

| Variabel | Default | Keterangan |
|---|---|---|
| `PORT` | `3000` | Port HTTP dasbor lokal |
| `DB_PATH` | `data/penagihan.sqlite` | Lokasi file database SQLite |
| `OWNER_APPROVAL_PIN` | `2026` *(khusus sandbox)* | PIN konfirmasi kedua untuk tagihan ≥ `ambang_persetujuan_kuat` |
| `DEMO_NOW` | `2026-12-02T09:05:00+07:00` | Waktu simulasi untuk reproduksi skenario End-to-End Bagian 18 |

## Fitur Dasbor Web

1. **Antrian Persetujuan:** Kartu persetujuan urut skor prioritas, pratinjau teks kartu lengkap, aksi `SETUJU` (dengan PIN untuk nominal ≥ Rp25jt), `UBAH`, `EDIT`, `TUNDA`, `TOLAK`, `LEWATI PELANGGAN`, serta `SETUJU SEMUA S1 S2` khusus risiko rendah.
2. **Perintah Cepat Pemilik & *Kill Switch*:** Mendukung perintah teks Bagian 9.3 (`SETUJU`, `UBAH`, `EDIT`, `TOLAK`, `TUNDA`, `LEWATI`, `SETUJU SEMUA S1 S2`, `STOP SEMUA`, `LANJUT`) serta tombol darurat `STOP SEMUA`.
3. **Perlu Keputusan Pemilik:** Menangani eskalasi `S5` (H+45/60), sengketa, permintaan perpanjangan, cicilan hitungan kode, verifikasi transfer, `opt_out`, dan deteksi *prompt injection*.
4. **Piutang & Pelanggan:** Tabel aging deterministik, status invoice, kontak termasking, dan kontrol pembekuan pelanggan.
5. **Simulasi Balasan & Mutasi Bank:** Uji klasifikasi 13 niat balasan pelanggan serta pencatatan pembayaran dari sumber akuntansi yang otomatis membatalkan draf tertunda terkait (`PS-03`/`PS-04`).
6. **Laporan & Log Audit:** Ringkasan harian Bagian 15.1, metrik mingguan (DSO, CEI, performa tahap, 10 piutang terbesar), dan log audit *append-only*.

## Struktur Proyek

```text
├── config.yaml                 # Konfigurasi kebijakan, jadwal, tahap, & ambang (sandbox)
├── frasa_terlarang.txt         # Daftar frasa terlarang (HR-03/HR-04/Bagian 8.5)
├── src/
│   ├── types.ts                # Model data TypeScript (Bagian 4)
│   ├── config.ts               # Loader config.yaml & frasa_terlarang.txt
│   ├── db.ts                   # SQLite store, trigger append-only, & data simulasi
│   ├── deterministic.ts        # Aging, skor, segmentasi, kepatuhan, & PS-01..PS-12
│   ├── tools.ts                # Tools Tier T0–T3, jalur tunggal send_message, & laporan
│   ├── agent.ts                # Penyusun draf, siklus harian, 13 niat balasan, rekonsiliasi
│   ├── server.ts               # HTTP API & static server Dasbor Web
│   └── seed-cli.ts             # Utilitas reset & seed database demo
├── public/                     # Antarmuka Dasbor Web (HTML/CSS/JS modern, tanpa bundler)
└── tests/
    └── golden.test.ts          # 22 kasus uji wajib (T-01..T-22) + uji kriteria Bagian 19.2
```

## Catatan Sebelum Produksi

Proyek ini berjalan dalam mode **sandbox/simulasi** menggunakan data fiktif (*Maju Jaya Teknik*), adapter mock WhatsApp/Email, dan PIN demo `2026`. Sebelum digunakan pada operasional nyata:

- Lengkapi seluruh parameter bisnis nyata (identitas usaha, rekening/VA/QRIS resmi, ambang nominal, jadwal, dan kalender libur) pada `config.yaml`.
- Ganti adapter mock dengan penyedia **WhatsApp Business Platform resmi** (beserta template terdaftar Meta) dan server email dengan **DKIM/SPF/DMARC**.
- Hubungkan sumber data invoice/mutasi baca-saja dari sistem akuntansi/ERP Anda.
- Tambahkan autentikasi sesi/HTTPS pada dasbor web dan simpan seluruh kredensial/PIN di *secret manager* (jangan pernah di-commit ke Git).
- Lakukan tinjauan hukum atas template teguran `S3`/`S4` dan kepatuhan **UU PDP**.

## Author & Owner

**Nur Hidayat Surya Pamungkas**

## Lisensi

Proyek ini dilisensikan di bawah [MIT License](./LICENSE) — © 2026 Nur Hidayat Surya Pamungkas.
