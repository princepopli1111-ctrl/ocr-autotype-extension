# OCR AutoTyper

A Chrome extension that reads text shown on a web page and types it, exactly as shown, into the input field you paired it with. It keeps watching, so new text is typed as it appears.

- Reads ordinary page text directly (exact, no OCR needed).
- Reads text inside images, canvases, SVG or any drawn area with on-device OCR.
- Never changes case or "corrects" a word. `MoHaLi` stays `MoHaLi`.
- Never waits for a click: every reading is typed at once. If a character could not be told apart reliably (`O`/`0`, `l`/`I`/`1`, `S`/`5`, `B`/`8`), the entry is marked **to check** so you can look at it afterwards. (You can switch to "Ask me first" in Settings.)
- Sends the form by itself: once every paired field is filled it presses Enter, or clicks the Submit button you picked.
- Everything runs on your computer. Nothing is sent to a server.

---

## 1. Install

1. Open `chrome://extensions` in Chrome.
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and choose this folder (`ocr-autotype-extension`).
4. Pin the extension: click the puzzle icon in the toolbar, then the pin next to **OCR AutoTyper**.

Needs Chrome 116 or newer. No build step, no internet connection, no account.

To use it on files opened from your disk (`file://…`), open the extension's **Details** page and turn on **Allow access to file URLs**.

## 2. Try it in two minutes

1. Turn on **Allow access to file URLs** (see above) and open `test/test-page.html` in Chrome.
2. Click the extension icon, then **Start Configuration**. A setup panel appears on the page.
3. Click **+ Add mapping**, click the text `Mohali` in section 1, then click the empty field next to it.
4. The panel says it found more rows built like this one. Click **Apply to all**.
5. Click **Start automation**. All fields in that section fill in.
6. Repeat step 3 and 4 for one image in section 2 (click the picture of the text, then its field).

Each row shows `✓ correct` when its field holds exactly the expected text, and the score at the top of the page counts them.

## 3. Set it up on your own site

| Step | What to do |
| --- | --- |
| Open setup | Extension icon → **Start Configuration** |
| Pair a text with a field | **+ Add mapping** → click the text or image → click the field it belongs to |
| Text that is not a single element | **Draw a region** → drag a rectangle around the text → click the field |
| Many rows that look alike | After the first pair, choose **Apply to all**. Rows that appear later are included automatically |
| Check a pair | **Test** on its card shows what is read and how sure the reading is |
| Fine-tune a pair | **⚙** on its card (see below) |
| Choose how the form is sent | Setup panel → **After typing**. Default: Enter is pressed in the last field. **Pick a button** to click the page's Submit / Next button instead |
| Run | **Start automation** in the panel, or **Start Automation** in the popup |

The setup is saved per website. Next visit, just press **Start Automation**, or tick **Start automatically on this site**.

### Options for one pair (⚙)

| Option | Use |
| --- | --- |
| **Read as** | Page text (exact), image pixels (OCR), or screen area (OCR). Chosen automatically; change it only if the wrong one was picked |
| **Expect** | Which characters can occur: digits only, UPPERCASE + digits, letters only, and so on. **This is the best way to remove look-alike mistakes**: with "Digits only", an `O` can never be typed |
| **Type** | The whole text, only the part after a colon (`Word 1: Mohali` → `Mohali`), or the part matching a pattern |
| **Re-pick text / field** | Point the pair at something else |

## 4. Controls

**Popup buttons:** Start Configuration, Start Automation, Pause, Resume, Stop, Copy All Recognized Text (under "All regions"), Clear Configuration. "All regions" and "Settings" are folded away until you open them; the popup remembers which ones you keep open.

**Analytics** (same in the popup and in the small panel on the page):

| Number | Meaning |
| --- | --- |
| Typed | Entries typed and verified |
| Failed | Entries that could not be typed or read right now. Drops again when a retry works |
| To check | Entries typed from an uncertain reading |
| Success | Typed ÷ (typed + failed) |
| Avg time | Average time from the text appearing to the field holding it. Time spent waiting for a field that was disabled, hidden or not empty is shown separately as "longest wait" |
| Detail line | last / fastest / slowest time, average OCR confidence, retries, recovered entries, entries the page emptied itself |

