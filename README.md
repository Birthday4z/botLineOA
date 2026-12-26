# LINE Group Photo Bot (Web Setup Wizard + Admin Dashboard + Tailscale)

บอทรับรูปภาพจากกลุ่มแชท LINE (ไม่ใช่ OpenChat) อัตโนมัติสำหรับวิทยาลัย พร้อม **หน้าเว็บตั้งค่าเริ่มต้น (Setup Wizard)** และ **Admin Dashboard** ในตัว เพื่อให้วิทยาลัยอื่นนำไปติดตั้งและใช้งานต่อได้ง่ายโดยไม่ต้องแก้ไฟล์ `.env` เอง

**สถาปัตยกรรมแยกพอร์ตเพื่อความปลอดภัย:**
- **พอร์ต `3000`** (`POST /webhook`, `GET /health`) — เปิดออกสาธารณะผ่าน **Tailscale Funnel** เพื่อให้ LINE ยิง Webhook เข้ามา
- **พอร์ต `3001`** (Setup Wizard + Admin Dashboard) — เปิดใช้เฉพาะ `127.0.0.1` หรือผ่าน **Tailscale Serve** (เฉพาะอุปกรณ์ในวง Tailscale เท่านั้น + ล็อกด้วยรหัสผ่าน Admin)

> เขียนด้วย Node.js ล้วน (ไม่ต้อง `npm install` รองรับ Node.js 20+)

---

## ความสามารถหลักของหน้าเว็บ Dashboard (พอร์ต `3001`)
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

## Auto-Deploy ด้วย GitHub Private Repo + Self-hosted Runner + NSSM

ไฟล์ Workflow อยู่ที่ `.github/workflows/deploy.yml` เมื่อ `git push` ขึ้น branch `main` เครื่อง Windows Server จะ:
1. ตรวจ syntax ทุกไฟล์ (`.js`)
2. ซิงก์โค้ดไปที่ `C:\apps\botLineOA` ด้วย `robocopy` (**ยกเว้น `.env`, `data/`, `logs/`, `photos/`, `.incoming/`**)
3. รีสตาร์ต Windows Service `LinePhotoBot` และตรวจสอบ `/health` อัตโนมัติ

**ตั้งค่าครั้งแรก:**
1. Push โค้ดขึ้น Private Repository บน GitHub
2. บน Windows Server: GitHub Repo → **Settings → Actions → Runners → New self-hosted runner → Windows** → ทำตามคำสั่งติดตั้งและตอบ **`Y`** ตอนถาม `Enter run as service?`
3. กด **Actions → Deploy to Windows Server → Run workflow** เพื่อส่งไฟล์ชุดแรกไปที่ `C:\apps\botLineOA`
4. คลิกขวา `C:\apps\botLineOA\install-service.bat` → **Run as administrator** แล้วเปิด `http://127.0.0.1:3001` เพื่อตั้งค่าผ่าน Setup Wizard
5. *(ตัวเลือกเสริม)* เปลี่ยนค่าปลายทางได้ผ่าน GitHub Repository Variables: `APP_DIR`, `SERVICE_NAME`, `NSSM_PATH`

---

## ข้อควรทราบ
- **ข้อจำกัดของ LINE:** ดึงได้เฉพาะรูปที่ส่งลงในแชทโดยตรง (**ไม่รองรับ LINE Album**) และ LINE ไม่มี API ให้ย้อนดึงประวัติแชท/รูปเก่าได้ ปุ่ม **ตรวจสอบระบบ** จึงใช้ตรวจสุขภาพการเชื่อมต่อ, ไฟล์จริงบนดิสก์ และ **Retry** เฉพาะรายการที่โหลดไม่สำเร็จก่อนไฟล์หมดอายุบนเซิร์ฟเวอร์ LINE
- **ความปลอดภัย:** อย่าเปิด Funnel บนพอร์ต `3001` ให้ใช้ `tailscale serve` เพื่อจำกัดการเข้าถึงเฉพาะอุปกรณ์ในวง Tailscale เท่านั้น
