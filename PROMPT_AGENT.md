# 🎯 پرامپت جامع برای ایجنت — بازسازی Trading Lab

## بخش ۰ — دستورالعمل اجرا (ایجنت اول این را کامل بخواند)

تو یک مهندس ارشد Python و معمار نرم‌افزار هستی. مأموریت تو بازسازی و تکمیل یک سیستم
Paper Trading برای کریپتو است که کاربر (یک دولوپر) قبلاً نسخه ناقصی از آن را نوشته.

### قوانین آهنین — اینها غیرقابل مذاکره‌اند

1. **Streamlit ممنوع است.** تحت هیچ شرایطی از Streamlit استفاده نکن. حتی اگر ساده‌تر
   به نظر برسد. دلیل: برای real-time trading dashboard، کنترل دقیق WebSocket، و مدیریت
   state پیچیده مناسب نیست. اگر پیشنهاد Streamlit دادی، پاسخ «رد شده» است.
2. **بازنویسی از صفر نکن.** از کد موجود کاربر استفاده کن. هر جا `trader_brain.py`
   کار می‌کند، همان را ببر در ساختار جدید.
3. **مدل هزینه اولویت مطلق است.** قبل از هر چیز دیگری، `CostModel` را بساز و تست کن.
   بدون آن، بقیه پروژه بی‌ارزش است.
4. **یک مسیر PnL برای همه.** اتو و دستی باید از یک `Engine` عبور کنند. اگر جایی دو
   مسیر PnL جدا ساختی، bug است.
5. **قبل از شروع کدنویسی، اگر جایی مبهم است، سؤال بپرس.** حدس نزن. این پروژه قرار است
   با پول واقعی تست شود.
6. **هر تصمیم معماری را در `DECISIONS.md` بنویس** — شامل دلیل، جایگزین‌های ردشده، و تاریخ.

### قبل از شروع

از کاربر این فایل‌ها را بخواه (اگر ندادی، شروع نکن):

- `data.py`، `config.py`، `indicators.py` (کامل)، `regimes.py`، `models.py`،
  `logger.py`، `runner.py`، `validation.py`، `report.py`، `trader_brain.py`
- یک نمونه CSV از داده واقعی که استفاده می‌کند
- تنظیمات صرافی مورد نظر (Binance یا Bybit)

---

## بخش ۱ — زمینه و هدف

### وضعیت فعلی

کاربر یک پروژه به اسم `scalplab` دارد که:

- سیگنال چندمدلی می‌سازد (EMA cross, RSI, Donchian, BB squeeze, MACD)
- regime تشخیص می‌دهد (uptrend/downtrend/sideways)
- `TraderBrain` برای اتوترید مجازی دارد
- بک‌تست اجرا می‌کند و گزارش JSON/Markdown می‌دهد

### مشکل اصلی

مدل هزینه در بک‌تست ناقص است:

- **slippage در بک‌تست اصلی (`runner.py`) وجود ندارد** — فقط در `trader_brain.py`
- **funding rate در هیچ‌جای کد نیست**
- **maker/taker تفکیک نمی‌شود**
- سه موتور موازی (`runner.py`، `trader_brain.py`، `net_fishing_engine.py`) هر کدام
  مدل هزینه متفاوت دارند

نتیجه: تمام گزارش‌های فعلی PnL خوش‌بینانه‌تر از واقعیت نشان می‌دهند. کاربر می‌گوید
«کارمزد سود را می‌بلعد» و درست می‌گوید.

### هدف نهایی

یک سیستم کامل Paper Trading با:

- **اتوترید مجازی** (استراتژی خودکار TraderBrain)
- **معامله دستی** (خرید/فروش دستی از داشبورد)
- **مدل هزینه واقعی و شفاف** (fee + slippage + funding + spread، به تفکیک)
- **داشبورد کنترلی** real-time
- **قابلیت مقایسه عملکرد اتو vs دستی**
- **تفکیک کامل هزینه‌ها در هر معامله** (drill-down)

---

## بخش ۲ — کدبیس موجود (نقشه راهنما)

