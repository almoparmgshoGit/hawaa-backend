# نشر حواء على VPS

سيرفرين منفصلين:

| السيرفر | اللي عليه | الدومين (مثال) |
|---|---|---|
| **سيرفر الـ API** | `hawaa-api` + Caddy | `api.example.com` |
| **سيرفر لوحة التحكم** | `hawaa-admin` + Caddy | `admin.example.com` |

قاعدة البيانات فضلت على **Neon** (خارج السيرفرين). Caddy بيطلع شهادات HTTPS من Let's Encrypt ويجددها لوحده.

```
التطبيق ──https──▶ api.example.com ──▶ hawaa-api ──▶ Neon
المشرفة ──https──▶ admin.example.com ──▶ hawaa-admin ──https (server-side)──▶ api.example.com/api/v1/admin/*
```

- مسارات `/api/v1/admin/*` على الـ API **مقفولة لـ IP سيرفر اللوحة بس** (أي حد تاني بياخد 404). المتصفح عمره ما بيكلّم الـ API الخاص بالأدمن مباشرة.
- اللوحة بتبعت IP المشرفة الحقيقي للـ API مع سر مشترك (`DASHBOARD_PROXY_SECRET`)، عشان حدود الطلبات وقفل الحساب وسجل العمليات تشتغل لكل مشرفة لوحدها مش لـ IP السيرفر كله.

---

## 0) المتطلبات

- سيرفرين Ubuntu 24.04 (الـ API: 2 GB رام على الأقل، اللوحة: 1–2 GB).
- سجلين DNS من نوع **A**: `api.…` على IP سيرفر الـ API، و`admin.…` على IP سيرفر اللوحة. لازم يكونوا شغالين **قبل** أول تشغيل عشان الشهادة تطلع.
- على السيرفرين:

```bash
curl -fsSL https://get.docker.com | sh
sudo ufw allow OpenSSH && sudo ufw allow 80/tcp && sudo ufw allow 443/tcp && sudo ufw allow 443/udp && sudo ufw enable
```

## 1) الأسرار

اعملي كل سر لوحده (كل واحد مختلف):

```bash
openssl rand -base64 48 | tr '+/' '-_' | tr -d '='
```

- `DASHBOARD_PROXY_SECRET`: **نفس القيمة** على السيرفرين.
- `DATA_ENCRYPTION_KEY`: لو هتستخدمي قاعدة البيانات الحالية، لازم **نفس القيمة اللي في `.env` بتاع التطوير** (مفاتيح HyperPay/الـ SMS وأرقام الـ IBAN متشفّرة بيها). لقاعدة بيانات جديدة: `openssl rand -base64 32`.
- يُفضّل قاعدة بيانات production جديدة على Neon (مشروع أو branch جديد)، لأن قاعدة التطوير فيها بيانات تجارب.

## 2) سيرفر الـ API

```bash
# ارفعي مجلد hawaa-api على السيرفر (git clone أو rsync) — من غير node_modules و dist و .env
cd /opt/hawaa-api
cp .env.production.example .env && chmod 600 .env
nano .env        # API_DOMAIN, ADMIN_SERVER_IP, روابط Neon, الأسرار

docker compose build
docker compose run --rm api npx prisma migrate deploy   # الـ migrations
docker compose run --rm api npm run db:seed             # قاعدة جديدة بس: الإعدادات، المدن، الأقسام، الصلاحيات
docker compose up -d
```

حساب المالك (قاعدة جديدة):

```bash
docker compose run --rm -it api npm run admin:create -- --email you@example.com --name "الاسم"
```

لو هتنقلي الصور المرفوعة من جهاز التطوير (`hawaa-api/storage/uploads`):

```bash
docker compose cp ./uploads/. api:/app/storage/uploads/
docker compose exec -u root api chown -R node:node /app/storage/uploads
```

## 3) سيرفر لوحة التحكم

