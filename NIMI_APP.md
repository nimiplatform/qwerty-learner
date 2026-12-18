# Qwerty Learner

Qwerty Learner combines English, multilingual, and programming vocabulary memorization with keyboard typing muscle-memory practice for Nimi Desktop and Hosted Web. Start practicing immediately with hundreds of built-in exam and coding dictionaries, track mistakes in your Error Book, ask the Nimi AI Vocabulary Tutor for deep word breakdowns, generate custom practice wordbooks from any topic or pasted passage, and optionally synthesize natural pronunciation or sync snapshots to your Nimi PC.

## First steps

1. Open the app and press any key to start typing immediately in the active chapter—no account or Nimi PC connection is required for typing practice, built-in dictionaries, phonetic pronunciation, dictation mode, dark mode, or your local Error Book.
2. Click the dictionary name in the top toolbar to browse built-in wordbooks (CET-4/6, IELTS, TOEFL, GRE, Japanese, German, JavaScript/Node/Java/Linux APIs, and more) or switch to your AI-generated custom wordbooks.
3. Click **AI Tutor** in the top toolbar (or inside any Error Book word detail card) to stream contextual example sentences, etymology, memory mnemonics, and confusing-word comparisons, generate a custom practice wordbook from a topic or pasted text, or sync custom wordbooks and Error Book snapshots with your Nimi PC.

## Models and configuration

All AI model routing and credentials are managed by Nimi Center on your Nimi PC. Qwerty Learner never asks for or stores third-party provider API keys.

- **AI Vocabulary Tutor (`tutor`, required for AI actions):** Streams word explanations, etymology, memory hooks, confusing-word distinctions, and structured JSON custom wordbooks.
- **AI Pronunciation Speech (`speech`, optional):** Synthesizes spoken audio via Nimi Runtime for vocabulary words and AI-generated example sentences. When unset, Qwerty Learner keeps using built-in dictionary audio playback without blocking practice.

## Data handling and storage

- **Guest Preview mode (before connecting Nimi):** Typing records, Error Book entries, practice settings, and guest custom wordbooks remain locally in your browser (IndexedDB and `localStorage`) and are **not** synced to your Nimi PC.
- **Connected Nimi PC mode:** Use explicit **Save Snapshot to Nimi PC** and **Restore from Nimi PC** actions inside the Nimi AI & Sync drawer or Data Settings to persist your custom wordbooks and Error Book snapshots in Nimi Runtime managed storage (`storage.json` / `storage.assets`).
- **Account isolation & disconnect safety:** Local browser wordbooks, Error Book records, and active practice progress remain intact across transient disconnects. You explicitly decide when to save snapshots to or restore snapshots from Nimi PC—without automatic upload or import prompts. Explicitly signing out or revoking authorization immediately aborts in-flight AI streams and clears private in-memory Nimi PC snapshot caches.

## Known limitations

- **Keyboard-focused layout:** Qwerty Learner is designed for desktop and external-keyboard typing workflows.
- **Active-session AI streaming:** Streaming AI explanations and wordbook generation run in the active window session; closing or reloading cancels in-flight streams cleanly.
- **Carrier storage partitions:** Nimi Desktop (`managed-web`) and Hosted Web (`web`) maintain separate Nimi Runtime app storage partitions. Use the built-in Data Settings export/import (`.gz`) to move complete typing histories across environments.

## Help and source

- Nimi adaptation repository: https://github.com/nimiplatform/qwerty-learner
- Issue tracker and support: https://github.com/nimiplatform/qwerty-learner/issues
- Upstream project (GPL-3.0): https://github.com/RealKai42/qwerty-learner
