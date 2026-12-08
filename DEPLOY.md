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
