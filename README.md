# LINE Group Photo Bot (Web Setup Wizard + Admin Dashboard + Tailscale)

บอทรับรูปภาพจากกลุ่มแชท LINE (ไม่ใช่ OpenChat) อัตโนมัติสำหรับวิทยาลัย พร้อม **หน้าเว็บตั้งค่าเริ่มต้น (Setup Wizard)** และ **Admin Dashboard** ในตัว เพื่อให้วิทยาลัยอื่นนำไปติดตั้งและใช้งานต่อได้ง่ายโดยไม่ต้องแก้ไฟล์ `.env` เอง

**สถาปัตยกรรมแยกพอร์ตเพื่อความปลอดภัย:**
- **พอร์ต `3000`** (`POST /webhook`, `GET /health`) — เปิดออกสาธารณะผ่าน **Tailscale Funnel** เพื่อให้ LINE ยิง Webhook เข้ามา
- **พอร์ต `3001`** (Setup Wizard + Admin Dashboard) — เปิดใช้เฉพาะ `127.0.0.1` หรือผ่าน **Tailscale Serve** (เฉพาะอุปกรณ์ในวง Tailscale เท่านั้น + ล็อกด้วยรหัสผ่าน Admin)
- **พอร์ต `3002`** (**Public Read-only Gallery**) — เปิดออกอินเทอร์เน็ตสาธารณะอย่างปลอดภัยผ่าน `tailscale funnel --bg --https=10000 3002` เพื่อให้คุณครูที่ไม่มีแอป Tailscale เข้าดูสถานะรูปภาพได้ (**ไม่มีหน้า Admin / Login / API ตั้งค่าใดๆ บนพอร์ตนี้** และเปิด/ปิดได้จากหน้าตั้งค่า Admin)

> เขียนด้วย Node.js ล้วน (ไม่ต้อง `npm install` รองรับ Node.js 20+)

---

## ความสามารถหลักของหน้าเว็บ Dashboard (พอร์ต `3001`) และหน้าสาธารณะ (พอร์ต `3002`)
- **หน้าแรก — ไฟล์ (Google Drive):** ค้นหาไฟล์ที่ส่งในกลุ่ม LINE ย้อนหลังโดยตรงจาก Google Drive กรองตาม **ชื่อไฟล์**, **ชื่อคนส่ง**, **กลุ่มแชท**, **ประเภทไฟล์ (PDF/Word/Excel/PPT/ZIP/อื่นๆ)**, **สถานะ**, และ **ช่วงวันที่ส่ง** — คงชื่อไฟล์ภาษาไทยเดิมและจัดการชื่อซ้ำอัตโนมัติ (เช่น `รายงาน.pdf` → `รายงาน (1).pdf`) พร้อมปุ่มดาวน์โหลดโดยไม่ต้องล็อกอิน Google
- **รูปภาพ & ประวัติย้อนหลัง:** แกลเลอรีรูปย่อ / ตาราง พร้อมตัวกรอง และตรวจสอบสถานะการสำรอง
- **Setup Wizard (เปิดครั้งแรก):** ตั้งรหัสผ่าน Admin, กรอก & ทดสอบ LINE Credentials, ตั้งโฟลเดอร์ `SAVE_DIR`, คัดลอกคำสั่ง Tailscale
- **ภาพรวม (Overview):** สถานะบอท, จำนวนรูปวันนี้/ทั้งหมด/Failed/Duplicate, เวลา Webhook ล่าสุด, พื้นที่ว่างฮาร์ดดิสก์, คิวค้าง
- **ปุ่ม Action:**
  - `ตรวจสอบระบบตอนนี้` — เช็กการเชื่อมต่อ LINE API, สิทธิ์เขียนโฟลเดอร์, พื้นที่ดิสก์ และความสมบูรณ์ของไฟล์ทั้งหมด
  - `ดึงรูปที่พลาดซ้ำ` — Retry รายการ `failed` จาก LINE API (ทั้งทีละรูปและทั้งหมด)
  - `อัปเดตชื่อกลุ่ม` — ดึงชื่อกลุ่มจริงและจำนวนสมาชิกจาก LINE API