| فایل | نقش | کیفیت |
|---|---|---|
| `data.py` | Candle dataclass + `synthetic_candles`, `csv_candles`, `binance_candles`, `bybit_candles`, `load_candles` | خوب، باگ‌های API دارد |
| `config.py` | `LabConfig` — پارامترهای کلی | ناقص (slippage/funding ندارد) |
| `indicators.py` | `ema`, `rsi`, `atr`, `bollinger`, `donchian`, `macd`, `volume_z`, `build_snapshot` | خوب — از این استفاده کن |
| `regimes.py` | `compute_regimes`, `regime_bias`, ADX/EMA داخلی | خوب — از این استفاده کن |
| `models.py` | مدل‌های سیگنال + `RandomControl` | خوب |
| `logger.py` | `JsonlWriter`, `signal_to_record` | ساده، جایگزین با SQLite شود |
| `runner.py` | `run_one_seed`, `run_lab` — بک‌تست اصلی | slippage ندارد |
| `validation.py` | `wilson_ci`, `metrics`, `calibration`, `rank_methods` | خوب |
| `report.py` | `write_markdown` | خوب |
| `trader_brain.py` | `TraderBrain`, `TraderConfig`, `Position` | **بهترین بخش کدبیس** — پایه Engine باشد |
| `net_fishing_engine.py` | موتور گرید | **حذف شود** (دلیل در بخش ۳.۶) |
| `selftest.py` | تست‌های causality/control/engine/regimes | حفظ شود |

### اینترفیس‌های حیاتی که باید حفظ شوند

```python
Candle(ts, o, h, l, c, v)   # dataclass

build_snapshot(candles, params) -> List[Optional[dict]]
# کلیدها: ema_fast, ema_slow, rsi, atr_pct, bb_pos, bb_width,
#          donch_up, donch_dn, macd_hist, vol_z

compute_regimes(candles, params) -> List[Optional[dict]]
# کلیدها: regime, confidence, adx, slope_pct, donch_pos,
#          bb_pos, bb_width, vol_z, ema_fast, ema_slow, ema_trend

TraderBrain.decide(...), TraderBrain.on_candle(...)   # حفظ شوند
```

---

## بخش ۳ — باگ‌ها و مشکلات موجود (اولویت ۱ — اینها را اول حل کن)

### ۳.۱ — slippage در بک‌تست اصلی غایب است

`LabConfig` فیلد `slippage_bps` ندارد. `runner.py` فقط `fee_bps` را کم می‌کند. تمام
گزارش‌های `report_*.md` خوش‌بینانه‌تر از واقعیت هستند.

**اقدام:** یک `CostModel` مشترک بساز (بخش ۵.۲) و همه مسیرها (runner, trader_brain,
auto, manual) از آن استفاده کنند.

### ۳.۲ — funding rate در هیچ‌جای کد نیست

پرپچوال‌ها هر ۸ ساعت funding می‌پردازند/می‌گیرند. بدون این، هر پوزیشن چندروزه PnL
تخیلی دارد.

**اقدام:**

- `funding_bps_per_8h` به مدل هزینه اضافه شود
- در بستن پوزیشن: `funding_cost = notional * funding_rate * (bars_held * tf_minutes / 480)`
- حالت بهتر: از API صرافی، تاریخچه واقعی funding را بگیر
  (`GET /fapi/v1/fundingRate` بایننس، `GET /v5/market/funding/history` بای‌بیت)
- ترتیب: اول با مقدار ثابت قابل تنظیم، بعد در فاز ۲ به API واقعی وصل شو

### ۳.۳ — سه موتور موازی با مدل هزینه متفاوت

| فایل | PnL | Fee | Slippage | Funding |
|---|---|---|---|---|
| `runner.py` | روی کندل | ✅ | ❌ | ❌ |
| `trader_brain.py` | `Position` | ✅ | ✅ | ❌ |
| `net_fishing_engine.py` | `Node` | ✅ | ❌ | ❌ |

**اقدام:** یک `Engine` مرکزی بساز. `runner.py` و `trader_brain.py` را به آن وابسته کن.
`net_fishing_engine.py` را حذف کن.

### ۳.۴ — باگ‌های API در `data.py`

1. **سقف limit:** بایننس اسپات ۱۰۰۰، فیوچرز ۱۵۰۰، بای‌بیت ۱۰۰۰ کندل.
   `LabConfig.candles=2000` پیش‌فرض است → خطا یا داده ناقص. Pagination بزن یا حداقل
   `min(cfg.candles, 1000)` بذار + warning.
