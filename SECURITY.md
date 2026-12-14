# الأمان في hawaa-api

خريطة لقائمة الثغرات: كل ثغرة، إزاي اتقفلت، وفين في الكود.
**"لا ينطبق"** معناها إن التقنية مش مستخدمة أصلاً (مفيش سطح هجوم)، ولو اتضافت بعدين لازم تتراجع.

اختبار الـ end-to-end اللي اتعمل على السيرفر الحقيقي غطّى 56 سيناريو هجوم وتشغيل (JWT مزوّر، alg=none، إعادة استخدام refresh token، IDOR، mass assignment، تلاعب بالسعر، حجز مزدوج متوازي، replay للـ webhook، رفع ملف مزيّف، XXE، HPP، body ضخم، prototype pollution…) — كلها عدّت.

---

## 1. ثغرات الويب — Injection

| الثغرة | الحماية | المكان |
|---|---|---|
| SQL Injection | كل الاستعلامات عبر Prisma (parameterized). الـ raw الوحيد `$executeRaw` بـ tagged template (parameterized)، و`$queryRawUnsafe` ممنوع | `src/prisma/prisma.service.ts` |
| NoSQL / LDAP / XPath / EL / SSTI / Template Injection | لا ينطبق — Postgres فقط، ومفيش template engine ولا LDAP ولا XPath | — |
| XSS (Stored/Reflected/DOM) · HTML Injection | الـ API بيرجّع JSON فقط مع `Content-Type: application/json` و CSP `default-src 'none'` و `nosniff`. النصوص بتتخزن زي ما هي وبتتعرض كنص في React/React Native (مفيش `dangerouslySetInnerHTML`). الملفات المرفوعة مش ممكن تتخدم كـ HTML | `src/main.ts`, `src/files` |
| XXE · XML Injection | مفيش XML parser خالص؛ الـ API يقبل `application/json` بس | `src/main.ts` |
| OS Command Injection · RCE | مفيش `exec`/`spawn`/`eval` في الكود | — |
| CRLF · HTTP Header Injection · Response Splitting | مفيش header بياخد قيمة من المستخدم؛ `X-Request-Id` الوارد بيتقبل بس لو UUID | `src/common/request-context.middleware.ts` |
| Log Injection | أي قيمة من المستخدم قبل الـ log بتتنضف من CR/LF وcontrol chars (`clean()`)؛ والنصوص المدخلة بترفض control chars و bidi overrides | `src/common/auth-context.ts`, `src/common/schemas.ts` |

## B. المصادقة والجلسات

