# LINE Group Photo Bot (Windows + Tailscale Funnel + Google Photos Web)

บอทรับรูปภาพจากกลุ่มแชท LINE (ไม่ใช่ OpenChat) อัตโนมัติ โดยไม่ต้องมี Public IP และไม่ต้องตั้งค่า Google Cloud API

**การทำงานของระบบ:**
1. ครูส่งรูปลงในแชทกลุ่ม LINE (ห้ามสร้างเป็น LINE Album)
2. LINE ยิง Webhook ผ่าน **Tailscale Funnel (HTTPS ถาวร)** เข้ามาที่ `127.0.0.1:3000` บนเครื่อง Windows Server
3. บอท (`server.js`) ตรวจสอบ `X-Line-Signature` แล้วดาวน์โหลดรูปมาเก็บในโฟลเดอร์ปลายทาง (เช่น `D:\LinePhotos\YYYY-MM\`) แบบเขียนไฟล์ชั่วคราวก่อนย้าย (ป้องกันไฟล์เสียระหว่างโหลด)
4. หน้าเว็บ **Google Photos (`Back up folders`)** ที่เปิดค้างไว้บน Chrome / Edge จะตรวจพบไฟล์ใหม่และอัปโหลดขึ้น Google Photos ของอีเมลส่วนกลางอัตโนมัติ → **Live Album** แยกใบหน้าต่อให้ทันที

> โปรเจกต์นี้เขียนด้วย Node.js ล้วน (ไม่ต้อง `npm install` ใด ๆ รองรับ Node.js 20+)

---

## ขั้นตอนที่ 1: สร้าง LINE Official Account / Messaging API Bot

1. เข้า [LINE Developers Console](https://developers.line.biz/) → สร้าง **Provider** และ **Messaging API Channel**
2. ในแท็บ **Basic settings** → คัดลอก **Channel secret**
3. ในแท็บ **Messaging API**:
   - เลื่อนลงไปที่ **Channel access token (long-lived)** → กด **Issue** แล้วคัดลอกเก็บไว้
   - เปิดไปที่ **LINE Official Account Manager** (กดลิงก์ในหน้าตั้งค่า):
     - **Allow bot to join group chats:** `Enabled`
     - **Auto-response messages:** `Disabled` (เพื่อไม่ให้บอทตอบข้อความรบกวนในกลุ่ม)
     - **Webhooks:** `Enabled`
4. เชิญ LINE Bot เข้ากลุ่มที่คุณครูส่งรูป (ถ้าต้องการรู้ `groupId` ให้ดูในไฟล์ `logs\bot.log` ตอนบอทเข้ากลุ่มหรือตอนมีรูปเข้า)

---

## ขั้นตอนที่ 2: ตั้งค่าไฟล์ `.env`

1. คัดลอกไฟล์ `.env.example` แล้วเปลี่ยนชื่อเป็น `.env`
2. กรอกค่าที่คัดลอกมา:
   ```env
   LINE_CHANNEL_SECRET=ใส่ค่าจากหน้า Basic settings
   LINE_CHANNEL_ACCESS_TOKEN=ใส่ค่าจากหน้า Messaging API
   SAVE_DIR=D:\LinePhotos
   ORGANIZE_BY_MONTH=true
   SAVE_VIDEOS=false
   ALLOWED_GROUP_IDS=
   ```
   > ถ้าอยากล็อกให้รับรูปเฉพาะกลุ่มที่กำหนด สามารถนำ `groupId` จาก `logs\bot.log` มาใส่ใน `ALLOWED_GROUP_IDS` (คั่นด้วย `,` หากมีหลายกลุ่ม)

---

## ขั้นตอนที่ 3: เปิด Tailscale Funnel (แก้ปัญหา Private IP)

เครื่องนี้ติดตั้ง **Tailscale** อยู่แล้ว ให้ทำตามนี้:

1. เปิดใช้งาน **MagicDNS** และ **HTTPS Certificates** ใน [Tailscale Admin Console](https://login.tailscale.com/admin/dns) (ถ้ายังไม่เปิด)
2. อนุญาตสิทธิ์ **Funnel** ให้เครื่องในหน้า [Access Controls](https://login.tailscale.com/admin/acls) (Tailscale จะช่วยแนะนำ `nodeAttrs` ให้ตอนเปิดใช้งานครั้งแรก หากยังไม่ได้ตั้ง)
3. คลิกขวาที่ไอคอน **Tailscale** ตรง System Tray (มุมขวาล่าง) → **Preferences** → ติ๊กถูก **`Run unattended`** *(สำคัญมาก! เพื่อให้ Funnel ทำงานต่อแม้เครื่องรีบูตหรือยังไม่ได้ Log in Windows)*
4. เปิด **PowerShell หรือ Command Prompt แบบ Run as administrator** แล้วรัน:
   ```powershell
   tailscale funnel --bg 3000
   ```
5. ตรวจสอบ URL สาธารณะที่ได้รับ:
   ```powershell
   tailscale funnel status
   ```
   จะได้ URL ลักษณะ `https://<ชื่อเครื่อง>.<tailnet>.ts.net`

---

## ขั้นตอนที่ 4: รันบอทและผูก LINE Webhook

1. ทดสอบรันบอทด้วยดับเบิลคลิก `start.bat` หรือรันใน PowerShell:
   ```powershell
   node server.js
   ```
2. ทดสอบผ่านเบราว์เซอร์เปิด `https://<ชื่อเครื่อง>.<tailnet>.ts.net/health` ต้องขึ้น `"ok":true`
3. กลับไปที่ **LINE Developers Console → แท็บ Messaging API → Webhook settings**:
   - กรอก **Webhook URL:** `https://<ชื่อเครื่อง>.<tailnet>.ts.net/webhook`
   - กด **Verify** → ต้องขึ้น **Success**
   - เปิดสวิตช์ **Use webhook**
4. ลองส่งรูป 1 รูปในกลุ่ม LINE ที่มีบอท → ตรวจสอบว่าไฟล์รูปมาโผล่ใน `D:\LinePhotos\YYYY-MM\`

---

## ขั้นตอนที่ 5: ตั้งค่า Google Photos Web "Back up folders"

> หมายเหตุ: ตั้งแต่ 10 สิงหาคม 2026 Google ยกเลิกฟีเจอร์สำรองเข้า Google Photos ใน Google Drive for Desktop แล้ว ให้ใช้ผ่านหน้าเว็บแทน

1. เปิด **Google Chrome** หรือ **Microsoft Edge** → เข้า https://photos.google.com และล็อกอินอีเมลส่วนกลางของวิทยาลัย
2. กดปุ่ม **`+` (Create and add photos)** ด้านบนขวา → เลือก **`Back up folders`**
3. เลือกโฟลเดอร์ `D:\LinePhotos` (Google Photos จะสแกนโฟลเดอร์ย่อย `YYYY-MM` ให้อัตโนมัติ)
4. กดอนุญาตสิทธิ์เป็น **`Allow on every visit`** (เพื่อไม่ต้องกดยืนยันซ้ำเวลาเปิดกลับมา)
5. **ติดตั้งเป็น PWA (แนะนำ):** ใน Chrome/Edge กดไอคอน "Install Google Photos" บนแถบ URL จะได้หน้าต่างแอปแยกต่างหาก เปิดทิ้งไว้สะดวกกว่าแท็บปะปนกับเว็บอื่น

> **⚠️ ข้อควรจำสำคัญ:** หน้าต่าง/แท็บ Google Photos ต้อง **เปิดค้างไว้ตลอดเวลา** (ย่อลง Taskbar ได้ แต่ห้ามกดปิด) หากปิดหรือเครื่องรีสตาร์ต ต้องเปิดหน้าต่างนี้ขึ้นมาใหม่เพื่อให้ระบบซิงก์ต่อ

---

## ขั้นตอนที่ 6: ตั้งค่า Auto-Deploy (GitHub Private Repo + Self-hosted Runner + NSSM)

ระบบมีไฟล์ Workflow พร้อมใช้งานแล้วที่ `.github/workflows/deploy.yml` เมื่อคุณ `git push` ขึ้น branch `main` จากเครื่องพัฒนา เครื่อง Windows Server จะดึงโค้ด ตรวจ syntax ซิงก์ลง `C:\apps\botLineOA` (ไม่ทับ `.env`, `logs/`, `photos/`) รีสตาร์ต Windows Service และเช็ก `/health` ให้อัตโนมัติทันที

### 6.1 อัปโหลดโปรเจกต์ขึ้น GitHub (ทำบนเครื่องพัฒนา)
1. สร้าง **Private Repository** ใหม่บน GitHub (ไม่ต้องติ๊กสร้าง README/.gitignore)
2. รันคำสั่งในโฟลเดอร์โปรเจกต์นี้:
   ```powershell
   git init -b main
   git add .
   git commit -m "Initial LINE group photo bot"
   git remote add origin https://github.com/<USERNAME>/<REPO>.git
   git push -u origin main
   ```

### 6.2 ติดตั้ง GitHub Actions Self-hosted Runner (ทำครั้งเดียวบนเครื่อง Windows Server)
1. ในหน้า GitHub Repo → **Settings → Actions → Runners → New self-hosted runner** → เลือก **Windows** (x64)
2. เปิด **PowerShell แบบ Run as administrator** บนเครื่อง Windows Server แล้วทำตามคำสั่ง Download และ `config.cmd` ที่หน้าเว็บ GitHub แสดงไว้ (เช่นสร้างโฟลเดอร์ `C:\actions-runner`)
3. ระหว่างรัน `config.cmd`:
   - ใช้ label ค่าเริ่มต้นได้ (`self-hosted`, `Windows`, `X64`)
   - เมื่อถาม **`Enter run as service? (Y/N)`** ให้ตอบ **`Y`** (ให้ Runner รันเองเบื้องหลังและเปิดอัตโนมัติหลังรีบูต)
   - ใช้ Account ค่าเริ่มต้น (`NT AUTHORITY\NETWORK SERVICE` หรือเลือกบัญชี Administrator ถ้าต้องการสิทธิ์เต็ม) — ตรวจสอบให้บัญชีนั้นเข้าถึง `C:\apps\botLineOA` และสั่งรีสตาร์ต Service `LinePhotoBot` ได้ *(แนะนำใช้บัญชี Local Admin หรือ `NT AUTHORITY\SYSTEM` ในการตั้งค่าเพื่อให้จัดการ `robocopy` และ `nssm restart` ได้ไม่ติด Permission)*
4. หลัง Runner ออนไลน์ (ขึ้นสีเขียว **Idle** ในหน้า GitHub) ให้ไปกด **Actions → Deploy to Windows Server → Run workflow** เพื่อให้ไฟล์ชุดแรกถูกซิงก์ไปที่ `C:\apps\botLineOA`

### 6.3 ลง NSSM และเปิดใช้งาน Service (ทำครั้งเดียวบนเครื่อง Windows Server)
1. ปิดโหมดหลับ (Sleep): `Settings → System → Power & battery → Screen and sleep` → ตั้งเป็น **Never**
2. ติดตั้ง [NSSM](https://nssm.cc/) (หรือรัน `winget install NSSM.NSSM` ใน PowerShell Admin)
3. สร้างไฟล์ `C:\apps\botLineOA\.env` จาก `.env.example` และใส่ค่า LINE Credential ให้เรียบร้อย
4. คลิกขวา `C:\apps\botLineOA\install-service.bat` → **Run as administrator** (สคริปต์จะลง Service ชื่อ `LinePhotoBot`, เปิด Auto-start หลังรีบูต และแยก log ไว้ที่ `logs\service-out.log` / `logs\service-err.log`)
5. *(ตัวเลือกเสริม)* หากต้องการเปลี่ยนโฟลเดอร์ปลายทางจาก `C:\apps\botLineOA` หรือชื่อ Service จาก `LinePhotoBot` ให้ตั้งค่าใน GitHub Repo → **Settings → Secrets and variables → Actions → Variables**:
   - `APP_DIR` (ค่าเริ่มต้น `C:\apps\botLineOA`)
   - `SERVICE_NAME` (ค่าเริ่มต้น `LinePhotoBot`)
   - `NSSM_PATH` (กรณี `nssm.exe` ไม่ได้อยู่ใน `PATH` และไม่ได้วางที่ `C:\nssm\nssm.exe`)

### 6.4 วิธีอัปเดตโค้ดประจำวัน (ทำบนเครื่องพัฒนา)
```powershell
git add .
git commit -m "อธิบายสิ่งที่แก้"
git push
```
จากนั้นเปิดดูผลที่แท็บ **Actions** บน GitHub ได้เลย (มีเช็ก syntax + `/health` อัตโนมัติ)

### 6.5 เปิด Google Photos PWA อัตโนมัติตอน Login (ถ้าต้องการ)
- กด `Win + R` พิมพ์ `shell:startup` แล้ววาง Shortcut ของ **Google Photos (PWA)** ลงไป
- หากเครื่องรีสตาร์ตและมีการเข้าสู่ระบบ Windows หน้าต่าง Google Photos จะเปิดขึ้นมาช่วยสำรองไฟล์ต่อทันที

---

## การดูแลรักษา & แก้ปัญหาเบื้องต้น

- **ดู Log การทำงาน:** เปิดไฟล์ `logs\bot.log`
- **ตรวจสถานะบอท:** เปิด `http://127.0.0.1:3000/health`
- **ตรวจสถานะ Tailscale Funnel:** `tailscale funnel status` (ปิดเมื่อไม่ใช้ด้วย `tailscale funnel --bg 3000 off`)
- **ข้อจำกัดของ LINE:** รองรับเฉพาะรูปที่ส่งลงในแชทโดยตรง **ไม่รองรับ LINE Album** และแนะนำให้ครูส่งรูปแบบความละเอียดสูง (Original) เพื่อให้ Live Album จับใบหน้าได้แม่นยำขึ้น
- **ความปลอดภัย:** ระบบตรวจสอบ `X-Line-Signature` ทุก request จาก LINE ดังนั้นคนนอกที่สุ่มยิง URL เข้ามาจะถูกปฏิเสธด้วย HTTP `401` ทันที