**Failed entries** are listed with the reason, grouped by how often each reason occurs (for example `2 × field is not empty`), and each has a button:

- **Retry**: read and type again. **Retry failed** does it for all of them.
- **Overwrite**: shown when the field already holds other text. Replaces it for that entry only.
- **OK**: on a "to check" entry, after you looked at it.

A failed typing attempt is repeated automatically twice (after 0.25 s and 0.9 s) before the entry counts as failed.

**Popup numbers:** source regions, destination fields, completed, failed, to review, OCR confidence, processing latency, reading method, last recognized text, and a list of all regions with a copy button each.

**Settings:**

| Setting | Default | Meaning |
| --- | --- | --- |
| Automatic typing | On | Off = clipboard mode: text is recognised and can be copied, nothing is typed |
| Submit after typing | On | When every paired field on the page is filled: press Enter, or click the button chosen in Setup. Off = only fill the fields |
| Submit uncertain entries too | On | Off = wait when an entry is marked "to check" |
| OCR confidence threshold | 80% | A reading below this counts as uncertain |
| When a reading is uncertain | Type it anyway | Typed at once and listed under "to check". "Ask me first" waits for you to press **Type it** |
| Processing speed | Balanced | Turbo = fastest, one model. Balanced = two models must agree. Careful = two models and a second look |
| Look-alike characters | Standard | Strict holds every look-alike that the letters around it do not settle. Relaxed turns the check off |
| Typing delay | 0 ms | Time per character. 0 = the whole text at once |
| Check interval | preset | How often images and screen areas are checked for changes |
| Overwrite non-empty fields | Off | Off = never replace text the extension did not type itself |
| Copy each new text | Off | Also put every new recognition on the clipboard |
| Refill emptied fields | Off | Type again if the page clears the field while the text is still shown |
| Live capture | On | Fast screen reading. Chrome shows its tab-sharing mark while it is active |
| On-page status panel | On | Small light panel on the page: analytics, failed entries with Retry / Overwrite, entries to check, copy buttons |
| Start automatically on this site | Off | Begin as soon as the page opens |

**"Ask me first" mode only:** an uncertain reading waits in the on-page panel in an editable box with the reason (for example: `"0" could also be O (letter)`). Correct it if needed and press **Type it**, or **Skip**.

## 5. Speed

Measured on this project's test page with the page changing its text continuously (Windows 10, Chrome 159, 18-thread CPU). Time is from the moment the page changed to the moment the field held the new text.

| What is being read | Typical | Notes |
| --- | --- | --- |
| Ordinary page text | 1.5 ms | Fastest seen 0.5 ms. No OCR involved |
| Image or canvas, text seen before | 20–30 ms | Recognition is skipped (answered from a cache keyed on the pixels); the time is the wait for the next check |
| Image or canvas, new text | 20–80 ms | About 20 ms in Turbo, 65–80 ms in Balanced |
| Screen area with live capture | 75–125 ms | 9 in 10 under 180 ms |
| Screen area without live capture | about 700 ms | Chrome allows only 2 screenshots per second |
| First reading after Start | 0.5–1.7 s | One-time load of the OCR models |

**About "microseconds per word":** that is only possible when no OCR is needed. Reading page text takes about a thousandth of a second, and for an image whose text was seen before the recognition step itself is skipped. Recognising new pixels runs a neural network and takes tens of milliseconds on a normal CPU; no on-device OCR engine does that in microseconds. The popup shows the real measured latency of every reading so you can see what you get on your machine.

To get the best speed:

- Prefer **+ Add mapping** on the element over **Draw a region**. Elements are read directly; regions need a capture of the screen.
- Start from the popup so live capture can be used.
- Use **Turbo** when the text is clean and large; keep **Balanced** when accuracy matters more.

## 6. Accuracy

The extension uses two different recognition models and compares them, then checks the shape of every look-alike character (height against capitals, plain bar or not, slashed zero, closed loops). When the evidence is not enough, the reading counts as uncertain: it is typed and marked **to check** (default), or held until you confirm it ("Ask me first").