| الثغرة | الحماية | المكان |
|---|---|---|
| Broken Authentication · Missing Authorization | الـ Guard عام على كل route؛ العام لازم يتعلّم `@Public()` صراحةً | `src/auth/auth.guard.ts` |
| وضع الزائر (Guest) | التصفّح (المدن، الأقسام، الخبيرات، البنرات، إعدادات التطبيق) يحتاج توكن: توكن زائر من `POST /auth/guest` صلاحيته 30 دقيقة (مفتاح وaud وtyp منفصلين، stateless) ومقبول على `@GuestApi()` بس، أو توكن المستخدمة/الأدمن نفسه. العام فعلاً: health، الملفات العامة، الـ webhooks، السياسات (رابط المتجر)، الدخول | `src/auth/tokens.service.ts`, `src/auth/auth.guard.ts` |
| Brute Force · Credential Stuffing · Password Spraying | حد عام 120 طلب/دقيقة/IP + حدود أشد على routes الدخول؛ قفل حساب الأدمن 15 دقيقة بعد 5 محاولات؛ قفل الرقم ساعة بعد 10 محاولات OTP فاشلة | `src/auth/*` |
| Account / User Enumeration | طلب الـ OTP بيرجع نفس الرد للرقم المسجّل والجديد؛ دخول الأدمن رسالة واحدة لكل الحالات + `argon2` وهمي عشان التوقيت يبقى متساوي | `otp.service.ts`, `admin-auth.service.ts` |
| Weak Password Policy | 12–128 حرف، حروف + أرقام، رفض الكلمات الشائعة؛ `argon2id` بإعدادات OWASP | `src/auth/passwords.ts` |
| Session Fixation · Prediction | الـ session id بيتولّد على السيرفر بعد الدخول (UUID عشوائي)، والتوكنات 256-bit من CSPRNG | `tokens.service.ts` |
| Session Hijacking · Insecure Session Management | كل access token مربوط بـ session في الـ DB وبيتفحص في كل طلب؛ refresh token مخزّن كـ HMAC بس | `auth.guard.ts` |
| Missing Session Expiration | access 15 دقيقة (أدمن 10)، refresh 30 يوم (أدمن 12 ساعة) | `src/config/env.ts` |
| Insufficient Logout | `logout` بيلغي الـ session فوراً (والـ access token بيقع في الطلب اللي بعده)؛ `logout-all`؛ تغيير كلمة السر بيقفل كل الجلسات التانية؛ حظر المستخدم بيقفل جلساته | `auth.controller.ts` |
| Password Reset vulnerabilities | رمز SMS للأدمن على رقم الاستعادة المسجّل في حسابه: نفس الرد (ticket) سواء الحساب موجود أو لا أو عليه حد (Enumeration) والـ SMS بتتبعت في الخلفية، الرمز مربوط بـ ticket في httpOnly cookie عند المتصفح اللي طلبه، 6 أرقام CSPRNG والمخزّن HMAC بس، 10 دقايق، 5 محاولات بتتعد atomically قبل المقارنة، استخدام واحد (compare-and-set)، الرمز الجديد يلغي القديم، 60 ثانية بين الرموز و 3/ساعة للحساب + throttle للـ IP، النجاح يفك القفل وينهي كل الجلسات والتحقق بخطوتين يفضل مطلوب. تغيير رقم الاستعادة لنفسك يحتاج كلمة المرور ويلغي أي رمز مُرسل | src/auth/admin-password-reset.service.ts, PUT /admin/auth/phone |
| OTP Brute Force · OTP Bypass · SMS Flooding | كود من CSPRNG، مخزّن HMAC، 5 دقايق، 5 محاولات (العدّ atomic قبل المقارنة)، استخدام مرة واحدة (compare-and-set)، 45 ثانية بين الطلبات، 5/ساعة للرقم، 20/ساعة للـ IP، advisory lock ضد السباق | `src/auth/otp.service.ts` |
| MFA Bypass · MFA Fatigue | MFA للأدمن لسه مش مبني (التصميم ما وصلش) — **مطلوب قبل الإطلاق** | — |
| Insecure Remember Me | لا ينطبق — مفيش cookies؛ الـ refresh token بيتخزن في SecureStore في الموبايل | — |

> ملاحظة: الـ OTP 4 أرقام عشان يطابق تصميم التطبيق. مع الحدود دي المهاجم عنده ≈ 10 محاولات/ساعة من 10,000. للأمان الأعلى: `OTP_LENGTH=6` في `.env` + تعديل شاشة التطبيق.

## C. التحكم في الوصول

| الثغرة | الحماية |
|---|---|
| IDOR · BOLA · Horizontal PE | الملكية جوه الـ `where` نفسه (`{ id, customerId }`, `{ id, expertId }`)، و"مش بتاعك" = 404 زي "مش موجود"؛ الـ IDs كلها UUID عشوائية |
| BFLA · Vertical PE | `@Roles('EXPERT')` لـ routes الخبيرة، `@AdminApi()` + `@RequirePermissions()` للأدمن؛ الدور والصلاحيات بتتقري من الـ DB في كل طلب، **مش** من التوكن |
| Privilege Escalation (أدمن) | الأدمن ما يقدرش يدّي صلاحية مش عنده، ولا يعدّل دوره/حالته، ولا يمس حساب المالك، والـ ADMINS تحتاج كل الصلاحيات (`src/admin/admins.admin.controller.ts`) |
| Forced Browsing · Debug Endpoints | مفيش Swagger ولا debug routes في production؛ `dev-confirm` بيرجع 404 في production |
| Path / Directory Traversal | الملفات بتتخزن باسم UUID من السيرفر، مسار الملف بيتبني من الـ UUID بس ويتأكد إنه جوه `UPLOAD_DIR`؛ اسم الملف من العميل بيتجاهل |
| Multi-Tenant Isolation | العميلة/الخبيرة/الأدمن ليهم audience وسر JWT مختلف — توكن العميلة مستحيل يعدّي على routes الأدمن |