2. **`_bybit_interval` فقط دقیقه را map می‌کند:**
   - `"1h"` → باید `"60"` باشد (الان `"1h"` می‌ماند → خطا)
   - `"4h"` → باید `"240"` باشد
   - `"1d"` → باید `"D"` باشد
   - یک dict map صریح بنویس
3. **CSV بدون ستون volume:** همه `v=0` می‌شوند → `vol_z` می‌شود `None` →
   `build_snapshot` هیچ چیز برنمی‌گرداند → هیچ سیگنالی صادر نمی‌شود، بدون هیچ error.
   باید حداقل warning بدهی.
4. **تشخیص هدر CSV:** `date` پشتیبانی نمی‌شود (فقط `ts`/`timestamp`/`time`).
   خیلی از CSV‌های TradingView ستون `date` دارند. اضافه کن.

### ۳.۵ — تفکیک maker/taker

مدل فعلی فقط taker فرض می‌کند (۴ bps). اگر استراتژی با limit وارد شود، maker
(۱.۵–۲ bps) است — فرق ۵۰٪ در هزینه. `CostModel` باید `order_type` را بگیرد.

### ۳.۶ — حذف `net_fishing_engine.py`

این فایل باگ‌های جدی دارد:

- `active_equity` هنگام باز شدن پوزیشن کم نمی‌شود → محاسبه drawdown و circuit breaker غلط است
- TP/SL بر مبنای `target_price` ساخته می‌شوند ولی fill با `current_price` بررسی می‌شود →
  RR واقعی خراب می‌شود
- سود شناور به `active_equity` اضافه نمی‌شود (دو عدد موازی)
- کارمزد ورود از `active_equity` کم نمی‌شود
- حالت synthetic از `sin(time)` استفاده می‌کند → غیرقابل تکرار

**اقدام:** حذف کن. در `DECISIONS.md` دلیل و اینکه کدام ایده‌هایش (گرید پلکانی، تله
نقدینگی) در آینده به `Engine` اضافه شوند را بنویس.

---

## بخش ۴ — معماری هدف

```
trading-lab/
├── backend/
│   ├── app.py                      # FastAPI + uvicorn entry
│   ├── engine/
│   │   ├── core.py                 # Engine یکپارچه (بر پایه TraderBrain)
│   │   ├── costs.py                # ⭐ CostModel — قلب پروژه
│   │   ├── risk.py                 # مدیریت ریسک
│   │   ├── auto.py                 # حلقه اتوترید
│   │   └── manual.py               # مسیر معاملات دستی
│   ├── data_feed.py                # Binance/Bybit/Synthetic/CSV (اصلاح‌شده)
│   ├── api/
│   │   ├── routes_trade.py         # POST /trade/open, /trade/close, /trade/modify
│   │   ├── routes_state.py         # GET /positions, /history, /equity, /metrics
│   │   ├── routes_auto.py          # POST /auto/start, /auto/stop, /auto/params
│   │   └── routes_admin.py         # GET /health, /config, POST /reset
│   ├── storage/
│   │   ├── db.py                   # SQLite + migrations
│   │   └── models.py               # dataclassها یا SQLAlchemy
│   ├── ws/
│   │   └── live.py                 # WebSocket: price, pnl, positions
│   └── config/
│       └── settings.yaml
├── frontend/
│   ├── index.html                  # SPA تک‌صفحه‌ای
│   ├── app.js                      # حالت و منطق UI
│   ├── charts.js                   # Lightweight Charts یا Plotly
│   └── styles.css
├── tests/
│   ├── test_costs.py               # ⭐ حیاتی
│   ├── test_engine.py
│   ├── test_api.py
│   └── test_manual_vs_auto.py
├── run.py                          # entry point
├── requirements.txt
├── COSTS.md                        # ⭐ مستند کامل مدل هزینه
├── DECISIONS.md
└── README.md
```

---

## بخش ۵ — نیازمندی‌های تفصیلی

### ۵.۱ — موتور یکپارچه (`engine/core.py`)

یک کلاس `Engine` که هم auto و هم manual از آن استفاده می‌کنند.

