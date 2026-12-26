# Brangkas Pribadi

APK brangkas foto terenkripsi (AES-256), disimpan di Google Drive kamu sendiri. Android 10 ke atas.

## Sekali saja
### 1. Secrets di GitHub
Settings → Secrets and variables → Actions → New repository secret:
- `KEYSTORE_BASE64`
- `KEYSTORE_PASSWORD`

Nilainya ada di file `rahasia-brangkas.txt`. Simpan file itu, jangan di-upload ke repo.

### 2. Google Cloud (https://console.cloud.google.com)
1. Buat project, lalu Enable **Google Drive API**.
2. **Google Auth Platform**: isi nama aplikasi dan email, Audience *External*, tambahkan emailmu di *Test users*.
3. **Clients** → Create client → **Android**
   - Package name: `com.brangkas.pribadi`
   - SHA-1: ada di `rahasia-brangkas.txt`

## Build dan pasang
Tab **Actions** → *Build APK* → *Run workflow*. Setelah hijau, unduh `brangkas.apk` dari **Releases** lalu pasang.

## Penting
- Lupa kata sandi = foto tidak bisa dipulihkan.
- Jangan ubah atau hapus folder `BrangkasPribadi` dan `vault.json` di Drive.
- PIN hanya untuk buka cepat di HP ini; 5 kali salah, PIN dihapus.