- **รูปภาพ & ประวัติย้อนหลัง:** สลับโหมด **แกลเลอรี (รูปย่อ)** / **ตาราง**, กรองตามกลุ่ม/สถานะ/ช่วงวันที่/คำค้นหา, กดดูรูปใหญ่พร้อมชื่อกลุ่มและชื่อผู้ส่ง
- **กลุ่มแชท:** เปิด/ปิดรับรูปแยกตามกลุ่มได้จากหน้าเว็บ (Hot-reload ทันที)
- **ตั้งค่า & Log ระบบ:** แก้ไขค่า Bot แบบมีผลทันทีโดยไม่ต้องรีสตาร์ต Service, เปลี่ยนรหัสผ่าน Admin, ดู `logs\bot.log` สด

---

## ขั้นตอนการติดตั้งใช้งาน (สำหรับทุกวิทยาลัย)

### 1. เตรียม LINE Messaging API Bot
1. เข้า [LINE Developers Console](https://developers.line.biz/) → สร้าง **Provider** และ **Messaging API Channel**
2. คัดลอก **Channel secret** (แท็บ Basic settings) และ **Channel access token (long-lived)** (แท็บ Messaging API)
3. ใน **LINE Official Account Manager**:
   - **Allow bot to join group chats:** `Enabled`
   - **Auto-response messages:** `Disabled`
   - **Webhooks:** `Enabled`

### 2. รันบอทบน Windows Server (ไม่ต้องสร้าง `.env` ก่อนก็ได้)
- รันทดสอบ: ดับเบิลคลิก `start.bat` หรือ `node server.js`
- ติดตั้งเป็น Windows Service (ทำงาน 24/7 และเปิดเองหลังรีบูต):
  1. ติดตั้ง [NSSM](https://nssm.cc/) (`winget install NSSM.NSSM` หรือวางที่ `C:\nssm\nssm.exe`)
  2. คลิกขวา `install-service.bat` → **Run as administrator**

### 3. ตั้งค่าผ่านหน้าเว็บ Setup Wizard
1. เปิดเบราว์เซอร์บนเครื่อง Server ไปที่ `http://127.0.0.1:3001`
2. ตั้งรหัสผ่าน Admin → กรอก LINE Secret & Token → กด **ทดสอบการเชื่อมต่อ LINE** → ตั้งโฟลเดอร์ `SAVE_DIR` (เช่น `D:\LinePhotos`) → กด **บันทึกและเริ่มใช้งาน**
3. ค่าทั้งหมดจะถูกเก็บไว้ใน `data\config.json` (ประวัติอยู่ใน `data\history.json`) และ **จะไม่หายเวลาอัปเดตโค้ด**

### 4. ตั้งค่า Tailscale (แยกพอร์ต Webhook กับ Admin Dashboard)
1. ใน [Tailscale Admin Console](https://login.tailscale.com/admin/dns) เปิด **MagicDNS** และ **HTTPS Certificates**
2. คลิกขวาไอคอน **Tailscale** ที่ System Tray → **Preferences** → ติ๊ก **`Run unattended`**
3. เปิด PowerShell (**Run as administrator**) แล้วรัน:
   ```powershell
   # 1. เปิด Funnel สาธารณะเฉพาะ Webhook (พอร์ต 3000)
   tailscale funnel --bg 3000

   # 2. เปิด Serve เฉพาะในวง Tailscale สำหรับ Admin Dashboard (พอร์ต 3001 → https://<machine>.<tailnet>.ts.net:8443)
   tailscale serve --bg --https=8443 3001

   # 3. เปิด Funnel สาธารณะเฉพาะหน้าดูรูปภาพ Read-only สำหรับครูที่ไม่มี Tailscale (พอร์ต 3002 → https://<machine>.<tailnet>.ts.net:10000)
   tailscale funnel --bg --https=10000 3002

   # ตรวจสอบ URL
   tailscale funnel status
   tailscale serve status
   ```
4. นำ `https://<ชื่อเครื่อง>.<tailnet>.ts.net/webhook` ไปใส่ใน LINE Developers Console → กด **Verify** → เปิด **Use webhook** → เชิญบอทเข้ากลุ่ม

### 5. ตั้งค่า Google Photos Web "Back up folders"
1. เปิด Chrome หรือ Edge เข้า https://photos.google.com ล็อกอินอีเมลส่วนกลาง
2. กด **`+` → `Back up folders`** → เลือกโฟลเดอร์ `D:\LinePhotos` → กดอนุญาต **`Allow on every visit`**
3. แนะนำติดตั้งเป็น **PWA** และเปิดค้างไว้ (วาง Shortcut ใน `shell:startup` เพื่อให้เปิดกลับมาหลังรีบูต)

---

### 6. ตั้งค่า Google Drive (OAuth 2.0 สำหรับสำรองไฟล์เอกสาร)
1. ไปที่ [Google Cloud Console](https://console.cloud.google.com/) → สร้างโปรเจกต์ใหม่ → เปิดใช้งาน **Google Drive API**
2. ตั้งค่า **OAuth consent screen**:
   - หากใช้ **Google Workspace ของวิทยาลัย:** เลือก **`Internal`** *(ดีที่สุด — token ไม่หมดอายุ)*
   - หากใช้ **Gmail ส่วนตัว:** เลือก `External` และกดเปลี่ยนสถานะเป็น **`In production`** *(ป้องกัน refresh token หมดอายุทุก 7 วัน)*
3. ไปที่ **Credentials → Create Credentials → OAuth client ID** → ประเภท **Web application**
   - เพิ่ม **Authorized redirect URI:** `http://127.0.0.1:3001/api/google/oauth/callback` *(หรือ URL ของหน้า Admin ที่คุณใช้เปิด เช่น `https://<machine>.<tailnet>.ts.net:8443/api/google/oauth/callback`)*
4. คัดลอก **Client ID** และ **Client Secret** ไปกรอกในหน้า **Admin Dashboard → ตั้งค่า → Google Drive (OAuth 2.0)** → กด **เชื่อมต่อบัญชี Google Drive**
5. หลังเชื่อมต่อเสร็จ กดปุ่ม **สร้างโฟลเดอร์** (เช่น `LINE_Group_Files`) เพื่อให้ระบบใช้สิทธิ์ `drive.file` ได้อย่างสมบูรณ์และปลอดภัย

> ค่าเริ่มต้นระบบจะลบไฟล์ชั่วคราวในเครื่อง Server ทิ้งทันทีหลังอัปโหลดขึ้น Google Drive สำเร็จ (เก็บไว้เฉพาะกรณีอัปโหลดไม่สำเร็จเพื่อรอ Retry) ช่วยประหยัดพื้นที่ดิสก์บนเครื่อง Server

## การอัปเดตโค้ดผ่าน GitHub (กดอัปเดตเองด้วย `update.bat`)

ระบบเก็บโค้ดบน GitHub (Private Repo) และยกเลิก Self-hosted Runner แล้ว เมื่อต้องการอัปเดตเวอร์ชันใหม่:

1. **บนเครื่องพัฒนา:** ส่งโค้ดขึ้น GitHub ตามปกติ
   ```powershell
   git add .
   git commit -m "อธิบายสิ่งที่แก้"
   git push
   ```
2. **บนเครื่อง Windows Server:**
   - *(ครั้งแรกเท่านั้น)* Clone โปรเจกต์จาก GitHub ลงเครื่อง (เช่น `git clone https://github.com/<USERNAME>/<REPO>.git C:\apps\botLineOA`) และหากมีโฟลเดอร์ `data/` หรือไฟล์ `.env` เดิมอยู่แล้ว ให้นำมาวางไว้ในโฟลเดอร์เดียวกัน
   - เมื่อต้องการอัปเดต คลิกขวา **`update.bat`** → **Run as administrator**
   - สคริปต์จะรัน `git pull --ff-only` → ตรวจ syntax ทุกไฟล์ → รีสตาร์ต Windows Service `LinePhotoBot` → เช็ก `/health` ให้อัตโนมัติ (**ไม่ทับ `.env`, `data/`, `logs/`, `photos/`**)

*(หากเคยลง GitHub Actions Runner ไว้บน Server สามารถถอดออกได้ด้วย `.\svc.cmd stop` → `.\svc.cmd uninstall` → `.\config.cmd remove --token <TOKEN>` ในโฟลเดอร์ Runner)*

---

## ข้อควรทราบ
- **ข้อจำกัดของ LINE:** ดึงได้เฉพาะรูปที่ส่งลงในแชทโดยตรง (**ไม่รองรับ LINE Album**) และ LINE ไม่มี API ให้ย้อนดึงประวัติแชท/รูปเก่าได้ ปุ่ม **ตรวจสอบระบบ** จึงใช้ตรวจสุขภาพการเชื่อมต่อ, ไฟล์จริงบนดิสก์ และ **Retry** เฉพาะรายการที่โหลดไม่สำเร็จก่อนไฟล์หมดอายุบนเซิร์ฟเวอร์ LINE
- **ความปลอดภัย:** อย่าเปิด Funnel บนพอร์ต `3001` ให้ใช้ `tailscale serve` เพื่อจำกัดการเข้าถึงเฉพาะอุปกรณ์ในวง Tailscale เท่านั้น