## D. المتصفح والواجهة

| الثغرة | الحماية |
|---|---|
| CSRF | التوكن في header `Authorization` مش في cookie، فالمتصفح ما يبعتهوش تلقائياً |
| CORS Misconfiguration | allowlist بالـ origin بالظبط من `CORS_ORIGINS`، `credentials: false` |
| Clickjacking | `X-Frame-Options` + `frame-ancestors 'none'` |
| CSP Misconfiguration | `default-src 'none'` (API مش بيقدّم HTML) |
| Open Redirect | مفيش redirects؛ روابط البنرات allowlist لشاشات داخل التطبيق بس (`src/banners/banner-rules.ts`) حسب التطبيق، والقسم/الخبيرة لازم يكونوا موجودين |
| تضخيم إحصائيات البنرات | `POST /banners/events` عام: كل بنر يتحسب مرة واحدة في الطلب، 30 طلب/دقيقة لكل IP، والبنرات المخفية/غير الموجودة بتتجاهل — الأرقام مؤشر تسويقي مش بيانات مالية |
| Prototype Pollution | query parser بسيط (بدون objects متداخلة)، الـ JSON parser يرفض `__proto__`/`constructor`/`prototype`، و zod بيبني object جديد |
| Web Cache Deception / Poisoning | `Cache-Control: no-store` على كل الردود + `Vary: Authorization` |
| DOM Clobbering · CSTI · SRI · Tabnabbing · postMessage | تخص الواجهات — لا تنطبق على الـ API. في `hawaa-admin`: `rel="noopener"` للروابط الخارجية وعدم استخدام `dangerouslySetInnerHTML` |

## E. رفع الملفات

| الثغرة | الحماية |
|---|---|
| Unrestricted / Malicious Upload · MIME / Extension Bypass | النوع بيتحدد من **bytes الملف** (magic bytes): JPEG/PNG/WebP، و PDF للشهادات بس؛ `Content-Type` واسم الملف من العميل بيتجاهلوا |
| حجم / عدد | 5MB، ملف واحد لكل طلب، 20 رفع/دقيقة، 200/يوم لكل مستخدم |
| Path Traversal · Zip Slip · Arbitrary File Write | اسم التخزين UUID من السيرفر، بدون امتداد، كتابة بـ flag `wx`؛ مفيش فك ضغط |
| Insecure Download · LFI/RFI · Arbitrary File Read | التحميل بالـ ID بس من الـ DB؛ الملفات الخاصة (الشهادات) لصاحبتها والأدمن؛ `nosniff` و PDF دايماً `attachment` |

## F. الخادم والبنية

| الثغرة | الحماية |
|---|---|
| SSRF · DNS Rebinding | السيرفر ما بيعملش أي طلب لرابط من المستخدم؛ روابط السوشيال https و allowlist دومينات، وبتتخزن بس |
| Information Disclosure · Verbose Errors · Stack Traces | فلتر أخطاء موحد: `{code, message, requestId}` بس؛ الـ stack في الـ log على السيرفر |
| Debug Mode · Exposed Source Maps | لا يوجد debug endpoint؛ الـ source maps في `dist` ما تتخدمش (مفيش static serving) |
| Exposed Environment Variables | `.env` في `.gitignore`؛ التحقق عند الإقلاع يطبع **أسماء** المتغيرات الناقصة بس |
| Security Misconfiguration | السيرفر يرفض يقوم لو أي سر ضعيف/مكرر أو SMS console في production |
| Insecure Deserialization | `JSON.parse` بس + schema validation؛ مفيش deserialization لـ objects/classes |
| Host Header Injection | مفيش روابط بتتبني من `Host` |
| Request Smuggling | مسؤولية الـ reverse proxy — استخدم proxy حديث (Cloudflare/nginx) بإعدادات افتراضية، و `TRUST_PROXY` = عدد الـ hops الحقيقي |
| Insecure TLS (DB) | `sslmode=verify-full` مع Neon |

---

## 2. API

