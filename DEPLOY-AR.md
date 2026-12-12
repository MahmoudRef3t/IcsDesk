# نشر Ics Desk على الإنترنت (بدون سيرفر خاص)

البرنامج كان بيشتغل على جهاز واحد لأن عنوان السيرفر الافتراضي كان `http://localhost:8080`.
دلوقتي بقى فيه سيرفر شغّال على الإنترنت، فالتطبيق يقدر يوصّل جهازين على شبكتين مختلفتين.

## 1. السيرفر (Signaling) — شغّال بالفعل

- العنوان: **https://icsdesk-signal.onrender.com**
- فحص الحالة: https://icsdesk-signal.onrender.com/health
- WebSocket: `wss://icsdesk-signal.onrender.com/ws`
- المستضيف: Render — خطة Free، منطقة Virginia، بدون أي بطاقة دفع.
- المشروع: نفس مستودع GitHub (المجلد `server/`)، والـ Deploy بيحصل تلقائياً مع كل تعديل على `main`.

السيرفر نفسه ما اتغيّرش: نفس `server/server.js`. اللي اتغيّر هو مكان تشغيله فقط.

### إعادة النشر أو تعديل السيرفر

1. عدّل الملفات في `server/` على فرع `main`.
2. Render هيبني وينشر لوحده (Auto-Deploy).
3. تابع النتيجة من: https://dashboard.render.com → خدمة `icsdesk-signal` → Logs.

أو من ملف `render.yaml` الموجود في الجذر: من لوحة Render اختار **New → Blueprint** واختار المستودع، وهيقرأ الإعدادات كلها من الملف.

### حدود الخطة المجانية (مهمة)

- الخدمة بتنام بعد 15 دقيقة بدون أي اتصال، وأول اتصال بعد النوم بياخد حوالي دقيقة (التطبيق بيحاول يعيد الاتصال لوحده).
- القرص مؤقت: ملف `server/data.json` (سجل الأجهزة) بيتمسح مع كل إعادة تشغيل. معرّف الجهاز نفسه محفوظ على الجهاز، فالاتصال ما بيتأثرش، لكن حماية «محدش يقدر ياخد معرّفك» بتبدأ من جديد بعد كل إعادة تشغيل.
- 750 ساعة تشغيل شهرياً على مستوى الحساب.

## 2. TURN — لتخطي الشبكات المغلقة

من غير TURN، جهازين ورا شبكتين مقيّدتين (NAT صارم / شبكات الشركات) مش هيقدروا يتوصلوا مباشرة.

بيانات TURN **مش موجودة في الكود ولا في المستودع**. السيرفر بيوزّعها على التطبيق من نقطة:

```
GET https://icsdesk-signal.onrender.com/ice
```

والسيرفر بيقراها من متغيّرات البيئة بتاعته على Render:

| المتغيّر | القيمة |
| --- | --- |
| `TURN_URLS` | الروابط مفصولة بفاصلة: `turn:global.relay.metered.ca:80,turn:global.relay.metered.ca:80?transport=tcp,turn:global.relay.metered.ca:443,turns:global.relay.metered.ca:443?transport=tcp` |
| `TURN_USERNAME` | اسم المستخدم من لوحة Metered |
| `TURN_CREDENTIAL` | كلمة السر من لوحة Metered |

التطبيق بيسأل `/ice` أول ما يفتح، وبيحفظ النتيجة في الذاكرة بس (مش في ملف الإعدادات)، فلما تغيّر بيانات TURN التطبيق بياخد الجديد تلقائياً.

- الحد المجاني في Metered: **500 ميجابايت شهرياً** من ترافيك التمرير (داخل + خارج)، وتوجيه تلقائي لأقرب سيرفر، ومنافذ UDP و TCP و TLS على 80 / 443 / 3478.
- 500 ميجا تكفي للتجربة، مش للاستخدام اليومي. للاستخدام الجدي: خطة Growth (150 جيجا) أو سيرفر TURN خاص.
- لو حبيت توقف بيانات TURN في أي وقت: امسح المتغيّرات من Render، والتطبيق هيكمّل بـ STUN بس.

### TURN خاص (اختياري، لو جبت VPS بعدين)

ملف الإعداد جاهز في `deploy/coturn/turnserver.conf`. الخطوات:

```bash
apt install coturn
cp deploy/coturn/turnserver.conf /etc/turnserver.conf
# عدّل external-ip و realm و user=icsdesk:كلمة-سر-طويلة
sed -i 's/^#TURNSERVER_ENABLED/TURNSERVER_ENABLED/' /etc/default/coturn
systemctl restart coturn
```