```bash
cd /opt/hawaa-admin
cp .env.production.example .env && chmod 600 .env
nano .env        # ADMIN_DOMAIN, HAWAA_API_URL, HAWAA_PUBLIC_API_URL, DASHBOARD_PROXY_SECRET
docker compose up -d --build
```

## 4) التأكد

```bash
curl https://api.example.com/api/v1/health                  # {"ok":true}
curl -i https://api.example.com/api/v1/admin/auth/me         # من جهازك: 404 (مقفول)
docker compose logs -f api                                   # على سيرفر الـ API
```

وبعدين ادخلي على `https://admin.example.com` وسجّلي دخول.

## 5) الإعدادات بعد النشر

- **التطبيق**: الـ build الجديد لازم يكون فيه `EXPO_PUBLIC_API_URL=https://api.example.com/api/v1` (في `eas.json` تحت `env` للـ profile بتاع production، أو في EAS Environment Variables). من غيره الـ release build بيقف.
- **تقنيات (SMS)**: ضيفي IP سيرفر الـ API في إعدادات الأمان بحسابهم.
- **HyperPay**: رابط الـ webhook = `https://api.example.com/api/v1/payments/webhook/hyperpay`. وبعدين المفاتيح من لوحة التحكم ← إعدادات المنصة ← بوابة الدفع.
- لو IP سيرفر اللوحة اتغيّر: عدّلي `ADMIN_SERVER_IP` في `.env` بتاع الـ API وشغّلي `docker compose up -d caddy`.

## 6) التحديث

```bash
# سيرفر الـ API
git pull   # أو rsync
docker compose build
docker compose run --rm api npx prisma migrate deploy
docker compose up -d

# سيرفر اللوحة
git pull && docker compose up -d --build
```

## 7) النسخ الاحتياطي

- **قاعدة البيانات**: Neon بيعمل point-in-time restore (المدة على حسب الباقة).
- **الملفات المرفوعة** (صور، إيصالات، شهادات) موجودة في volume اسمه `uploads` على سيرفر الـ API ومش في قاعدة البيانات، فلازم نسخة احتياطية منها. مثال cron يومي:

```bash
# crontab -e
0 3 * * * docker run --rm -v hawaa-api_uploads:/data -v /opt/backups:/backup alpine tar czf /backup/uploads-$(date +\%F).tgz -C /data . && find /opt/backups -name 'uploads-*' -mtime +14 -delete
```

وانقلي `/opt/backups` لمكان برا السيرفر (S3/R2 أو سيرفر تاني).

## ملاحظات

- الـ API لازم يشتغل **نسخة واحدة بس**: حدود الطلبات والمهام الدورية (إلغاء الحجوزات المتأخرة، انتهاء النقاط، الإشعارات) في ذاكرة السيرفر. لو احتجتي أكتر من نسخة: Redis للـ throttler، والمهام الدورية تشتغل على نسخة واحدة.
- `OTP_DEV_ECHO` و`dev-confirm` للدفع مقفولين تلقائياً في production.
- اللوجز: `docker compose logs`، ومحدودة بـ 5 ملفات × 20 MB لكل خدمة.

---

# من غير Docker (Node + systemd + Nginx)

الملفات: `deploy/hawaa-api.service` و`deploy/nginx-api.conf` و`deploy/nginx-proxy-snippet.conf` (وفي hawaa-admin: `deploy/hawaa-admin.service` و`deploy/nginx-admin.conf`).

## سيرفر الـ API