Measured with the built-in engine in Standard mode, Balanced speed:

| Test | Typed correctly, not marked | Marked "to check" | Typed wrong, not marked |
| --- | --- | --- | --- |
| Everyday text: names, sentences, numbers, codes with context (1,148 samples, 7 fonts, 13–18 px) | 98.6% | 1.2% (12 of them correct, 2 wrong) | 0.17% (2 samples) |
| Test page in 8 fonts × 2 sizes × 2 colour schemes (768 fields) | 93.9% | 6.0% | 0.13% (1 field) |
| Random strings such as `lSW`, `O2gfuy`, `xS0k_8Z` (1,036 samples) | 62.0% | 34.6% (261 of them correct, 97 wrong) | 3.5% (36 samples) |

So with the default setting, a marked entry is already in its field and is right most of the time for everyday text, but wrong in roughly one case out of four for random codes: look at the **Check** list when your texts are codes. In Strict mode the unmarked wrong readings drop to 0 on everyday text and 1.0% (10 samples) on random strings, and almost half of all readings get marked.

What this means in practice:

- Page text is always exact, in any font.
- Words, sentences and numbers in images are read reliably.
- **Random mixes of letters and digits are the hard case.** In some fonts two characters are drawn identically (capital `I` and small `l` in Arial; `l` and `1` in Times New Roman; `0` and `o` in Georgia; `O` and `0` in small monospace type). No OCR can tell these apart from the picture alone. Most of these are marked "to check"; a few are typed wrong without a mark in Standard mode.
- If your texts are codes like that, do one of these: set **Expect** for the pair (for example "UPPERCASE + digits"), switch **Look-alike characters** to **Strict**, or pair the page text instead of an image when the site allows it.

### Required test cases

All of these are on the test page and are typed correctly in the default font: `B`, `b`, `MoHaLi`, `123456789`, `A1b2C3`, `Mohali`, `Welcome to Chandigarh.`, two-line and three-line text, ten regions into ten fields, continuously changing text, the same word in different regions, `O0O0`, `ROOM 2005`, `B8B8`, `BLOCK 88B`, `AbC-123`.

## 7. How it works

```
popup  ──commands──▶  content scripts (in the page)  ──crops / rectangles──▶  service worker
                         │  page text: read directly                              │
                         │  type + verify                                         ▼
                         ◀───────────── recognised text ──────────────  offscreen document
                                                                         (OCR workers, models)
```

- **Page text** is read with `innerText` and watched with a `MutationObserver`. No OCR, no polling.
- **Images and canvases** are copied pixel by pixel in the page, hashed, and sent to OCR only when the pixels changed.
- **Screen areas** (CSS-generated text, SVG, cross-origin images, drawn regions) are cut from a live capture of the tab, or from a screenshot when live capture is not available.
- **OCR** runs in an offscreen document with a pool of Web Workers: PP-OCRv5 English as the main reader and PP-OCRv4 English as an independent second opinion, both on ONNX Runtime Web (WebAssembly). Tesseract.js was tested first and rejected: it was slower and made more case and look-alike mistakes on short strings.
- **Typing** sets the value the way frameworks expect (native setter plus `beforeinput`, `input`, `change` and key events), so React, Vue and Angular forms notice it. The field is read back afterwards to verify.
- **Pages that move on by themselves** (the field is emptied and the next text appears as soon as the right text is in) are recognised: the entry counts as typed ("sent"), and nothing is entered twice. A field the page swaps for a new element while typing is found again.
- **Submitting** happens only when nothing is still being read or typed and no entry failed, so a form is never sent half filled. If the page reloads and shows the same text again, it is not sent a second time (no endless loop); the panel says so.
- **Duplicates** are prevented by remembering the last text per source. The same text is typed again only if the source really changed or you press ↻ (or, with **Refill emptied fields** on, when the page empties the field).

### Folder map

