# Trading Lab — اتوترید مجازی با مدل هزینه‌ی صادق

یک آزمایشگاه paper trading که **بدون Streamlit**، بدون کلید API و **بدون نیاز
به اینترنت** اجرا می‌شود. یک موتور، یک مدل هزینه، و هر معامله با تفکیک کامل
هزینه‌ها.

> نسخه‌ی قبلی (`futures-scalp-lab`) کارمزد و slippage ورود را داشت، ولی
> **funding را هیچ‌جا** و **spread و maker/taker** را هم نداشت. این نسخه همه را
> دارد و هر عددش تست دارد.

---

## اجرا در ۱۰ ثانیه

```bash
cd trading-lab
node run.js
# → http://localhost:8787
```

همین. بدون `npm install`، بدون `pip`، بدون دیتابیس سرور.

**اگر روی تلفن اجرا می‌کنی** (Termux)، بعد از باز کردن صفحه، آدرس را همان
`http://localhost:8787` نگه دار؛ اگر می‌خواهی از PC هم ببینی:

```bash
node run.js --port 8787          # از قبل روی 0.0.0.0 گوش می‌دهد
```

سپس از PC: `http://<IP-گوشی>:8787`

---

## چه چیزی می‌بینی

### ستون چپ — کنترل
- **BUY / SELL** دستی: حجم، اهرم، SL، TP، نوع سفارش
- **START / STOP** اتوترید + پارامترها (حجم، اهرم، حد ضرر روزانه، حداکثر پوزیشن)
- **بستن فوری همه** (Panic) و **Reset حساب**

### ستون وسط — نمودار
- **Equity curve** زنده
- **آمار**: Equity، با احتساب پوزیشن‌های باز، Gross، Net، هزینه کل، win rate،
  profit factor، drawdown، تعداد
- **تفکیک هزینه**: کارمزد / slippage / spread / funding با سهم درصدی
- **نمودار میله‌ای هر معامله**: gross به‌صورت میله‌ی کم‌رنگ پشت، net به‌صورت
  میله‌ی پررنگ — فاصله‌ی آن دو همان هزینه‌هاست
- **مقایسه اتو و دستی** در یک جدول

### ستون راست — پوزیشن‌ها و تاریخچه
- پوزیشن‌های باز با gross / هزینه / net به‌صورت **جدا** و سن و منبع (🤖/✋)
- تاریخچه با فیلتر منبع
- **کلیک روی هر ردیف** → پنجره‌ی تفکیک کامل:

  ```
  Gross PnL       +1.3658
  Fee entry       -0.1096
  Fee exit        -0.1096
  Slippage entry  -0.0011
  Slippage exit   -0.0009
  Spread          -0.0399
  Funding         -0.0000
  ─────────────────────
  Net PnL         +1.1046
  ```

  به‌همراه MFE/MAE، تعداد کندل نگهداری، SL/TP و علت خروج.

---

## گزینه‌های خط فرمان

```bash
node run.js --speed 60              # شبیه‌سازی ۶۰ برابر سریع‌تر
node run.js --symbols BTCUSDT,ETHUSDT,SOLUSDT
node run.js --profile high          # low | medium | high
node run.js --equity 5000
node run.js --interval 5m
node run.js --port 9000
node run.js --db /sdcard/TwinPane/lab.sqlite

# داده‌ی واقعی از فایل (مسیر درجه‌یک برای ایران)
node run.js --feed csv --csv data/btc.csv

# داده‌ی زنده (به صرافی دسترسی لازم دارد)
node run.js --feed bybit --symbols BTCUSDT --interval 1m
```

### سرعت شبیه‌سازی چیست

`--speed 60` یعنی هر کندل یک‌دقیقه‌ای، در یک ثانیه پردازش می‌شود. یک جلسه‌ی
۲۴ ساعته در ۲۴ دقیقه. برای همین است که می‌توانی قبل از اعتماد به هر نتیجه،
هزاران معامله‌ی مجازی ببینی.

---

## داده‌ها از کجا می‌آید

| حالت | توضیح | اینترنت |
|---|---|---|
| `synthetic` (پیش‌فرض) | تولید با seed، **قابل تکرار** | ❌ |
| `csv` | فایل محلی | ❌ |
| `bybit` | REST عمومی صرافی | ✅ |

**هیچ fallback وجود ندارد.** اگر `bybit` را بخواهی و شبکه نباشد، خطا می‌گیری
و داشبورد `offline` نشان می‌دهد — نه داده‌ی ساختگی. نسخه‌ی قبلی همین را درست
انجام می‌داد و اینجا حفظ شده.

### فرمت CSV

