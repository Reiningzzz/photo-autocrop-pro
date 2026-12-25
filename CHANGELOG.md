# Changelog - PhotoAutoCrop Pro

All notable changes to this project will be documented in this file.
The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [1.0.4] - 2026-12-25

### Improved
- **Expanded Free Trial Quota**: Increased cumulative free trial limit from 3 to 10 exported photos (`TRIAL_LIMIT = 10`, synced frontend/backend HMAC enforcement, 7-locale i18n strings, and BDD test coverage) so new users can verify 2–3 full album pages before purchasing.
- **Landing Page (`docs/index.html`)**: Updated trial copy and download release links to `v1.0.4`.

## [1.0.3] - 2026-12-25

### Fixed & Improved
- **Cumulative Trial Enforcement (Freemium Gate)**: Upgraded free trial limit from per-batch (`<= 3` per export) to cumulative 3 photos across exports (`trial_usage.json` protected by HMAC-SHA256 via `POST /api/trial-usage` and `GET /api/license-status`), blocking further exports with exhausted-quota notice once 3 photos are used.
- **Purchase Link Tracking**: Unified in-app Gumroad store links (`https://tonyverse038.gumroad.com/l/photocrop-pro`) with source UTM parameters (`utm_source=app`).
- **Landing Page (`docs/index.html`)**: Added real Before/After preview image (`before-after.png`), Windows SmartScreen & macOS Gatekeeper first-launch instructions, default landing UTM attribution, and v1.0.3 release download links.
- **Internationalization**: Added 7-locale translations for remaining trial count and exhausted notice (`js/i18n.js`).

## [1.0.2] - 2026-12-14

### Fixed
- Synced `photos[activePhotoIdx].regions` after rotate and approve actions.
- Handled undo/redo/delete shortcuts in capture phase (`stopImmediatePropagation`) to prevent double-firing.
- Removed static `data-i18n` from dynamic placeholder nodes, added missing canvas annotation i18n keys across 7 locales, and refreshed export review on `languageChanged`.
- Prevented batch detection banner flash and premature layout learning when the pending queue is empty.

## [1.0.1] - 2026-12-08

### Fixed
- Implemented dynamic Gemini `ListModels` selection and 404/429 self-healing with timeout abort guard (`js/gemini_detector.js`, `js/detector.js`).
- Unblocked Electron window close after export and read bundle version dynamically from `package.json`.

## [1.0.0] - 2026-10-25 (Commercial Launch Release)

### Added
- **Core Vision Pipeline**:
  - Offline OpenCV WebAssembly automated multi-photo edge detection and segmentation.
  - Perspective transformation (Homography Dewarp) using Lanczos-4 interpolation to eliminate phone camera tilt.
  - Geometric aspect-ratio auto-orientation and local face detection orientation correction.
- **Gumroad Commercial Licensing**:
  - Secure Gumroad License verification endpoint (`/api/verify-license`) with 30-day offline grace period.
  - Masked license key display and tier management (Free Trial / Pro Lifetime).
- **Format Compatibility**:
  - Native client-side asynchronous transcoding for Apple iPhone HEIC/HEIF photos (`heic2any`).
- **Interactive Crop Studio**:
  - Precision canvas annotator with 3X magnification Loupe for corner adjustments.
  - Rule-of-thirds composition grid, crosshair guidelines, and magnetic edge snap.
  - Interactive preview zoom toolbar (zoom in, zoom out, fit to screen, 1:1 view) and pan navigation.
  - Full-resolution crop inspector.
- **Performance & Security**:
  - Strict Content-Security-Policy (CSP) headers and origin binding.
  - Code protection pipeline with AST obfuscation (`scripts/build-protected.js`).
  - Electron ASAR archive packaging with exhaustive source exclusions (`.env`, `test/`, internal specs).
  - High-resolution multi-size application branding (`icon.ico`, `icon.icns`, `favicon.png`).
  - Global error boundaries (`window.onerror`, `window.onunhandledrejection`) with user-friendly toast feedback.
  - Memory safeguard: 200MB per-file upload limit to prevent browser memory exhaustion.
- **Internationalization & UX**:
  - Seamless dual-language switching between Traditional Chinese and English (`js/i18n.js`).
  - Smooth loading HUD animation during batch folder and HEIC import.
  - Daily free quota indicator badge and visual countdown.
- **Legal & Compliance**:
  - Official commercial End User License Agreement (`LICENSE.md`).
  - Strict 100% offline Zero-Cloud Leakage Privacy Policy (`PRIVACY.md`).

---
© 2026 PhotoAutoCrop Pro. All rights reserved.