| Path | Role |
| --- | --- |
| `manifest.json` | Manifest V3 definition |
| `background.js` | Service worker: screenshots, live capture, offscreen document, clipboard |
| `content/core.js` | Shared helpers, messaging |
| `content/storage.js` | Settings and per-site configuration (`chrome.storage.local`) |
| `content/mapping.js` | Source ↔ field pairs, locators, repeated rows |
| `content/recognizer.js` | Text recognition requests, page-text reading, extraction rules |
| `content/typer.js` | Typing and verification |
| `content/automation.js` | Monitoring loops, change detection, state |
| `content/picker.js` | Element picker and draggable rectangle |
| `content/ui.js` | Setup panel and status panel on the page |
| `content/content.js` | Entry point, command handling |
| `offscreen/ocr-engine.js`, `ocr-worker.js` | OCR engine and its workers |
| `offscreen/preprocess.js` | Grayscale, contrast, thresholding, noise removal, scaling, line splitting |
| `offscreen/lookalike.js` | Look-alike and case checks |
| `offscreen/offscreen.js` | Capture handling, cropping, caches |
| `popup/` | Popup page |
| `models/`, `vendor/` | OCR models and ONNX Runtime, packaged locally |
| `test/test-page.html` | Test page with all scenarios |

### Manifest V3 notes

- No remote code. Models and the WebAssembly runtime are loaded from the extension package.
- The service worker keeps no state; it can be stopped by Chrome at any time without losing the configuration.
- Permissions: `storage`, `activeTab`, `scripting`, `offscreen`, `clipboardWrite`, `tabCapture`, and access to all sites (needed to read and type on the pages you choose).
- Content security policy allows only the extension's own scripts plus WebAssembly.

## 8. Limits

- Works in the main page only, not inside embedded frames (`<iframe>`), and not on Chrome's own pages or the Chrome Web Store.
- Text and fields inside shadow DOM (web components) cannot be paired.
- Typing and Enter are done by script. Sites that accept only real keyboard hardware events will ignore them; use clipboard mode there, or pick the Submit button instead of Enter.
- With "Submit after typing" on, an entry typed from a wrong reading is sent as it is. Turn off "Submit uncertain entries too" if wrong submissions matter more than speed.
- Screen areas can be read only while the tab is in front and the area is fully visible. Page text keeps working in a background tab.
- Live capture starts only after you open the extension's popup on that tab (a Chrome rule). When automation starts by itself in a new tab, it uses screenshots until you click the extension icon once; it then switches to live capture and keeps it across reloads of that tab.
- While live capture is on, a tiny black-and-white mark flashes in a corner of the page when a screen area moves or changes size. It is how the extension makes sure it never reads an outdated frame.
- Several spaces in a row inside an image may come out as one space.
- English letters, digits and common punctuation only.
- Very small text (under about 10 px) and decorative fonts are read less reliably and are marked "to check" more often.

## 9. Troubleshooting

| Problem | Fix |
| --- | --- |
| Popup says the page is not supported | Chrome pages and the Web Store cannot be automated. For `file://` pages turn on **Allow access to file URLs** |
| Nothing happens on a page that was open before installing | Reload the page once |
| A field stays empty, status "blocked" | The field already had text. Clear it, or turn on **Overwrite non-empty fields** |
| It asks you to press "Type it" | Settings → **When a reading is uncertain** → **Type it anyway** (the default) |
| Fields are filled but nothing is sent | The site may not react to Enter: Setup → **After typing** → **Pick a button** and click its Submit button |
| Many entries "failed" | Open the **Failed** tab: the reason is listed first. "field is not empty" → **Overwrite**; "field shows … instead" → the site changes what is typed |
| Times of many seconds | Look at "longest wait": that is time spent waiting for a field to become usable, not reading time. A large first batch of images also takes 1–2 s once |
| Screen reading is slow | Click the extension icon once so live capture can start, and keep **Live capture** on |
| Wrong text is read from a region | Press **Test** on the pair. If the preview is cut off, re-pick the text or draw a slightly larger region |
| The site ignores typed text | Try a typing delay of 5–20 ms; some sites validate key by key |
| After updating the extension the page says it was reloaded | Refresh the page |

## 10. Privacy

All reading and recognition happens inside your browser. The extension makes no network requests. Settings and site setups are stored in `chrome.storage.local` on this computer only.

## 11. Licences

The OCR runtime and models are third-party open-source components. See `THIRD_PARTY_NOTICES.md`.