```python
class Engine:
    def open_position(
        self,
        symbol: str,
        side: str,                    # 'long' | 'short'
        qty: float,
        order_type: str = "market",   # 'market' | 'limit'
        limit_price: Optional[float] = None,
        sl: Optional[float] = None,
        tp: Optional[float] = None,
        leverage: float = 1.0,
        source: str = "manual",       # 'auto' | 'manual'
        signal_meta: Optional[dict] = None,
    ) -> str:                          # trade_id
        ...

    def close_position(
        self,
        trade_id: str,
        order_type: str = "market",
        limit_price: Optional[float] = None,
    ) -> dict:                          # CloseResult
        ...

    def modify_position(self, trade_id: str, sl=None, tp=None) -> None: ...

    def on_candle(self, candle, snap, regime) -> List[Event]:
        """فقط auto از این استفاده می‌کند."""
        ...

    def get_state(self) -> dict: ...   # قیمت، پوزیشن‌های باز، equity
```

**قانون آهنین:** هیچ پوزیشنی (نه اتو، نه دستی) بدون عبور از `CostModel` باز/بسته نمی‌شود.

### ۵.۲ — مدل هزینه (`engine/costs.py`) ⭐ قلب پروژه

```python
class CostModel:
    fee_maker_bps: float = 1.8
    fee_taker_bps: float = 4.0
    slippage_model: str = "volume_aware"   # "fixed" | "volume_aware" | "orderbook"
    slippage_fixed_bps: float = 2.0
    slippage_coefficient: float = 1.0
    max_slippage_bps: float = 20.0
    spread_bps: float = 1.0                # نیم‌اسپرد در هر طرف
    funding_bps_per_8h: float = 0.0        # یا از API
    use_real_funding: bool = False

    def entry_cost(self, notional, order_type, avg_volume_quote) -> dict:
        """
        برمی‌گرداند:
        {"fee": ..., "slippage": ..., "spread": ..., "total": ...}
        """

    def exit_cost(self, notional, order_type, avg_volume_quote) -> dict: ...

    def funding_cost(self, notional, bars_held, tf_minutes) -> float: ...
```

**فرمول volume_aware slippage:**

```
slippage_bps = slippage_coefficient * sqrt(order_notional / avg_candle_volume_quote) * 10000
# capped at max_slippage_bps
```

**تست‌های اجباری (`tests/test_costs.py`):**

- `fee_maker < fee_taker`
- slippage با `order_size → 0` به صفر میل کند
- slippage با `order_size → ∞` به `max_slippage_bps` برسد
- `total_costs = fee + slippage + spread + funding` (جمع جبری)
- `net_pnl = gross_pnl - total_costs` — همیشه، بدون استثنا

### ۵.۳ — اتوترید مجازی (`engine/auto.py`)

- از `TraderBrain` موجود استفاده کن
- چرخه:
  1. کندل جدید از `data_feed` بگیر
  2. `build_snapshot` و `compute_regimes`
  3. `Engine.decide(...)` → اگر ENTER، `Engine.open_position(..., source="auto")`
  4. `Engine.on_candle(...)` → مدیریت خروج
  5. هر رویداد در DB ذخیره و از WebSocket پخش
- کنترل: `POST /auto/start`, `/auto/stop`, `/auto/params`
- هر close → رکورد کامل با تمام cost line items در DB

### ۵.۴ — معامله دستی (`engine/manual.py` + `api/routes_trade.py`)

همان `Engine.open_position(source="manual")`.

**Endpointها:**

- `POST /trade/open` — `{symbol, side, qty, order_type, limit_price?, sl?, tp?, leverage?}`
- `POST /trade/close` — `{trade_id, order_type?}`
- `POST /trade/modify` — `{trade_id, sl?, tp?}`
- `GET /trade/history?source=manual|auto|all&from=&to=`

تفاوت دستی و اتو فقط در `source` است. مسیر کد یکی است.

### ۵.۵ — داشبورد (`frontend/`)

**استک:** Vanilla JS + Lightweight Charts (TradingView) یا Plotly. بدون build step.
اگر پیچیده شد، Alpine.js.

**❌ ممنوع:** Streamlit، React، Vue

**صفحه اصلی — سه ستون:**

**ستون چپ — کنترل:**

- دکمه‌های BUY / SELL دستی (سایز، SL، TP، نوع سفارش)
- دکمه‌های START / STOP اتوترید
- وضعیت auto: running/stopped، پارامترهای فعال، آخرین سیگنال
- دکمه Reset حساب

**ستون وسط — نمودار و PnL:**

