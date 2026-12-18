# Taiwanese Mandarin Driving Tutor · Hands-Free Voice SRS

A hands-free, eyes-free **Taiwanese Mandarin** (`繁體中文`) vocabulary and conversational speaking tutor designed to be used out loud while driving, walking, or wearing Bluetooth earbuds.

Built as a zero-build static Progressive Web App (PWA) hosted on **GitHub Pages**, backed by your own private **Google Sheet + Google Apps Script** and the **Gemini Live Native Audio API**.

---

## Key Features

- **Real-Time Taiwanese Mandarin Voice Tutor (Gemini Live API):** Reads an everyday English sentence out loud, listens to your Mandarin translation, coaches your **Taiwanese Mandarin pronunciation, tones, and natural Taiwan phrasing** until you say the complete sentence naturally, then asks one conversational follow-up question and coaches your reply before moving on.
- **Fresh Sentences on Every Review:** Automatically pre-generates a brand-new Taiwanese Mandarin sentence and English prompt after every word you complete so you practice each word in new contexts instead of memorizing one static card.
- **FSRS v5 Spaced Repetition in Your Own Google Sheet:** Grades each completed word asynchronously in the background and stores stability, difficulty, due dates, and full review history inside your own Google Sheet (`Vocab`, `ReviewLog`, `Settings`, and `Feedback` tabs). Due reviews are ordered oldest-due first, while new words are selected in randomized order.
- **Driving & Bluetooth First:**
  - **Bluetooth Call (HFP)** default routes both mic and speaker through your car's overhead mic or earbuds with hardware/OS echo cancellation and noise suppression.
  - **Single-Screen Voice Cockpit:** Oversized central **START / PAUSE** voice orb for eyes-free tapping, **Mixed** vs **New** study mode toggle, **Tap to peek** target spoiler mask, and **OLED Blackout** pure-black screen saver (keeps Android Chrome's mic live without screen glare).
  - **Car Steering-Wheel & Earbud Controls:** **Back** repeats the tutor's last prompt, **Forward** skips to the next word, **Play/Pause** pauses or resumes.
  - **Selectable Gemini Live Models:** Choose between `Auto`, `gemini-4-live`, `gemini-3.8-live`, `gemini-3.1-flash-live-preview`, and `gemini-2.5-flash-native-audio-preview-12-2025` in Settings.
  - **Hands-Free Voice Commands:** Say `"再說一次"` / `"Repeat"`, `"跳過"` / `"Skip"`, `"暫停"` / `"Pause"`, `"結束練習"` / `"End session"`, or `"Send feedback"` at any time.

---

## Quick 30-Second Tryout (No Sheet or Fork Required)

Want to test the voice tutor before setting up your own copy?

1. Create a Gemini API key in [Google AI Studio](https://aistudio.google.com/apikey).
2. Open the app in Chrome on your phone or desktop.
3. Tap **Settings** (top right) → scroll to **Optional: Direct Gemini API Key**, paste your key, and tap **Save Settings**.
4. Tap the large **START** circle to try the built-in 5-word Taiwanese Mandarin sample deck.

---

## Complete Setup Guide: Clone, Self-Host & Connect Your Own Backend

### Make It Your Own (Fork & Vibe-Code)

It is **highly recommended** that you fork and clone this repository as your own personal copy and **iteratively customize it with vibe coding** (AI-assisted coding) to fit your exact study needs—rather than treating it as a fixed upstream app to stay synced with.

- **Tailored Starting Point:** Out of the box, this app is tuned specifically for hands-free **Taiwanese Mandarin** (Taiwan TOCFL frequency word list, Traditional Chinese, Taipei accent and Taiwan everyday vocabulary, driving-first single-screen UI). With your own fork, you can easily adapt it to **standard Mainland Mandarin (HSK)**, a completely different language, desk/visual study modes, or your preferred coaching style and pacing.
- **Built for Lightweight Iteration:** The app includes 1-tap **diagnostic logging (`Logs`)** (covering latency, speech recognition, network, and scoring telemetry) and a built-in **in-app & hands-free `Feedback` flow** (say `"Send feedback"` mid-session to log an idea directly into your Sheet's `Feedback` tab). Dropping those logs or feedback items into your AI coding assistant makes it very lightweight to tweak and improve your tutor over time—and you can even have your coding agent **automatically check your Sheet's `Feedback` tab and implement & push updates on a recurring schedule**, making app improvement completely automatic as you provide feedback while using it.

Everything runs on your own accounts—**no personal data, secrets, or API keys are ever committed to GitHub**.

### Step 1: Fork the Repository & Enable GitHub Pages

1. Click **Fork** in the top-right corner of this GitHub repository to create your own copy (`https://github.com/<your-username>/<repo-name>`).
2. In your forked repository, open **Settings → Pages**.
3. Under **Build and deployment**:
   - **Source:** `Deploy from a branch`
   - **Branch:** `gh-pages` and folder `/ (root)`
   - Click **Save**.
4. Wait ~1–2 minutes for GitHub Pages to publish. Your personal app URL will be:
   ```text
   https://<your-username>.github.io/<repo-name>/
   ```

---

### Step 2: Get a Gemini API Key

1. Go to **[Google AI Studio — API Keys](https://aistudio.google.com/apikey)** and sign in with your Google account.
2. Click **Create API key** and copy the key (starts with `AIza...`).
3. *Recommended:* Link a billing account (Pay-as-you-go Tier 1) in Google AI Studio so real-time Gemini Live WebSocket sessions don't hit free-tier rate limits. Typical personal voice sessions cost only a few cents.

---

### Step 3: Create Your Own Backing Google Sheet

Choose **either** option below (both produce the exact same clean 4-tab structure with zero pre-existing personal data):

- **Option A — Make a Copy of the Blank Template Sheet (Fastest):**
  1. Open the **[Blank Template Sheet — Make a Copy](https://docs.google.com/spreadsheets/d/10-9EZr_leabd2dLANYPOWW3qK8EyJYCTEcs0w9no8aQ/copy)** link and click **Make a copy** to save your own private copy to Google Drive.
  2. Rename it if you like (e.g., `My Mandarin Tutor SRS`). It already contains the empty formatted **`Vocab`**, **`ReviewLog`**, **`Settings`** (default values only), and **`Feedback`** tabs.

- **Option B — Start From a Brand-New Blank Sheet:**
  1. Go to **[sheets.new](https://sheets.new)** and name your sheet (e.g., `My Mandarin Tutor SRS`).
  2. Running `setupSheet` in Step 4 below will automatically create and format all four tabs (`Vocab`, `ReviewLog`, `Settings`, `Feedback`) for you.

---

### Step 4: Install & Deploy the Google Apps Script Backend

1. In your newly copied/created Google Sheet, open the top menu and click **Extensions → Apps Script**.
2. In the Apps Script editor (`Code.gs`), delete the placeholder `function myFunction() {}` block.
3. Open [`apps-script/Code.gs`](./apps-script/Code.gs) from your forked repository, copy the **entire file**, paste it into `Code.gs` in Apps Script, and click **Save (💾)** (`Ctrl+S` / `Cmd+S`).
4. **Configure Script Properties (keeps your secrets off GitHub and out of Sheet cells):**
   - In the left sidebar of Apps Script, click **Project Settings (⚙️)**.
   - Scroll to **Script Properties** and click **Add script property**.
   - Add these **two exact properties**:
     | Property | Value |
     | --- | --- |
     | `GEMINI_API_KEY` | Your `AIza...` key from Step 2 |
     | `BACKEND_SECRET` | Any strong passphrase you invent (e.g., `my-taiwan-tutor-secret-2026`) |
   - Click **Save script properties**.
5. **Initialize & Authorize the Script (one-time):**
   - Click **Editor (`< >`)** in the left sidebar to return to `Code.gs`.
   - In the top toolbar function dropdown (next to **Debug**), select **`setupSheet`** and click **Run**.
   - When prompted to authorize: click **Review permissions** → select your Google account → click **Advanced** → **Go to Untitled project (unsafe)** *(Google shows this warning for personal self-installed scripts)* → click **Allow**.
   - Confirm your Google Sheet now has all 4 formatted tabs: **`Vocab`**, **`ReviewLog`**, **`Settings`**, and **`Feedback`**.
6. **Deploy as a Web App:**
   - Click **Deploy → New deployment** (top right).
   - Click the gear icon (**⚙️**) next to **Select type** and choose **Web app**.
   - Set **Execute as:** `Me`
   - Set **Who has access:** `Anyone`
     > *Why `Anyone`?* This allows your phone's browser to send `POST` requests without Google OAuth popups. Every `doPost` call in `Code.gs` immediately verifies your `BACKEND_SECRET` and rejects unauthorized requests.
   - Click **Deploy** and copy the generated **Web app URL** (`https://script.google.com/macros/s/.../exec`).

---

### Step 5: Connect the Web App on Your Phone

1. Open your GitHub Pages URL (`https://<your-username>.github.io/<repo-name>/`) in **Chrome** on Android (or Safari on iOS / Chrome on desktop).
   - *Tip:* Tap Chrome's menu (**⋮**) → **Add to Home screen / Install app** so it opens full-screen like a native app.
2. Tap **Settings** (top right) and fill in:
   - **Google Apps Script Web App URL (`/exec`):** Paste your Web app URL from Step 4.
   - **Personal Backend Secret (`BACKEND_SECRET`):** Enter the exact passphrase you set in Script Properties in Step 4.
   - Leave **Optional: Direct Gemini API Key** blank (the app fetches your key securely from your authenticated Apps Script backend).
   - Pick your preferred **Study Mode** (`Mixed` or `New Words Only`), **Default TOCFL Level**, **Tutor Voice**, **Gemini Live Voice Model**, and **Audio Routing Mode** (`Bluetooth Call / HFP` is recommended for best speech recognition in cars and earbuds).
3. Tap **Test Sheet Connection** — you should see a green **"Connected"** confirmation — then tap **Save Settings**.

---

### Step 6: Populate Your Vocabulary Deck

You can populate your Sheet using any combination of these methods:

- **Option A — Automatic Taiwan TOCFL Vocabulary (Zero Files Needed):**
  - Tap the central **START** circle! Whenever your `Vocab` tab needs new words, the backend automatically pulls high-frequency spoken Taiwanese Mandarin vocabulary for your selected TOCFL level from [`PSeitz/tocfl`](https://github.com/PSeitz/tocfl) and generates natural Mandarin → English practice sentences.
  - Or open **Settings → Sync Vocab (Anki / TOCFL)** → **Pull TOCFL Words** to pre-load words ahead of time.
- **Option B — Import Your Own Anki / AnkiDroid or Hanping Word List:**
  - Export your deck from Anki / AnkiDroid as **Notes in Plain Text (`.txt`)** (check **Include tags** if you want to filter by tag), or export a CSV/TSV word list from Hanping Chinese Dictionary.
  - Open **Settings → Sync Vocab (Anki / TOCFL)** → select your `.txt` / `.csv` file → optionally pick a tag filter → tap **Import Filtered Notes & Pre-Generate Sentences**.
- **Option C — Add Words Manually in Google Sheets:**
  - Add rows directly to the `Vocab` tab (fill `id`, `traditional`, `pinyin`, `english_gloss`, and set `status` = `new`), then refresh your Sheet and click **Mandarin Tutor → Generate Missing Mandarin -> English Sentences** from the custom menu bar.

---

## Using the App Hands-Free

1. **Start / Pause:** Tap the oversized central **START** orb to start or pause/resume.
2. **Translate & Coach:** The tutor reads the English prompt at normal speed while the target word stays masked (`•••`). Speak your Mandarin translation naturally; tap the masked bar if you want to peek.
3. **Follow-Up Question:** Once your full translation is natural and accurate, the tutor asks one everyday follow-up question in Mandarin, coaches your answer, then advances to the next word automatically while grading in the background.
4. **Controls:**
   - **Car Steering Wheel / Earbuds:** **Back** = repeat last prompt · **Forward** = skip word · **Play/Pause** = pause/resume.
   - **Bottom Bar:** **Repeat** (replay tutor's last prompt) · **Blackout** (pure-black OLED screen saver that keeps Chrome's mic live on Android 14–16; double-tap anywhere to wake) · **End** (stop session and release mic).
   - **Spoken Commands:** `"再說一次"` / `"Repeat"`, `"再說一次英文"`, `"跳過"` / `"Skip"`, `"暫停"` / `"Pause"`, `"結束練習"` / `"End session"`, or `"Send feedback"` (dictates feedback into your Sheet's `Feedback` tab after a spoken confirmation prompt).

---

## Modifying & Customizing Your Personal Copy

This project has **no build step, bundler, or npm dependencies**—it is pure HTML, CSS, ES modules, and Google Apps Script, so you can edit and deploy changes directly.

### Project Structure

| File | Responsibility |
| --- | --- |
| [`index.html`](./index.html) | Single-screen driving cockpit UI, Settings drawer, Vocab Sync drawer, Feedback & Debug Log drawers, and Service Worker registration |
| [`index.css`](./index.css) | Mobile-first zero-scroll layout, voice orb states, and OLED Blackout styling |
| [`app.js`](./app.js) | App controller, Google Apps Script RPC client, background AI transcript grading (`gradeWordTranscriptWithFlash`), next-sentence pre-generation, MediaSession & Wake Lock |
| [`live-audio.js`](./live-audio.js) | Gemini Live WebSocket engine, 50ms AudioWorklet PCM capture, adaptive car/HFP VAD, background next-word socket pre-warming, Taiwanese Mandarin tutor system prompt (`buildWordSystemInstruction`), and voice feedback flow |
| [`fsrs.js`](./fsrs.js) | FSRS v5 spaced repetition scheduler & deterministic score-to-interval math |
| [`pinyin-utils.js`](./pinyin-utils.js) | Numbered Pinyin → tone marks (`ā á ǎ à`) and per-character tone breakdown helper |
| [`debug-logger.js`](./debug-logger.js) | Persistent 400-event diagnostic log buffer (auto-redacts API keys, secrets, and GAS URLs) and `APP_VERSION` |
| [`sw.js`](./sw.js) | Service Worker cache versioning and automatic reload on new versions |
| [`apps-script/Code.gs`](./apps-script/Code.gs) | Google Sheets + Apps Script backend (`doPost` RPC router, FSRS persistence, TOCFL puller, Anki/Hanping importer, batch sentence generator, Feedback queue) |

### Local Development Workflow

1. **Clone your fork locally:**
   ```bash
   git clone https://github.com/<your-username>/<repo-name>.git
   cd <repo-name>
   git checkout gh-pages
   ```
2. **Run a local static server** (required for ES modules & microphone access on `localhost`):
   ```bash
   python3 -m http.server 8000
   # or: npx serve .
   ```
   Open `http://localhost:8000` in Chrome to test.
3. **Syntax-check your edits** with Node.js:
   ```bash
   node --check app.js && node --check live-audio.js && node --check debug-logger.js && node --check sw.js
   ```
4. **Bump the cache version whenever you edit frontend files** so mobile PWA installs immediately pick up your update:
   - Increment `APP_VERSION` in [`debug-logger.js`](./debug-logger.js) (e.g., `v43` → `v44`).
   - Increment `CACHE_NAME` and `?v=XX` entries in [`sw.js`](./sw.js).
   - Update `?v=XX` query strings in [`index.html`](./index.html), [`app.js`](./app.js), and [`live-audio.js`](./live-audio.js).
5. **Deploy frontend changes** by pushing to `gh-pages`:
   ```bash
   git add -A
   git commit -m "Describe your change"
   git push origin gh-pages
   ```
   GitHub Pages updates automatically within ~1 minute.

### Updating `apps-script/Code.gs` After Editing Backend Code

Whenever you modify [`apps-script/Code.gs`](./apps-script/Code.gs):
1. Paste the updated code into your Apps Script project and click **Save (💾)**.
2. Click **Deploy → Manage deployments** → click the **Edit (✏️)** icon on your active Web App deployment.
3. Change **Version** to **`New version`** and click **Deploy**.  
   *(Always edit the existing deployment rather than creating a new deployment so your `/exec` URL stays the same and you don't need to re-enter it on your phone.)*

---

## Privacy & Security Model

- **Zero Secrets in GitHub:** Neither the frontend repo nor the blank template Sheet contains any API keys, backend secrets, Apps Script URLs, or personal study records.
- **Browser-Local Credentials:** Your Apps Script Web App URL and `BACKEND_SECRET` are stored only in your own device's `localStorage` and are automatically redacted in exported **Logs**.
- **Server-Side API Key:** Your `GEMINI_API_KEY` lives in your private Google Apps Script **Script Properties** and is only returned to requests presenting your matching `BACKEND_SECRET`.