افتح في الفايروول: `3478/udp`, `3478/tcp`, `5349/tcp`, `5349/udp`, و `49160-49200/udp`.
وبعدين حط رابطه في `TURN_URLS` على Render مع نفس اسم المستخدم وكلمة السر.

## 3. إعداد التطبيق

`app/config.json` بقى فيه:

- `server`: عنوان السيرفر الجديد.
- `ice`: قائمة STUN العامة فقط (من غير أي بيانات TURN، لأنها بتيجي من السيرفر).

وملف `app/build/icon.b64` هو أيقونة التطبيق كنص، وبيتحوّل لـ `app/build/icon.png` وقت البناء. الخطوات كاملة في القسم 5.

التطبيق بيقرأ الملف ده أول تشغيل فقط. لو الجهاز عنده إعدادات قديمة محفوظة، غيّر العنوان من شاشة **الإعدادات** داخل التطبيق (خانة «عنوان السيرفر») أو من خانة «خوادم TURN» (JSON).

## 4. اختبار جهازين على شبكتين مختلفتين

سيرفر واحد ما يقدرش يشغّل نسختين من التطبيق (قفل النسخة الواحدة). الاختبار بيتم بسيرفرين من GitHub Actions في نفس الوقت:

- افتح: **Actions → Cross-network session test → Run workflow**.
- الوظيفة `build` تبني التطبيق مرة واحدة.
- الوظيفة `host` تشغّل جهازاً مُتحكَّماً به (معرّف 111111111) وتقبل نافذة الإذن.
- الوظيفة `controller` تشغّل جهازاً متحكِّماً (معرّف 222222222) وتتصل بالمعرّف الأول.
- كل وظيفة تطبع سطراً في السجل بالشكل `RESULT:host:{...}` و `RESULT:controller:{...}` فيه: هل ظهرت نافذة الإذن، هل الاتصال نجح، معدل الإطارات، الدقة، معدل البت، زمن الذهاب والعودة، واستهلاك المعالج.

التشغيل ده بيستهلك دقائق من حصة GitHub Actions (المستودع خاص، فالدقيقة بتتحسب مضاعفة).

## 5. بناء التطبيق على جهازك (من غير GitHub Actions)

لو حصة GitHub خلصت أو مش عايز تنتظر، تقدر تبني الملف بنفسك على ويندوز. محتاج **Node.js 18 أو أحدث** ونت.

**١) افتح PowerShell في مجلد المشروع** (المجلد اللي فيه `app` و `server`)، وبعدين حوّل الأيقونة من النص لصورة:

```powershell
New-Item -ItemType Directory -Force -Path app\build | Out-Null
$png = (Get-Content -Raw app\build\icon.b64) -replace '\s',''
[IO.File]::WriteAllBytes("$PWD\app\build\icon.png", [Convert]::FromBase64String($png))
Add-Type -AssemblyName System.Drawing
$img = [System.Drawing.Image]::FromFile("$PWD\app\build\icon.png")
"icon.png $($img.Width)x$($img.Height)"; $img.Dispose()
```

لازم تطلع لك سطر فيه `512x512`. لو طلع خطأ، معناها إن الملف `icon.b64` مش موجود أو ناقص.

**٢) نزّل المكتبات وابنِ الملف:**

```powershell
cd app
npm install
npm run dist
```

**٣) هتلاقي الملفات جاهزة في:**

```
app\dist\IcsDesk Setup 2.0.0.exe      (مثبّت)
app\dist\IcsDesk 2.0.0.exe            (نسخة محمولة)
```

**٤) اتأكد إن الأيقونة ركبت فعلاً** (بدل ما تفترض):

```powershell
Add-Type -AssemblyName System.Drawing
$exe = Get-ChildItem app\dist\win-unpacked -Filter 'Ics Desk.exe' | Select-Object -First 1
$ico = [System.Drawing.Icon]::ExtractAssociatedIcon($exe.FullName)
$bmp = $ico.ToBitmap()
$bmp.Save("$PWD\exe-icon.png", [System.Drawing.Imaging.ImageFormat]::Png)
"اتسحبت أيقونة $($bmp.Width)x$($bmp.Height) من $($exe.Name)"
```

افتح `app\exe-icon.png` وقارنها بالأيقونة اللي اخترتها. لو هي هي، فالأيقونة جوه الملف فعلاً.

**ملاحظة:** لو ظهرت رسالة عن توقيع الكود (code signing) تجاهلها، الملف بيتبني بدون توقيع وده طبيعي.