```bash
# Node 24 + Nginx + certbot
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
sudo apt-get install -y nodejs nginx certbot python3-certbot-nginx git
sudo ufw allow OpenSSH && sudo ufw allow 'Nginx Full' && sudo ufw --force enable

# مستخدم مخصوص للتطبيق + مجلد الصور
sudo useradd --system --create-home --shell /usr/sbin/nologin hawaa
sudo mkdir -p /var/lib/hawaa/uploads && sudo chown -R hawaa:hawaa /var/lib/hawaa

# الكود
sudo git clone https://github.com/almoparmgshoGit/hawaa-backend.git /opt/hawaa-api
sudo chown -R hawaa:hawaa /opt/hawaa-api
cd /opt/hawaa-api
sudo -u hawaa cp .env.production.example .env && sudo chmod 600 .env
sudo -u hawaa nano .env   # فكّي التعليق عن سطور "Without Docker" (NODE_ENV, PORT, TRUST_PROXY=1, UPLOAD_DIR)

# build + قاعدة البيانات
sudo -u hawaa npm ci
sudo -u hawaa npm run build
sudo -u hawaa npx prisma migrate deploy
sudo -u hawaa npm run db:seed                                   # قاعدة جديدة بس
sudo -u hawaa npm run admin:create -- --email you@example.com --name "الاسم"   # قاعدة جديدة بس

# الخدمة
sudo cp deploy/hawaa-api.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now hawaa-api
sudo systemctl status hawaa-api

# Nginx + HTTPS
sudo cp deploy/nginx-proxy-snippet.conf /etc/nginx/snippets/hawaa-proxy.conf
sudo cp deploy/nginx-api.conf /etc/nginx/sites-available/hawaa-api
sudo nano /etc/nginx/sites-available/hawaa-api   # الدومين + IP سيرفر اللوحة
sudo ln -s /etc/nginx/sites-available/hawaa-api /etc/nginx/sites-enabled/
sudo rm -f /etc/nginx/sites-enabled/default
sudo nginx -t && sudo systemctl reload nginx
sudo certbot --nginx -d api.example.com --redirect -m you@example.com --agree-tos
```

اللوجز: `sudo journalctl -u hawaa-api -f`

التحديث:

```bash
cd /opt/hawaa-api
sudo -u hawaa git pull
sudo -u hawaa npm ci && sudo -u hawaa npm run build
sudo -u hawaa npx prisma migrate deploy
sudo systemctl restart hawaa-api
```

نسخة احتياطية للصور (cron يومي): `tar czf /opt/backups/uploads-$(date +%F).tgz -C /var/lib/hawaa/uploads .`

## سيرفر اللوحة

```bash
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
sudo apt-get install -y nodejs nginx certbot python3-certbot-nginx git
sudo ufw allow OpenSSH && sudo ufw allow 'Nginx Full' && sudo ufw --force enable
sudo useradd --system --create-home --shell /usr/sbin/nologin hawaa

sudo git clone <رابط repo اللوحة> /opt/hawaa-admin/src
sudo chown -R hawaa:hawaa /opt/hawaa-admin
cd /opt/hawaa-admin
sudo -u hawaa cp src/.env.production.example .env && sudo chmod 600 .env
sudo -u hawaa nano .env   # HAWAA_API_URL, HAWAA_PUBLIC_API_URL, DASHBOARD_PROXY_SECRET

# build → نسخ السيرفر المستقل لـ /opt/hawaa-admin/app
cd src && sudo -u hawaa npm ci && sudo -u hawaa npm run build
sudo -u hawaa rm -rf ../app && sudo -u hawaa cp -r .next/standalone ../app
sudo -u hawaa cp -r .next/static ../app/.next/static && sudo -u hawaa cp -r public ../app/public 2>/dev/null || true

sudo cp deploy/hawaa-admin.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now hawaa-admin

sudo cp deploy/nginx-admin.conf /etc/nginx/sites-available/hawaa-admin
sudo nano /etc/nginx/sites-available/hawaa-admin   # الدومين
sudo ln -s /etc/nginx/sites-available/hawaa-admin /etc/nginx/sites-enabled/ && sudo rm -f /etc/nginx/sites-enabled/default
sudo nginx -t && sudo systemctl reload nginx
sudo certbot --nginx -d admin.example.com --redirect -m you@example.com --agree-tos
```