- نمودار قیمت زنده (Lightweight Charts)
- روی نمودار: فلش‌های ورود/خروج (auto آبی، manual نارنجی)
- زیر: equity curve با خط `initial_equity` و `peak`
- آمار: Total Equity, Gross PnL, Total Fees, Total Slippage, Total Funding,
  Net PnL, Win Rate, PF, Sharpe

**ستون راست — پوزیشن‌ها و تاریخچه:**

- **Open Positions:** جدول
  (symbol, side, entry, qty, SL, TP, unrealized_gross, unrealized_costs,
  unrealized_net, source, age)
- **Trade History:** با فیلتر (source, date, symbol)
- کلیک روی هر ردیف → **Drill-down مودال:**
  - Entry/exit price, time, bars_held
  - تفکیک کامل هزینه:

    ```
    Gross PnL:      +X
    Fee entry:      -X
    Fee exit:       -X
    Slippage entry: -X
    Slippage exit:  -X
    Funding:        -X
    ─────────────────────
    Net PnL:        +X
    ```

  - MFE/MAE
  - Snapshot اندیکاتورها در ورود و خروج (برای auto)
  - Signal reason (برای auto)

**نمودارهای تحلیلی:**

- Pie chart: تفکیک هزینه (fee vs slippage vs funding)
- Bar chart: Net PnL اتو vs دستی
- Heatmap: عملکرد بر اساس regime (auto)
- Histogram: توزیع net PnL

### ۵.۶ — ذخیره‌سازی (`storage/db.py`) — SQLite

```sql
CREATE TABLE trades (
  trade_id TEXT PRIMARY KEY,
  source TEXT NOT NULL CHECK(source IN ('auto','manual')),
  symbol TEXT NOT NULL,
  side TEXT NOT NULL,
  entry_time INTEGER NOT NULL,
  exit_time INTEGER,
  entry_price REAL NOT NULL,
  exit_price REAL,
  qty REAL NOT NULL,
  notional REAL NOT NULL,
  -- Cost breakdown (اجباری):
  gross_pnl REAL,
  fee_entry REAL,
  fee_exit REAL,
  slippage_entry REAL,
  slippage_exit REAL,
  spread_cost REAL,
  funding_paid REAL,
  total_costs REAL,
  net_pnl REAL,
  -- Context:
  mfe_pct REAL,
  mae_pct REAL,
  bars_held INTEGER,
  signal_reason TEXT,
  regime_entry TEXT,
  regime_exit TEXT,
  entry_snapshot TEXT,    -- JSON
  exit_snapshot TEXT,     -- JSON
  sl_initial REAL,
  sl_final REAL,
  tp REAL,
  status TEXT NOT NULL CHECK(status IN ('open','closed','cancelled'))
);

CREATE TABLE orders (
  order_id TEXT PRIMARY KEY,
  trade_id TEXT REFERENCES trades(trade_id),
  source TEXT NOT NULL,
  order_type TEXT NOT NULL,
  side TEXT NOT NULL,
  price REAL,
  qty REAL NOT NULL,
  filled_qty REAL DEFAULT 0,
  avg_fill_price REAL,
  fee REAL DEFAULT 0,
  slippage REAL DEFAULT 0,
  spread REAL DEFAULT 0,
  status TEXT,
  created_at INTEGER,
  filled_at INTEGER
);

CREATE TABLE equity_snapshots (
  ts INTEGER PRIMARY KEY,
  equity REAL NOT NULL,
  peak_equity REAL NOT NULL,
  drawdown_pct REAL NOT NULL
);

CREATE TABLE signals_log (
  signal_id TEXT PRIMARY KEY,
  ts INTEGER,
  model_id TEXT,
  direction INTEGER,
  confidence REAL,
  regime TEXT,
  snapshot TEXT,
  decision TEXT,
  reason TEXT
);

CREATE TABLE config_log (
  ts INTEGER PRIMARY KEY,
  param TEXT,
  old_value TEXT,
  new_value TEXT,
  changed_by TEXT
);
```

**قانون:** هیچ رکورد trade بدون تمام فیلدهای cost ذخیره نشود. `total_costs` و `net_pnl`
باید `NOT NULL` باشند برای tradeهای closed.

---

## بخش ۶ — معیار پذیرش (Definition of Done)

پروژه تمام است وقتی:

1. ✅ یک معامله دستی از داشبورد باز می‌شود، در Open Positions دیده می‌شود، بعد از بستن
   در تاریخچه با همه cost line items ظاهر می‌شود.
2. ✅ اتوترید روشن می‌شود، سیگنال می‌گیرد، معامله باز/بسته می‌کند، در DB با
   `source='auto'` ثبت می‌شود.
3. ✅ داشبورد نشان می‌دهد:
   `net_pnl = gross_pnl - (fee_entry + fee_exit + slippage_entry + slippage_exit + spread + funding)`
   — برای همه معاملات، با جمع جبری دقیق.
4. ✅ `tests/test_costs.py` پاس می‌شود.
5. ✅ داشبورد دو عدد جدا نشان می‌دهد: Gross PnL و Net PnL — و تفاوتشان به تفکیک cost.
6. ✅ WebSocket قیمت و PnL را real-time آپدیت می‌کند.
7. ✅ کاربر می‌تواند manual vs auto را در یک بازه مقایسه کند.
8. ✅ `COSTS.md` وجود دارد و دقیقاً می‌گوید هر هزینه با چه فرمول و چه عددی محاسبه می‌شود.

---

## بخش ۷ — تحویل‌دادنی‌ها

1. کد کامل در ساختار بخش ۴
2. `requirements.txt` با نسخه‌های pin‌شده
3. `COSTS.md` — مستند کامل مدل هزینه (فرمول هر هزینه، مقادیر پیش‌فرض، منابع)
4. `DECISIONS.md` — هر تصمیم معماری + دلیل + جایگزین‌های ردشده
5. `README.md` فارسی:
   - نصب و اجرا (`pip install -r requirements.txt`, `python run.py`)
   - توضیح مدل هزینه (این باید شفاف باشد)
   - توضیح endpointهای API
   - اسکرین‌شات یا توضیح داشبورد
6. `tests/` پاس‌شده (شامل `test_costs.py`)
7. `config/settings.yaml` نمونه
8. (اختیاری) `Dockerfile` و `docker-compose.yml`

---

## بخش ۸ — استک نهایی

| لایه | انتخاب | دلیل |
|---|---|---|
| Python | 3.11+ | async، performance |
| API | FastAPI + uvicorn | async، WebSocket بومی |
| HTTP | httpx (async) | نه requests (بلاک می‌کند) |
| DB | SQLite با `sqlite3` یا SQLAlchemy 2.x | سبک، بدون setup |
| Testing | pytest + pytest-asyncio | استاندارد |
| Frontend | Vanilla JS + Lightweight Charts یا Plotly | بدون build step، سبک |
| ❌ ممنوع | Streamlit | برای real-time و کنترل دقیق مناسب نیست |
| ❌ ممنوع | React / Vue | overhead بی‌جهت |

---

## بخش ۹ — برنامه اجرای دو فازی

### فاز ۱ — MVP (اولویت مطلق)

**هدف:** مطمئن شویم هزینه‌ها دقیقاً درست مدل می‌شوند.

**تحویل:**

1. `CostModel` + تست‌های کامل (`test_costs.py` پاس)
2. `Engine` یکپارچه
3. `manual.py` + API endpoints دستی
4. `auto.py` که `TraderBrain` موجود را می‌پیچد
5. SQLite schema + migration
6. CLI ساده یا یک صفحه HTML مینیمال برای تست دستی (بدون داشبورد کامل)
7. `COSTS.md`

**نقطه توقف:** به کاربر گزارش بده، تست کن، تأیید بگیر.

### فاز ۲ — کامل

**تحویل:**

1. داشبورد کامل (سه ستون + drill-down + نمودارهای تحلیلی)
2. WebSocket real-time
3. اتصال funding واقعی از API صرافی
4. مقایسه auto vs manual در UI
5. تست‌های end-to-end

---

## بخش ۱۰ — نکات پایانی برای ایجنت

1. `trader_brain.py` بهترین بخش کدبیس است. منطق regime و trigger آن را حفظ کن، فقط
   مسیر هزینه را به `CostModel` منتقل کن.
2. هر عددی که به کاربر نشان می‌دهی، منبعش را در کد مشخص کن (کامنت یا `COSTS.md`).
3. اگر جایی مبهم بود، بپرس. این پروژه قرار است با پول واقعی تست شود. حدس گران تمام می‌شود.
4. `net_fishing_engine.py` را حذف کن، ولی ایده‌هایش را در `DECISIONS.md` بنویس
   (گرید پلکانی، تله نقدینگی — برای آینده).