| الثغرة | الحماية |
|---|---|
| BOPLA · Mass Assignment · Excessive Data Exposure | `z.strictObject` يرفض أي حقل زيادة؛ الردود بـ Prisma `select` محدد (رقم جوال العميلة ما يظهرش للخبيرة؛ الـ IBAN آخر 4 أرقام بس؛ `passwordHash` ما يرجعش أبداً) |
| API Key Leakage · Token Exposure in URL/Logs | مفيش API keys للعملاء؛ التوكن من الـ header بس (التوكن في الـ query بيتجاهل)؛ مفيش logging للـ bodies أو headers |
| Parameter Pollution · HPP | الـ query المكرر بيبقى array ويفشل الـ schema → 400 |
| Improper Input Validation | كل مدخل له schema بحدود (طول، نطاق، regex)؛ أرقام الجوال تتطبّع لـ `+9665XXXXXXXX` |
| JSON Injection | الـ JSON بيتولّد بـ `JSON.stringify` بس |
| GraphQL (Injection / Introspection / Depth / Complexity) | لا ينطبق — REST فقط |
| Unrestricted Resource Consumption · DoS · Pagination Abuse | rate limit عام + لكل route، `pageSize ≤ 50`، body ≤ 100KB، `statement_timeout` 10 ثواني على الـ DB، حد 5 خدمات لكل حجز. **DDoS**: مسؤولية CDN/WAF قدام السيرفر |
| Batch Request Abuse | مفيش batch endpoints |
| Swagger / Docs Exposure | مفيش Swagger |
| HTTP Method Tampering | Nest بيسجّل الـ methods المحددة بس؛ الباقي 404؛ CORS بيسمح بـ 5 methods |
| Improper Content-Type Validation | JSON parser للـ `application/json` بس؛ الرفع `multipart/form-data` لـ route الرفع بس |
| Missing Security Headers | helmet: HSTS، CSP، nosniff، frame-options، referrer-policy… |
| API Versioning | كل الـ routes تحت `/api/v1` |

## F. منطق الأعمال

| الثغرة | الحماية | المكان |
|---|---|---|
| Price / Discount Manipulation · Payment Bypass | العميل يبعت **إيه** عايز بس (خبيرة، خدمة، خيار، موعد)؛ السعر والخصم والعربون بيتحسبوا على السيرفر من الـ DB | `src/bookings/pricing.service.ts` |
| Negative Quantity | المرافقات 0..`maxCompanions`، الأسعار > 0، و CHECK constraints في الـ DB | migration `check_constraints` |
| Coupon Abuse | الصلاحية والتواريخ والمدينة والحد الأدنى وعدد مرات الاستخدام للعميلة و"عميلات جدد"، وزيادة العدّاد بـ update مشروط + advisory lock لكل (كوبون، عميلة) | `pricing.service.ts`, `bookings.service.ts` |
| Race Condition · TOCTOU · Double Booking | جدول `SlotLock` بمفتاح (خبيرة، ساعة) → حجزين لنفس الساعة مستحيل حتى بالتوازي؛ كل تغيير حالة compare-and-set (`updateMany where status = المتوقع`) | `bookings.service.ts` |
| Duplicate Transaction · Replay | `Idempotency-Key` إجباري للحجز؛ الـ webhook بـ event id فريد؛ قيود `unique(kind, refId)` في دفتر المحفظة تمنع استرداد/أرباح مرتين | |
| Payment Status Manipulation | الحجز يتأكد من webhook موقّع HMAC + نافذة 5 دقايق + مطابقة المبلغ بس — مفيش endpoint للعميل يغيّر الحالة | `src/payments` |
| Booking / Workflow Bypass | الخبيرة ما تأكدش خدمة قبل موعدها؛ الإلغاء قبل الموعد بس وبسياسة الإعدادات (مجاني ≥ 24 ساعة)؛ الحجوزات غير المدفوعة تتلغي بعد 15 دقيقة وتفك المواعيد | `bookings.service.ts` |
| Limit Bypass (السحب) | خصم الرصيد بـ update مشروط (`balance >= amount`) + CHECK `walletBalance >= 0` | `src/wallet` |
| Account / Email Verification Bypass | الدخول نفسه هو التحقق من الرقم (OTP)؛ الخبيرة لازم طلب انضمام يعتمده أدمن (compare-and-set ضد الاعتماد المزدوج) | `src/join`, `src/admin` |
| Inventory Manipulation | المواعيد هي "المخزون" — محمية بـ SlotLock |

