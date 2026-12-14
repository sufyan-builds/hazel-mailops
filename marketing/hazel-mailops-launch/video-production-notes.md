# Hazel MailOps — LinkedIn Promo Video Production Notes

## Deliverable Files (`marketing/hazel-mailops-launch/`)

| File | Description |
|---|---|
| `hazel-mailops-linkedin-30s.mp4` | Final playable 30.00-second LinkedIn 4:5 portrait promo video (`1080 × 1350`, `30 fps`, H.264 + AAC, burned-in subtitles, voiceover + ducked ambient bed) |
| `thumbnail.png` | `1080 × 1350` 4:5 LinkedIn cover thumbnail built from the real Today dashboard screenshot and Hazel MailOps branding |
| `voiceover.wav` | Clean `30.00s` narration-only track (`48 kHz`, 16-bit stereo PCM WAV) synthesized locally offline via Windows OneCore (*Microsoft Mark*) |
| `subtitles.srt` | Synchronized SubRip caption file matching burned-in subtitles and voiceover timing |
| `voiceover-script.md` | Exact approved narration script and timestamped recording cues |
| `storyboard.md` | Scene-by-scene shot breakdown and visual honesty verification |
| `video-production-notes.md` | Technical encoding specifications and production audit |

## Technical Specifications

- **Resolution & Aspect Ratio:** `1080 × 1350` (`4:5` portrait, `SAR 1:1`, `DAR 4:5`)
- **Duration:** `30.00 seconds` exact (`900` deterministic frames at `30.00 fps`)
- **Video Stream:** H.264 High Profile (`avc1`, `yuv420p` progressive, `h264_qsv` hardware encoder, `faststart` moov atom for instant web playback)
- **Audio Stream:** AAC-LC (`mp4a`, `48 kHz` stereo, `~192 kbps`), voiceover gently normalized over an original locally synthesized ambient synth pad auto-ducked beneath narration
- **Subtitles:** Burned-in high-contrast captions in the lower safe zone, plus matching standalone `subtitles.srt`

## Authenticity, Privacy & Accuracy Audit

- **Real UI Only:** Every product screen shown in the video and thumbnail was captured directly from the live local Hazel MailOps application running in **offline Practice Mode** (`MAILOPS_GMAIL_PROVIDER=mock`, `MAILOPS_AI_PROVIDER=mock`, `:memory:` SQLite database) via Playwright Chromium at `1440 × 900`.
- **Zero Personal Data or Secrets:** All visible emails belong strictly to fictional `.example` accounts (`@company.example`, `@buyer.example`, `@customer.example`, `@partner.example`, `@vendor.example`, `@malicious.example`). No real Gmail accounts, personal addresses, tokens, or API keys were accessed or included.
- **Honest Capability Claims:** The video explicitly highlights read-only Gmail access, local editing and approval, **Copy Reply** before manual sending, and local follow-up tracking — never implying automatic email sending or Gmail draft write-back.
- **No External Uploads / Copyrighted Audio:** Voiceover was synthesized locally on-device using Windows OneCore speech synthesis, and the subtle ambient bed and transition chimes were synthesized locally via PCM WAV code.
- **Preserved Existing Assets:** Pre-existing untracked `docs/promo/` remained completely untouched.
