<div align="center">

<img src="docs/assets/banner.svg" alt="Alacran Tweak Tool" width="100%">

<br>

[![İndir](https://img.shields.io/github/v/release/alacran-8/alacran-tweaking-tool?label=%C4%B0ndir&style=for-the-badge&color=880202)](https://github.com/alacran-8/alacran-tweaking-tool/releases/latest)
[![İndirme](https://img.shields.io/github/downloads/alacran-8/alacran-tweaking-tool/total?label=%C4%B0ndirme&style=for-the-badge&color=b8860b)](https://github.com/alacran-8/alacran-tweaking-tool/releases)
[![Lisans](https://img.shields.io/badge/Lisans-MIT-2b2b2b?style=for-the-badge)](LICENSE)
[![CI](https://img.shields.io/github/actions/workflow/status/alacran-8/alacran-tweaking-tool/ci.yml?branch=main&label=CI&style=for-the-badge)](https://github.com/alacran-8/alacran-tweaking-tool/actions/workflows/ci.yml)

**Türkçe** · [English](#-english) · [Geliştiricinin portfolyosu](https://dilsadseker.dev)

</div>

<br>

Oyun ve sistem ayarlarını tek bir pencereden, **ne yaptığını görerek** ve **istediğin an geri alarak** değiştir.<br>
Kurulum yok, gizli işlem yok — sadece tek bir `AlacranTweak.exe`.

<div align="center">
<img src="docs/assets/screenshot.png" alt="Alacran Tweak Tool ana ekran" width="88%">
</div>

<br>

> [!IMPORTANT]
> Bu sayfa **3.0** sürümünü anlatır. 3.0 henüz indirilebilir değil, kaynak kodu burada; **Releases** sayfasındaki son sürüm 2.0.

## ✨ Neler var?

<table>
<tr>
<td width="50%" valign="top">

### 🩺 Bilgisayarını tara
12 kontrol ve 5 hız testi, genelde 10 saniyede. İki puan verir: **Sağlık** (seni yavaşlatan ayarlar) ve **Güç** (donanım hızı). Tarama hiçbir ayarı değiştirmez. Son sonuç ana sayfada durur, yeni taramada farkı görürsün.

</td>
<td width="50%" valign="top">

### 🎯 Sorunun yerine götürür
Bulunan her sorun kaç puan götürdüğünü gösterir. Mümkün olanlarda ilgili Windows sayfasını açan düğme var.

</td>
</tr>
<tr>
<td width="50%" valign="top">

### ⚡ Tek tıkla optimizasyon
**Önerilen ayarları uygula** düğmesi listeyi üçe ayırıp gösterir: geri alınamaz, dikkat gerektirir, güvenli. Hepsi işaretli gelir; istemediğinin işaretini kaldırır ya da tek tıkla yalnız güvenlileri seçersin.

</td>
<td width="50%" valign="top">

### ↩️ Ayarlar geri alınabilir
Her değişiklikten önce eski değer yedeklenir. Ayarın kendi düğmesinden tek tek, ya da **Geri Al** sayfasından hepsi birden. Kaldırılan uygulamalar ve silinen dosyalar geri gelmez; bunlar listede ayrı durur.

</td>
</tr>
<tr>
<td valign="top">

### 🧭 Ne yaptığını bilerek
Her ayarın altında sade bir açıklama var: ne işe yarar, ne zaman fark etmez. Abartı yok.

</td>
<td valign="top">

### 🛡️ Riskliler ayrı
Güvenliği etkileyen ayarlar **DİKKAT** etiketlidir ve ne kaybettirdiği uygulamadan önce altında yazar.

</td>
</tr>
<tr>
<td valign="top">

### 🎮 Kategoriler
Hız · Oyun · Ağ · Görünüm · Gizlilik ve servisler · Disk ve temizlik: 151 ayar.

</td>
<td valign="top">

### 🧰 Araçlar
Açılış programları, disk haritası (uzun süredir dokunulmayan büyük dosyalarla), internet testi, sıcaklık testi, pil sağlığı ve son 30 günün çökmeleri. SFC, DISM, DNS temizleme, Winsock sıfırlama gibi onarım araçları tek tıkla, görünür pencerede.

### 🎮 Profiller
Oyun, Pil ve Sessiz profilleri tek tıkla. Oyun modu açıkken oyun başlayınca Oyun profiline geçer, seçtiğin programları kapatır ve oyun bitince geri açar (program açık kaldığı sürece; istersen pencere kapanınca saatin yanında çalışmaya devam eder).

</td>
</tr>
</table>

## 🚀 Nasıl kullanılır?

1. **[Releases](https://github.com/alacran-8/alacran-tweaking-tool/releases/latest)** sayfasından `AlacranTweak.exe`'yi indir.
2. Çift tıkla ve yönetici iznini onayla.
3. **Bilgisayarı tara**'ya bas, sonuçlara bak.
4. **Önerilen ayarları uygula**'ya bas ya da kategorilere girip istediğin ayarları seç.
5. Bitince bilgisayarı yeniden başlat.

> [!TIP]
> Önce denemek mi istiyorsun? `AlacranTweak.exe --dry-run` ile aç: her şeyi gösterir ama **hiçbir şeyi değiştirmez**.

## 🔒 Güvende misin?

| Koruma | Ne yapar? |
|---|---|
| 🧷 **Geri yükleme noktası** | İlk uygulamadan önce Windows geri yükleme noktası oluşturulur. |
| 💾 **Yedek** | Eski değerler `C:\ProgramData\AlacranTweak\backups` klasöründe saklanır. |
| 🌐 **İnternet** | Uygulama bir şey indirmez veya veri toplamaz. Yalnız sen İnternet testini başlatınca modemine, DNS sunucuna ve 1.1.1.1, 8.8.8.8, 9.9.9.9 adreslerine ölçüm paketi gönderir. |
| 🧾 **Şeffaflık** | Kaynak kodu bu depoda. Yapılan her işlem `apply.log` dosyasına yazılır. |

> [!NOTE]
> Dosya henüz dijital olarak imzalı değil. Windows SmartScreen uyarı verirse **Ek bilgi → Yine de çalıştır**.
> İndirdiğin dosyayı doğrulamak için SHA-256 değeri her sürüm notunda yazıyor:
> ```powershell
> Get-FileHash .\AlacranTweak.exe -Algorithm SHA256
> ```

Antivirüs araçları, sistem ayarlarını değiştiren ve henüz imzalanmamış programlarda yanlış alarm verebilir. Şüphe duyarsan indirdiğin dosyayı [VirusTotal](https://www.virustotal.com/) ile kontrol et ve sürüm notundaki SHA-256 değeriyle karşılaştır.

## 💻 Gereksinimler

- Windows 10 (21H2 ve üstü) veya Windows 11, 64 bit
- Yönetici izni
- Microsoft WebView2 — Windows 11'de hazır gelir, yoksa uygulama indirme sayfasını açmayı önerir
- Sistem sürücüsünde **Sistem Koruması** açık (geri yükleme noktası için)

## 💬 Sana özel optimizasyon

Uygulama tamamen ücretsiz. Bilgisayarına özel, birebir ileri seviye optimizasyon istersen:

<p>
<a href="https://www.alacrantweak.com"><img src="https://img.shields.io/badge/Web-alacrantweak.com-880202?style=flat-square"></a>
<a href="https://www.youtube.com/@alacrann"><img src="https://img.shields.io/badge/YouTube-@alacrann-c4302b?style=flat-square&logo=youtube&logoColor=white"></a>
<a href="https://kick.com/alacranfps"><img src="https://img.shields.io/badge/Kick-alacranfps-53fc18?style=flat-square&logo=kick&logoColor=black"></a>
<img src="https://img.shields.io/badge/Discord-alacran__-5865f2?style=flat-square&logo=discord&logoColor=white">
</p>

## 🤝 Katkı

Geliştirme ortamı, testler ve yeni tweak ekleme kuralları için [CONTRIBUTING.md](CONTRIBUTING.md) dosyasına bak.

<details>
<summary><b>📜 Eski sürüm (1.1, .bat)</b></summary>
<br>

Eski Batch sürümü [`legacy/`](legacy) klasöründe ve [Releases](https://github.com/alacran-8/alacran-tweaking-tool/releases) sayfasında duruyor.
Hataları düzeltilmiş kopyası ve düzeltme notları: [`legacy/fixed/`](legacy/fixed).
Yeni sürüme hangi ayarların neden alınmadığı: [`docs/dropped-tweaks.md`](docs/dropped-tweaks.md).

</details>

<details>
<summary><b>🛠️ Kaynaktan derleme</b></summary>
<br>

Rust, Node.js ve Visual Studio 2022 Build Tools gerekir.

```bat
cd alacran-tweak-app
npm install
scripts\test.cmd
npx vitest run
scripts\build.cmd
```

Çıktı: `C:\at-target\release\AlacranTweak.exe`. Uygulama ve geri alma testleri sanal makinede yapılır: [`docs/vm-testing.md`](docs/vm-testing.md).

</details>

<br>

---

## 🌍 English

<details>
<summary><b>Read in English</b></summary>
<br>

> This page describes **3.0**, which is not released yet. The latest download is still 2.0.

A free, single-file tweak app for Windows 10 (21H2+) and Windows 11. Every change shows what it does before you apply it.

- **PC scan** — 12 checks and 5 speed tests give a Health score and a Power score. Scanning changes nothing.
- **One-click optimise** — the big button lists everything in three groups first: cannot be undone, needs care, safe. All are ticked; untick what you do not want, or keep only the safe ones with one click.
- **Settings are revertible** — old values are backed up; restore one by one or all at once. Removed apps and deleted files do not come back; the list shows them separately.
- **Honest texts** — each tweak says what it does and when it makes no difference.
- **Risky tweaks are separate** — marked **CAUTION**, with what you lose written below them before you apply.
- **No installer, no downloads, no data collection.** Only the Internet test, when you start it, sends measurement packets to your modem, your DNS server, 1.1.1.1, 8.8.8.8 and 9.9.9.9. A system restore point is created before the first apply.

**Use:** download `AlacranTweak.exe` from [Releases](https://github.com/alacran-8/alacran-tweaking-tool/releases/latest), run it, accept the admin prompt. `--dry-run` shows everything and changes nothing.

**Requirements:** Windows 10 21H2+ / 11 x64, admin rights, WebView2 Runtime, System Protection on for the system drive. The file is not code-signed yet; check the SHA-256 in the release notes.

</details>

---

<div align="center">
<sub>MIT Lisansı · <a href="LICENSE">LICENSE</a> · Tauri (MIT / Apache-2.0), Figtree (SIL OFL 1.1)</sub>
</div>