---

## 3. JWT

| الثغرة | الحماية |
|---|---|
| alg=none · Algorithm Confusion · RS256→HS256 · Invalid/Untrusted Algorithm | `algorithms: ['HS256']` ثابتة في التحقق؛ المفتاح ثابت على السيرفر |
| Weak Secret · Secret Brute Force | أسرار ≥ 32 بايت عشوائية، مختلفة لكل audience، والسيرفر يرفض يقوم بسر ضعيف أو مكرر |
| Missing / Bypassed Signature Verification | `jose.jwtVerify` في الـ Guard على كل route محمي |
| JWK / JKU / X5U / kid Injection · Key Confusion | الـ header ما بيختارش المفتاح أبداً — المفتاح مثبّت في الكود |
| exp / iss / aud / sub / nbf / typ | كلها **إجبارية** ومتفحصة (`requiredClaims` + `typ: at+jwt` + `maxTokenAge`)، clock skew 30 ثانية |
| Claim / Role Tampering | التوكن فيه `sub` و `sid` بس؛ الدور والصلاحيات من الـ DB |
| Token Replay · Theft · Not Revoked | عمر 15 دقيقة + فحص الـ session في الـ DB كل طلب (logout/حظر = توقف فوري) |
| Refresh Token Reuse · Rotation Failure · Concurrent Refresh Race | refresh token مرة واحدة، يتبدل كل مرة، الاستخدام compare-and-set؛ إعادة استخدام قديم أو سباق = إلغاء الجلسة كلها |
| Long-Lived Access Token | 15 دقيقة (أدمن 10) |
| Token Exposure in URL / Logs | من الـ header بس، ومفيش logging للـ headers |
| Insecure Token Storage | الموبايل: access token في الذاكرة و refresh token في `expo-secure-store` (Keychain/Keystore). لوحة التحكم: التوكنات في cookies `HttpOnly` + `SameSite=Strict` + `__Host-` (Server Actions + `proxy.ts`)، ما بتوصلش لـ JavaScript المتصفح خالص |
| Cross-JWT Confusion · Cross-Service Trust | `aud` و سر مختلف للتطبيق ولوحة التحكم |
| Nested JWT · JWE · crit headers · Parsing Differential | يقبل JWS compact فقط (regex + حد 2048 حرف)؛ `jose` يرفض `crit` غير المعروف |

## 4. إضافية

| الثغرة | الحماية |
|---|---|
| ReDoS | كل الـ regex بسيطة ومحدودة الطول (ومدخلاتها محدودة الطول قبل التقييم) |
| Supply Chain · Dependency Confusion | `package-lock.json`؛ npm 11 بيمنع install scripts إلا المعتمدة (argon2، prisma engines بس)؛ `npm audit --omit=dev` = 0 ثغرات. الثغرات في أدوات التطوير (Nest CLI) مش بتوصل للـ production |
| Subdomain Takeover · DNS | بنية تحتية — مراجعة سجلات DNS عند النشر |
| WebSocket Hijacking / Authorization | لا ينطبق — مفيش WebSockets |

---

## قبل الإطلاق (checklist)

- [ ] **تغيير كلمة سر قاعدة بيانات Neon** — الرابط اتشارك في محادثة، فاعتبره مكشوف. بعد التغيير حدّث `.env`.
- [ ] أسرار production جديدة (مش نفس بتاعة التطوير) في secret manager، مش في ملف.
- [ ] مزود SMS حقيقي + بوابة دفع حقيقية (وتوقيع الـ webhook بتاعها).
- [ ] MFA لحسابات الأدمن.
- [ ] Redis للـ rate limiting لو أكتر من نسخة.
- [ ] تخزين الملفات على S3/R2 (private bucket) + فحص فيروسات للـ PDF.
- [ ] HTTPS فقط خلف proxy/CDN مع WAF وحماية DDoS، و `TRUST_PROXY` مضبوط.
- [ ] نسخ احتياطي للـ DB (Neon PITR) ومراقبة الـ logs للـ `refresh_token_reuse` و `login_locked`.