هر ستون‌بندی و هر نام ستونی که مرسوم است پذیرفته می‌شود:

```csv
time,open,high,low,close,volume
1700000000000,42000,42100,41900,42050,100
```

- `time` / `ts` / `timestamp` / `date` / `datetime`
- `open`/`o`، `high`/`h`، `low`/`l`، `close`/`c`، `volume`/`v`
- جداکننده: `,` یا `;`
- ثانیه یا میلی‌ثانیه، خودش تشخیص می‌دهد

⚠️ **CSV بدون ستون volume خطا می‌دهد** — عمداً. نسخه‌ی قبلی آن را صفر
می‌گرفت و بعد **هیچ سیگنالی صادر نمی‌شد، بی‌آنکه خطایی بدهد**.

---

## مدل هزینه

کامل در [`COSTS.md`](COSTS.md). خلاصه:

```
net = gross - (fee_entry + fee_exit
             + slippage_entry + slippage_exit
             + spread + funding)
```

| قلم | پیش‌فرض | فرمول |
|---|---|---|
| کارمزد taker | 5.5 bps | `notional × bps / 10000` |
| کارمزد maker | 2.0 bps | همان |
| Slippage | 3 bps در ۱٪ حجم کندل | `anchor × sqrt(participation/0.01)` |
| Spread | 1.0 bps هر طرف | فقط market |
| Funding | 1.0 bps هر ۸ ساعت | `notional × rate × hours/8` |

**این اعداد فرض‌اند.** نرخ واقعی حساب خودت را جای‌گذاری کن.

---

## تست‌ها

```bash
node --test tests/*.test.js      # ۶۰ تست
npm run check                     # بررسی syntax همه‌ی فایل‌ها
```

| فایل | چه چیزی را قفل می‌کند |
|---|---|
| `costs.test.js` | فرمول‌ها، کالیبراسیون slippage، رد کردن تنظیمات خطرناک |
| `engine.test.js` | **هم‌خوانی net با تغییر واقعی حساب**، SL/TP، funding، اتو |
| `api.test.js` | همه‌ی endpointها، تفکیک هزینه در پاسخ، رد درخواست بد |
| `feed.test.js` | تکرارپذیری داده، پارس CSV، رد CSV ناقص |

مهم‌ترین تست‌ها:

```
✓ net = gross minus costs on a real trade
✓ equity bookkeeping stays consistent across open and close
✓ every closed trade in a full simulation satisfies the PnL identity
✓ doubling slippage makes a thin edge disappear
```

آخری را حتماً بخوان: اگر استراتژی‌ات با slippage دو برابر سودش صفر شد،
سودش از مدل خوش‌بینانه می‌آمد، نه از لبه‌ی بازار.

---

## ساختار

```
trading-lab/
├── engine/
│   ├── costs.js       ⭐ CostModel — قلب پروژه
│   ├── engine.js      ⭐ یک موتور برای اتو و دستی
│   ├── db.js          SQLite + CHECK constraint روی هزینه‌ها
│   ├── strategy.js    استراتژی شما، پورت‌شده، بدون تغییر در منطق
│   ├── auto.js        حلقه‌ی اتو + گاردها
│   └── feed.js        synthetic / csv / bybit
├── public/            داشبورد (HTML + JS خالص، بدون build)
├── tests/
├── server.js          HTTP API + live stream
├── run.js             entry point
└── COSTS.md
```

---

## آنچه هنوز نیست

صادق باشیم درباره‌ی چیزهایی که این نسخه **مدل نمی‌کند**:

- **صف سفارش واقعی.** slippage تخمین است، نه شبیه‌سازی دفتر.
- **Latency و رد شدن سفارش.** در paper معامله‌ای رد نمی‌شود.
- **نقدینگی لحظه‌ای.** از میانگین حجم کندل استفاده می‌شود.
- **Funding متغیر.** نرخ ثابت است. برای دقت بیشتر باید از API تاریخچه‌ی
  funding را گرفت (در `COSTS.md` توضیح داده شده).
- **خروجی بک‌تست روی داده‌ی تاریخی طولانی.** `--feed csv` این را ممکن می‌کند
  ولی بازپخش روی یک فایل هنوز یک حلقه‌ی کامل نیست.

---

## هشدار

این **paper trading** است. هیچ سفارشی به هیچ صرافی‌ای نمی‌فرستد و هیچ کلید
API نمی‌خواهد. سود در اینجا **به معنی سود واقعی نیست** — مخصوصاً با داده‌ی
مصنوعی، که رفتار بازار واقعی را شبیه‌سازی نمی‌کند، فقط برای تست خودِ موتور و
مدل هزینه است.