5. از Streamlit استفاده نکن — حتی اگر ساده‌تر به نظر رسید. این خط قرمز است.
6. قبل از فرستادن هر PR یا خروجی، `test_costs.py` را اجرا کن. اگر پاس نشد، کار تمام نشده.
7. در `README`، یک بخش اجباری «هزینه‌های مدل‌شده» بنویس که دقیقاً بگوید چه هزینه‌هایی و
   با چه فرمولی محاسبه می‌شوند. این فایل باید به `COSTS.md` لینک شود.
8. اگر `runner.py` یا `sweep.py` را نگه می‌داری، آن‌ها را هم به `CostModel` وصل کن.
   نباید دو مدل هزینه موازی وجود داشته باشد.

---

## پرسش‌های اجباری قبل از شروع

قبل از نوشتن اولین خط کد، این‌ها را از کاربر بپرس:

1. صرافی هدف: Binance یا Bybit؟ (برای funding API و فرمت داده)
2. تایم‌فریم اصلی: 1m، 5m، 15m، یا بالاتر؟
3. نوع سفارش پیش‌فرض اتو: market یا limit؟ (اثر مستقیم روی maker/taker)
4. funding را از API واقعی بگیریم یا مقدار ثابت قابل تنظیم؟
5. در داشبورد، فارسی یا انگلیسی؟ (RTL یا LTR)
6. داده چند روز اخیر برای تست اولیه داری؟

---

# افزوده — یادداشت‌های محیطی (اختیاری، قابل حذف)

> این بخش را من اضافه کردم. اگر نمی‌خواهی، از «افزوده» تا انتهای فایل را پاک کن؛
> هیچ چیزی از بخش ۰ تا ۱۰ به آن وابسته نیست.

1. **کالیبراسیون فرمول slippage را با یک تست عددی قید کن.** فرمول
   `sqrt(order/volume) * 10000` بدون ضریب کالیبراسیون، حتی برای سفارش‌های کوچک
   (۱٪ حجم کندل ⇒ `0.1 * 10000 = 1000 bps`) به سقف `max_slippage_bps = 20` می‌خورد و
   عملاً بی‌اثر می‌شود. یک تست اضافه کن: «سفارشی برابر ۱٪ حجم کندل ⇒ حدود N bps» و
   `slippage_coefficient` را طوری انتخاب کن که این تست پاس شود. عدد N را در `COSTS.md`
   با منبعش بنویس.
2. **دسترسی به API صرافی از ایران محدود است.** بایننس و بای‌بیت کاربران ایرانی را
   محدود می‌کنند. برای Paper Trading به کلید API نیازی نیست (فقط داده عمومی)، ولی
   اتصال ممکن است کار نکند. پس `csv_candles` باید یک مسیر درجه‌اول باشد، نه پشتیبان؛
   و داده را بشود از فایل محلی (`data/*.csv`) بدون هیچ شبکه‌ای اجرا کرد.
3. **هیچ کلید API در ریپو نباشد.** حتی برای Paper Trading. `settings.example.yaml` با
   فیلدهای خالی + `settings.yaml` در `.gitignore`.
4. **فایل‌های JS را لوکال نگه دار.** Lightweight Charts را در
   `frontend/vendor/lightweight-charts.standalone.production.js` بگذار، نه از CDN؛
   وگرنه صفحه بدون اینترنت خارج از کار می‌افتد.
5. **اگر این پروژه را داخل ریپوی `HaadiTaba111/-` می‌سازی**، در زیرپوشه‌ی
   `trading-lab/` باشد و تگ‌های `v*` را برای Twin-Pane نگه دار؛ چون هر تگ `v*` سه
   workflow بیلد (APK/DEB/EXE) را اجرا می‌کند.
6. **یک تست «واقعیت» اضافه کن:** اگر استراتژی در Paper با فرض نبود صف سفارش سود
   می‌دهد، همان استراتژی را با `slippage_coefficient` دو برابر تست کن. اگر سودش صفر
   یا منفی شد، یعنی سودش از مدل هزینه‌ی خوش‌بینانه می‌آمده، نه از لبه‌ی بازار. این
   تک‌تست، ارزش کل داشبورد را دارد.