التحديث: `git pull` في `src`، وبعدين نفس أوامر الـ build والنسخ، وبعدها `sudo systemctl restart hawaa-admin`.

---

# قاعدة البيانات على نفس سيرفر الـ API (بدل Neon)

PostgreSQL 17 بيسمع على `localhost` بس (مش مفتوح على الإنترنت). الكود ما بيحتاجش أي إضافات (extensions).

```bash
# PostgreSQL 17 من المستودع الرسمي
sudo apt-get install -y postgresql-common
sudo /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh -y
sudo apt-get install -y postgresql-17

# مستخدم + قاعدة (الباسورد hex عشان ما يبوّظش الرابط)
DB_PASS=$(openssl rand -hex 24); echo "$DB_PASS"
sudo -u postgres psql -c "CREATE ROLE hawaa LOGIN PASSWORD '$DB_PASS';"
sudo -u postgres psql -c "CREATE DATABASE hawaa OWNER hawaa;"
```

في `/opt/hawaa-api/.env` (الاتنين نفس الرابط):

```
DATABASE_URL="postgresql://hawaa:الباسورد@127.0.0.1:5432/hawaa"
DIRECT_DATABASE_URL="postgresql://hawaa:الباسورد@127.0.0.1:5432/hawaa"
```

وبعدين `npx prisma migrate deploy` و`db:seed` زي ما هو مكتوب فوق.

## نقل البيانات الموجودة من Neon (اختياري — بدل seed)

```bash
# الرابط المباشر بتاع Neon (مش pooler)
pg_dump "postgresql://USER:PASS@HOST.neon.tech/neondb?sslmode=require" \
  --no-owner --no-privileges --format=custom -f /tmp/neon.dump
pg_restore --no-owner --role=hawaa -d "postgresql://hawaa:الباسورد@127.0.0.1:5432/hawaa" /tmp/neon.dump
rm /tmp/neon.dump
```

بعد النقل: `DATA_ENCRYPTION_KEY` لازم يفضل زي ما هو في التطوير، وما تشغّليش `db:seed`.

## نسخة احتياطية يومية

```bash
sudo mkdir -p /var/backups/hawaa && sudo chown postgres:postgres /var/backups/hawaa
sudo crontab -u postgres -e
# أضيفي السطر ده:
30 2 * * * pg_dump -Fc hawaa -f /var/backups/hawaa/db-$(date +\%F).dump && find /var/backups/hawaa -name 'db-*' -mtime +14 -delete
```

الاسترجاع: `pg_restore --clean --no-owner --role=hawaa -d hawaa /var/backups/hawaa/db-YYYY-MM-DD.dump`

⚠️ النسخ الاحتياطية على نفس السيرفر مش كفاية: لو السيرفر وقع بتضيع معاه. انقليها يومياً لمكان تاني (rsync لسيرفر تاني، أو S3/R2)، ومعاها مجلد الصور `/var/lib/hawaa/uploads`.

---

# لوحة التحكم على Vercel

- Import الـ repo `hawaa-admin` في Vercel (Framework: Next.js، من غير أي تغيير في أوامر الـ build).
- Environment Variables (Production):
  - `HAWAA_API_URL` = `https://<API_DOMAIN>/api/v1`
  - `HAWAA_PUBLIC_API_URL` = نفس الرابط
  - `DASHBOARD_PROXY_SECRET` = نفس القيمة اللي في `.env` بتاع الـ API
- Settings ← Functions ← Region: أقرب منطقة لسيرفر الـ API.
- مسارات `/api/v1/admin/*` على الـ API مقفولة بالسر ده (مش بالـ IP، لأن Vercel ملوش IP ثابت): من غيره أي طلب بياخد 404.
- حدّ Vercel لحجم الطلب 4.5 MB: صورة أكبر من كده من لوحة التحكم هترفض.
