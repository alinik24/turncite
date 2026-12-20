# TurnCite — Consolidated State, Architecture, References & Roadmap

**Review Date:** 2026-12-20  
**Canonical Repository:** `https://github.com/alinik24/turncite` (`C:\mydesktop\resproj_thesis\turncite`)  
**Branch Model:**
- `main` (`origin/main`) — **Released / established & tested baseline** (no unpromoted experiments)
- `dev` (`origin/dev`) — **Upcoming features** (currently holds the software-verified local voice participation & acoustic duplex stack)

---

## 1. Repository & Multi-Machine Consolidation State

All scattered TurnCite / `meeting-stack` / Codex work across this laptop (`ALINAZARIK`), the paired Windows worker (`INT-NB-443` / `research-windows`), and GitHub has been audited against Git ancestry and consolidated into **one canonical lean repository** (`alinik24/turncite`).

| Location | Machine | Role / Status | Action Taken |
| --- | --- | --- | --- |
| `C:\mydesktop\resproj_thesis\turncite` | Main (`ALINAZARIK`) | **Canonical repo** (`alinik24/turncite`) | Synced `main` (released) and `dev` (upcoming voice duplex); added Freefall auto-sync + CI |
| `C:\mydesktop\resproj_thesis\meeting-stack` | Main (`ALINAZARIK`) | Windows Junction → `turncite` | Preserved as thin compatibility alias pointing to canonical `turncite` |
| `C:\mydesktop\resproj_thesis\turncite-dev` | Main (`ALINAZARIK`) | Historical archive (`alinik24/turncite-dev`, `b66e416`) | Retained untouched as historical archive (holds old `evidence/`, `state/`, `work/`); no new development |
| `C:\Users\dh2609\AppData\Local\personal\turncite` | Peer (`INT-NB-443`) | **Canonical peer checkout** (`alinik24/turncite`) | Created clean clone synced to `origin/main` + `origin/dev`; registered in `compute/state/project-bindings.json` |
| `C:\Users\dh2609\AppData\Local\personal\turncite\work\models-cache` | Peer (`INT-NB-443`) | Preserved downloaded model weights | Migrated reusable `nv3`, `openasr-024`, `qwen`, `sortformer` caches (~6.4 GB) before cleanup |
| 9 stale `meeting-stack*` & `turncite-nv3-1217` dirs | Peer (`INT-NB-443`) | Historical detached checkouts (all 100% clean & reachable in Git) | **Removed** after verifying zero uncommitted changes and migrating reusable model weights |
| `research-wsl` (`AliNazariK`) | Local WSL | Linux GPU worker | Audited: no scattered TurnCite/meeting-stack directories present |

---

## 2. System Architecture & Code Map

TurnCite is a **local-first, evidence-linked meeting assistant** for Windows. Its core invariant is **revision-bound provenance**: every transcript segment, visual observation, audio refinement, and AI draft is stored in SQLite with immutable revision lineage so no answer or summary can silently cite stale, revoked, or disputed speech.

```mermaid
flowchart LR
    subgraph Capture["Independent Capture Lanes"]
        MIC["Microphone (Browser / PyAudioWPatch)"]
        SYS["System Audio (Browser / WASAPI Loopback)"]
        VIS["Screen & Camera + Freefall MCP"]
    end

    subgraph Speech["Pluggable Speech & Diarization"]
        WLK["WhisperLiveKit (CUDA / CPU)"]
        NEMO["NVIDIA NeMo-Speech.cpp (Nemotron 3.5 + Diar v3)"]
        LOCAL["Local Turns (Qwen3-ASR + Sortformer ONNX)"]
        REF["Audio Refinement (Whisper / Shenava / MOSS)"]
    end

    subgraph Core["Canonical Evidence Core (SQLite)"]
        STORE["meeting_stack/store.py (Revisions, Turns, Evidence)"]
        GATE["meeting_stack/freefall/ (ChangeGate + JPEG + Payload)"]
        OCR["Windows OCR + Vision Model Drafts"]
    end

    subgraph Intelligence["Evidence-Linked Agents & Outputs"]
        PANEL["3-Role Review Panel (Recorder / Skeptic / Facilitator)"]
        RES["Non-Blocking Background Research (Local + Crossref/GitHub)"]
        VOICE["dev: Voice Participation + Echo Attribution"]
        MCP["Scoped Local MCP Server (Codex / Claude / Hermes)"]
        GRAPH["Optional Graphiti Temporal Memory"]
    end

    MIC --> WLK & NEMO & LOCAL
    SYS --> WLK & NEMO & LOCAL
    WLK & NEMO & LOCAL --> STORE
    REF --> STORE
    VIS --> GATE --> OCR --> STORE
    STORE --> PANEL & RES & VOICE & MCP & GRAPH
```

### Key Modules (`meeting_stack/` & `scripts/`)

| Area | Files | Responsibility |
| --- | --- | --- |
| **Web App & API** | `meeting_stack/app.py`, `static/app.js`, `static/workspace.js`, `static/companion.js`, `static/index.html` | FastAPI server, per-lane WebSockets, consent & privacy controls, companion UI |
| **Canonical Store** | `meeting_stack/store.py`, `meeting_stack/meeting_state.py`, `meeting_stack/history.py`, `meeting_stack/state_backup.py` | SQLite source of truth, immutable transcript revisions, meeting lifecycle & backups |
| **Speech Backends** | `meeting_stack/speech/{backends,bridge,contract,nemo,runtime,wlk}.py`, `meeting_stack/live_turns.py`, `meeting_stack/cli.py` | Unified launcher (`wlk`, `nemo`, `local-turns`, `bridge`), per-lane streaming & final flush |
| **Native Capture & Refinement** | `meeting_stack/native_session.py`, `meeting_stack/refinement.py`, `scripts/native_capture.py`, `scripts/shenava_sidecar.py` | PyAudioWPatch dual-lane capture, 45s rolling audio-backed refinement, Shenava/MOSS loopback adapters |
| **Visual Sensing & Freefall** | `meeting_stack/visual.py`, `meeting_stack/freefall/{gate,types,payload,UPSTREAM.json}`, `scripts/freefall_capture.py`, `scripts/sync_freefall.py` | Freefall change-gated JPEG capture, Windows OCR, qualified vision model drafts, auto-sync with upstream |
| **Research & Review Panel** | `meeting_stack/research.py`, `meeting_stack/panel.py`, `meeting_stack/event_drafts.py`, `meeting_stack/followup.py`, `meeting_stack/long_report.py` | Non-blocking background researcher, explicit public search (Crossref/GitHub), 3-role panel, source-linked call-on replies |
| **Model Policy & Security** | `meeting_stack/config.py`, `meeting_stack/transport.py`, `meeting_stack/setup_local.py`, `meeting_stack/agent_access.py`, `scripts/meeting_mcp.py` | Probe-gated provider catalog, no implicit fallback, per-meeting MCP grants, no command execution from transcripts |
| **Sidecars & Memory** | `meeting_stack/sidecar.py`, `meeting_stack/memory_graph.py` | Freefall MCP client (loopback bearer auth) and Graphiti temporal memory projection |
| **Evaluation & Replay** | `meeting_stack/evalkit/*`, `scripts/{replay_hybrid,replay_local,benchmark_code_switch,consensus,score_ami,score_session,score_workshop}.py` | Paced hybrid replay, multilingual code-switch scorer, AMI cpWER/DER harness, offline multi-pass consensus |
| **Voice Duplex (`dev` branch)** | `meeting_stack/voice.py`, `scripts/local_voice.ps1`, `scripts/replay_voice_meeting.py`, `tests/test_voice.py`, `tests/voice_participation.test.cjs` | Local EN/DE Windows voice playback, conservative echo attribution, spoken stop interruption |

### Freefall Auto-Update Mechanism
- Pinned upstream manifest: `meeting_stack/freefall/UPSTREAM.json` (currently synced to `walidboulanouar/freefall` commit `67d375713405aab12cea4bc5eadab121d822af71`, MIT).
- Deterministic sync script: `python -m scripts.sync_freefall --verify-local | --check | --apply`.
- Automated GitHub Action: `.github/workflows/sync-freefall.yml` checks upstream daily (and on manual trigger), updates `gate.py`, `types.py`, `payload.py`, `LICENSE`, and `UPSTREAM.json`, runs `pytest tests/test_freefall_sync.py tests/test_visual.py`, and opens/updates a PR against `dev` automatically when upstream changes.

---

## 3. Current Verified State: Solved vs. Upcoming vs. Remaining

### A. Solved & Stable on `main`
- **Core Regression Suite:** Passing cleanly (`pytest -q tests`, `node --test tests/*.cjs`, `node --check static/app.js`, plus Freefall manifest verification).
- **Dual-Lane Capture & Final Flush:** Independent microphone and system-audio lanes via browser MediaRecorder or native `PyAudioWPatch`, with reliable final flush on stop and isolated per-lane WebSockets.
- **Controlled End-to-End Hybrid Replay:** Passed in **65.2s** (multilingual + AMI) and **76.7s** (coherent AMI product-design replay): both audio lanes flushed, audio-backed refinements stored with provenance, both screen and camera visual lanes produced Windows OCR + qualified vision drafts, and background researcher produced speech-revision-cited drafts + Crossref DOI leads.
- **Contextual Call-On Replies:** English and German call-on queries responded in 5.64s and 6.69s on captured AMI context, preserving source claims and revision links.
- **Model & Privacy Boundaries:** Probe-gated provider registry, no implicit paid fallback, disputed/stale visual & speech evidence excluded from drafts, scoped per-meeting MCP access.
- **Windows CUDA/cuDNN Validation:** `Setup-ASR.ps1 -Gpu` validates CUDA 12 / cuDNN 9 libraries before enabling GPU inference.
- **Freefall Auto-Sync & CI:** Offline manifest verification, upstream sync script, and GitHub Actions CI + scheduled Freefall PR workflow.

### B. Upcoming on `dev` (Software-Tested, Awaiting Physical Validation)
- **Voice Participation & Acoustic Duplex:**
  - `Speak when called` toggle for local EN/DE Windows TTS (`scripts/local_voice.ps1`), keeping microphone & shared-audio capture active during playback.
  - Spoken interruption (`TurnCite, stop` / `Hallo Assistent, bitte hör auf zu sprechen`) via provisional ASR stop detection (`partial_interrupt`).
  - Conservative, time-bounded echo attribution (`playback_echo` / `playback_echo_sources`) marking assistant playback echoes as disputed while preserving raw transcript text.
  - Controlled acoustic duplex replay harness (`scripts/replay_voice_meeting.py`) + unit/JS tests (`tests/test_voice.py`, `tests/voice_participation.test.cjs`) passing.

### C. Remaining Open Work, Unmet Gates & Early-Plan Reconciliation

A full audit against the original `turncite-dev` master plan (`review/plan.csv` G00–G34, `docs/NEXT_PR_PLAN.md` PR-1..PR-10, and `docs/UPSTREAM_FEATURE_REVIEW.md`) confirms that **all core backend modules were preserved** in `turncite` (only the retired `hermes_bridge.py` was dropped), while surfacing two important categories of remaining work:

#### 1. Unmet Product & Acceptance Gates
1. **Physical Live Meeting & 30-Minute Stress Acceptance (`G05`, `G06`, `G28`):** Real-room microphone + Teams/Zoom/Meet dual-clock capture, real 3-speaker room corpus, real webcam/screen sharing, and 30+ minute joint ASR+diarization+translation stress remain unmeasured.
2. **Multilingual Code-Switch Accuracy <15% WER (`G09`):** DE/EN passes (3.11%–4.49% WER with `faster-whisper large-v3`). **FA/EN code-switching remains above 15%** (best zero-reference reconciliation 15.91% on one 10-utterance subset, regressed to 29.73% on holdout; Whisper alone 25.90%–41.03%).
3. **Mixed-Channel Overlap & 8-Speaker Diarization (`G08`):** MOSS Transcribe Diarize Q8 clears 15% cpWER (11.68% / 11.82% on AMI ES2004a excerpts) but has 20.91%–24.09% ordinary WER, 37%–40% DER, and returns **zero** concurrent overlapping intervals.
4. **Causal Semantic End-of-Turn (EOT) (`G10`):** Semantic turn detection / false-interruption benchmarking (e.g., Smart Turn v3.2 / LiveKit TurnDetector) is still queued.
5. **Live Translation Lag & Sidecar Validation (`G11`, Loop 3a/4):** `live_translation.py`, Freefall MCP (`sidecar.py` / `freefall_capture.py`), and Graphiti (`memory_graph.py`) are implemented in code but still need live end-to-end latency/ingestion validation.
6. **Early Upstream-Inspired Product Features Still Deferred (`G14`, `G20`–`G23`, `G27`):**
   - **Consented speaker voice enrollment** (`G14`, SpeechBrain ECAPA / WeSpeaker + FAR/FRR + revocation) — intentionally GDPR/biometric-gated.
   - **Pre-meeting calendar agenda briefs & authenticated OAuth connectors** (`G20`, `G21`) — portable `.eml`/`.ics` drafts exist; live OAuth sending/calendar sync remains held.
   - **Autonomous platform call joining** (`G22`, `G23` — Vexa bot / Zoom RTMS / WebRTC virtual device) — deferred behind platform & consent acceptance.
   - **Audio-file import & re-transcription** (Meetily-inspired), **late-join recap from selected position** (Amurex-inspired), **diarization-backed conversation metrics** (`call.md`-inspired), and **visible non-stealth desktop overlay/shortcuts** (`Pluely`/`free-cluely`-inspired).
   - **Production tenancy, retention & app-level encryption** (`G27`) — current app is single-user loopback with SQLite-only backup.
7. **Realtime Video + Audio Meeting Attendance:** Current pipeline is turn-based (8s/45s speech windows + change-gated stills + HTTP LLM calls). True sub-second multimodal realtime participation (seeing live video + hearing live audio + speaking naturally) is the next major architectural leap.

#### 2. Test Coverage & Utility Script Gaps Caught in `turncite-dev` → `turncite` Cutover
When `alinik24/turncite` was created as the lean public repo, all core `meeting_stack/` modules were carried over, **but a large portion of the older regression suite and several utility scripts were left behind in `turncite-dev`**:
- **Regression Test Gap:** `turncite-dev` ran **257 Python + 25 Node tests**, whereas `turncite` currently runs **97–100 Python + 2–3 Node tests**. Preserved modules without ported tests in `turncite/tests/` include: `store`, `meeting_state`, `event_drafts`, `followup`, `history`, `live_translation`, `long_report`, `state_backup`, `privacy_boundaries`, `agent_boundaries`, `evalkit/*`, `speech_*`, and UI history/transcript-action Node tests. **Recommendation:** Port the high-value contract, privacy, boundary, and state-backup tests from `turncite-dev/tests/` into `turncite/tests/` so CI protects all preserved layers.
- **Useful Operational Scripts Left in `turncite-dev/scripts/`:**
  - `backup_meeting_state.py` (CLI wrapper for `meeting_stack/state_backup.py`)
  - `asr_bench.py` (paced benchmark CLI for `meeting_stack/evalkit/`)
  - `pressure_test.py` (5,000-segment concurrency/conflict stress script)
  - `Protect-State.ps1` (Windows state-directory ACL hardening)
  - `Install-AppShortcut.ps1` / `Open-MeetingStack.ps1` (daily Chrome app-window launcher)

#### 3. Audit of Separate Strategic Investigation (Reconciled to Dec 20, 2026)
An independent review drafted against the pre-December-18 `turncite-dev` snapshot was reconciled against current `alinik24/turncite`:
- **Already Completed on `main`:** Single public repo cutover (`alinik24/turncite`, `turncite-dev` archived); retirement of `hermes_bridge.py`, `start_asr_cpu.py`, `streaming_acceptance.py`, and Oct audit noise; `scripts/native_capture.py` (`PyAudioWPatch` + 60s ring buffer); unified `meeting_stack.cli` launcher; EN/DE/FA + AMI bake-off in `BENCHMARKS.md`; rolling 45s audio-backed refinement; Freefall MCP sidecar (`sidecar.py`); Graphiti projector (`memory_graph.py`); non-blocking integrated researcher (`research.py`); and GEO-ready `README.md`, `llms.txt`, `CITATION.cff`, comparison table, and static `docs/`.
- **Superseded / Optional:** Replacing `research.py` with LangGraph 1.2 + `SqliteSaver` is not required for basic non-blocking research (already solved cleanly without heavy dependencies), though multi-hop iterative research with mid-flight steering checkpoints remains an optional future upgrade.
- **Still Valid & High-Value Clues to Integrate Next:**
  1. **30-second real demo GIF/MP4** above the fold in `README.md` (currently only static offline `docs/preview.png`).
  2. **Distribution & Discoverability Pack:** Add `pyproject.toml` / reusable `uvx turncite-mcp` package, set GitHub Topics (`meeting-assistant`, `mcp-server`, `speaker-diarization`, `local-first`, `whisper`, `nemotron`, `voice-agent`), submit to `awesome-mcp-servers` / `awesome-selfhosted` / `awesome-local-ai`, publish the EN/DE/FA + AMI benchmark post (Show HN / r/LocalLLaMA / HF), and track LLM citation share (e.g., via GEO audit tooling).
  3. **Bounded Solo-Dev Fast Mode (`MEETING_FAST_MODE=1`):** Optional local-only dev flag to reduce probe/setup friction during solo synthetic iteration — strictly disallowed for multi-participant real meetings so consent invariants remain intact.

---

## 4. Demoted / Retired Decisions & Dropped Artifacts

| Item | Status | Reason |
| --- | --- | --- |
| `meeting_stack/hermes_bridge.py` & `scripts/hermes_meeting_worker.py` | **Retired** (dropped in `turncite`) | Replaced by integrated non-blocking `meeting_stack/research.py` worker + scoped `scripts/meeting_mcp.py` |
| `alinik24/turncite-dev` (`C:\mydesktop\resproj_thesis\turncite-dev`) | **Archived** (`b66e416`) | Superseded by lean canonical `alinik24/turncite`; kept locally only as historical evidence archive |
| 9 peer checkouts (`meeting-stack*`, `turncite-nv3-1217`) | **Dropped** | Redundant historical detached checkouts (~8.5 GB); all commits preserved in Git history; model weights consolidated |
| Automatic LLM transcript post-editing pass | **Demoted** | Regressed WER compared to raw six-pass offline alignment (19.10%) |
| `givia/whisper-large-v3-turbo-persian` (Persian Whisper v6) | **Not promoted** | 30.94% dev / 34.62% holdout FA/EN WER; phonetically transliterates English technical terms into Persian |
| `dkaraush/tinyasr` (bilingual en-fa WASM) | **Not promoted** | 34.53% dev / 32.05% holdout FA/EN WER; emits English terms in Persian script |
| `ConvTasNet_Libri2Mix_sepnoisy_16k-onnx` | **Not promoted** | Reduced 2-talker synthetic cpWER from 64.1%→43.6% and 60.4%→56.3%, still far above target and slower than real-time on CPU |
| `studio-dots-ai/dots.scribe` (H200 FP8) | **Blocked / Held** | Exceeds laptop RAM; H200 cluster runs hit TorchCodec CUDA 13 mismatch (fixed with `0.16.0+cu129`) then Triton `cuda_utils.c` GCC failure |
| LLM-reconciled Whisper + Shenava code-switch correction | **Not promoted** | 15.91% on rows 920–929 but regressed to 29.73% on untouched rows 930–939 (worse than single models) |

---

## 5. Complete Reference Register: Models, Benchmarks, Papers & Repositories

### A. Speech, Diarization & Audio Separation Models Evaluated

| Model / Runtime | Source / Pin | License | Key Measured Result | Role in TurnCite |
| --- | --- | --- | --- | --- |
| **Whisper large-v3 / faster-whisper** | [WhisperLiveKit v0.2.26](https://github.com/QuentinFuxa/WhisperLiveKit/tree/v0.2.26) | Apache-2.0 / MIT | MIT workshop 19.99% (1-pass), 19.10% (6-pass); DE/EN 3.11%; FA/EN 25.90%–41.03%; FLEURS EN 6.09%, DE 4.33% | Default live ASR (`wlk`) & primary refinement baseline |
| **Qwen3-ASR 0.6B ONNX Q8** | [mccma/sherpa-onnx-qwen3-asr-0.6B-q8](https://huggingface.co/mccma/sherpa-onnx-qwen3-asr-0.6B-q8-2026-12-11/tree/b1f0cd6f992d8ab43abac98980b0dcee7992e9a1) | Check upstream | MIT workshop 35.45% (WS replay); DE/EN 15.03%; FA/EN 85.61% | Optional CPU `local-turns` backend |
| **Qwen3-ASR 1.7B Q8** | [OpenASR v0.2.4](https://github.com/QuintinShaw/openasr/releases/tag/v0.2.4) | Check upstream | DE/EN 5.70%; FA/EN 53.96% (CPU) | Benchmarked only |
| **Nemotron 3.5 Streaming 0.6B + Nemotron 3 Diarization** | [NeMo-Speech.cpp v0.3.1](https://github.com/NVIDIA/NeMo-Speech.cpp/releases/tag/v0.3.1), [ASR](https://huggingface.co/nvidia/nemotron-3.5-asr-streaming-0.6b), [Diar](https://huggingface.co/nvidia/Nemotron-3-Diarization) | NVIDIA Open Model | MIT workshop 28.32% CLI; AMI 40.88% WER / 48.18% cpWER | Optional Windows CPU streaming (`nemo`); avoid for Persian |
| **Nemotron Sortformer ONNX** | [trishtan/nemotron-3-diarization-onnx](https://huggingface.co/trishtan/nemotron-3-diarization-onnx/tree/363f3c09898d45cfe3adbded4bf3f09f9ed4383a) | Check upstream | 34/76 overlapping frames detected in controlled mix | Paired with Qwen3-ASR in `local-turns` |
| **MOSS Transcribe Diarize Q8** | [OpenMOSS/MOSS-Transcribe-Diarize](https://github.com/OpenMOSS/MOSS-Transcribe-Diarize) via [OpenASR v0.2.4](https://github.com/QuintinShaw/openasr/releases/tag/v0.2.4) | Check upstream | AMI ES2004a: 11.68% & 11.82% cpWER; 24.09% & 20.91% WER; 0 concurrent overlap | Opt-in offline loopback refinement (`openasr::moss-transcribe-diarize-q8`) |
| **Shenava Rizeh v1.5 ONNX** | [Reza2kn/Shenava-Rizeh-v1.5-sherpa-onnx](https://huggingface.co/Reza2kn/Shenava-Rizeh-v1.5-sherpa-onnx) | GPL (separate sidecar) | FLEURS FA monolingual **4.04%–4.41% WER**; FA/EN code-switch 27.70%–32.58% | Opt-in Persian loopback sidecar (`localasr::shenava-rizeh-v1.5-int8`) |
| **Pandemonium** | [BUTSpeechFIT/Pandemonium](https://github.com/BUTSpeechFIT/Pandemonium) | Research | MIT workshop 35.69% WER (best of 4 settings) | Evaluated offline |
| **Persian Whisper v6** | [givia/whisper-large-v3-turbo-persian](https://huggingface.co/givia/whisper-large-v3-turbo-persian) | Check upstream | FA/EN 30.94% dev / 34.62% holdout | Evaluated, not promoted |
| **TinyASR en-fa** | [dkaraush/tinyasr](https://github.com/dkaraush/tinyasr) (`fcb04d3b`) | Check upstream | FA/EN 29.73%–34.53% | Evaluated, not promoted |
| **Dots Scribe FP8** | [studio-dots-ai/dots.scribe](https://github.com/studio-dots-ai/dots.scribe) | Check upstream | Blocked on H200 Triton GCC error | Held |
| **Conv-TasNet Libri2Mix ONNX** | [iamdgarcia/ConvTasNet_Libri2Mix_sepnoisy_16k-onnx](https://huggingface.co/iamdgarcia/ConvTasNet_Libri2Mix_sepnoisy_16k-onnx) | Check upstream | 2-talker synthetic cpWER 43.59% / 56.25% | Evaluated, not promoted |
| **SpeechBrain ECAPA-TDNN** | [speechbrain/spkrec-ecapa-voxceleb](https://huggingface.co/speechbrain/spkrec-ecapa-voxceleb) | Apache-2.0 | Reference option (not enrolled without consent) | Optional future speaker verification |

### B. LLM, Vision, TTS, Desktop & Memory Upstreams

| Component | Repository / Source | Role |
| --- | --- | --- |
| **Freefall** | [walidboulanouar/freefall](https://github.com/walidboulanouar/freefall) (`67d37571`, MIT) | Vendored change-gate/JPEG/payload helpers (auto-synced) + optional MCP desktop sidecar |
| **Graphiti** | [getzep/graphiti](https://github.com/getzep/graphiti) | Optional temporal memory MCP sidecar |
| **Hermes Agent** | [NousResearch/hermes-agent](https://github.com/NousResearch/hermes-agent) | External agent connected via scoped TurnCite MCP |
| **Ollama / llama.cpp** | [Ollama](https://docs.ollama.com/api/openai-compatibility) / [llama.cpp](https://github.com/ggml-org/llama.cpp) | Local OpenAI-compatible chat & vision inference (loopback) |
| **sherpa-onnx** | [k2-fsa/sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) (`2.0.4`) | Local ONNX ASR/diarization runtime |
| **PyAudioWPatch** | [s0d3s/PyAudioWPatch](https://github.com/s0d3s/PyAudioWPatch) (`0.2.12.9`) | Native Windows WASAPI loopback + microphone capture |
| **Chatterbox** | [resemble-ai/chatterbox](https://github.com/resemble-ai/chatterbox) | Optional future MIT watermarked TTS |
| **Kyutai Moshi / STT** | [kyutai-labs/moshi](https://github.com/kyutai-labs/moshi) / [delayed-streams-modeling](https://github.com/kyutai-labs/delayed-streams-modeling) | Duplex speech & streaming STT architecture reference (not integrated) |
| **Smart Turn / LiveKit EOT** | [pipecat-ai/smart-turn](https://github.com/pipecat-ai/smart-turn) | Candidate semantic end-of-turn (EOT) detector (`G10`) |
| **OpenAI Dots & Realtime API** | [OpenAI Dots](https://openai.com/index/introducing-dots/) / [Realtime API](https://developers.openai.com/api/docs/guides/realtime-conversations) / [ChatGPT Voice](https://help.openai.com/en/articles/20001274-chatgpt-voice) | Realtime voice/video & persistent agent interaction reference (opt-in future lane when owner API policy allows) |
| **Comparable Ecosystem (9 Reviewed)** | [Meetily](https://github.com/Zackriya-Solutions/meetily), [Granola](https://www.granola.ai/ai-meeting-assistant), [Vexa](https://github.com/Vexa-ai/vexa), [Call.md](https://github.com/video-db/call.md), [Amurex](https://github.com/thepersonalaicompany/amurex), [Parabol](https://github.com/ParabolInc/parabol), [Natively](https://github.com/Natively-AI-assistant/natively-cluely-ai-assistant), [Pluely](https://github.com/iamsrikanthnani/pluely), [free-cluely](https://github.com/Prat011/free-cluely) | Feature & architecture benchmarks (stealth/evasion explicitly excluded; Vexa is top candidate for future call-bot adapter) |

### C. Academic Benchmarks, Datasets & Discoverability Papers Referenced

- **ELITR-Bench** — [arXiv:2403.20262](https://arxiv.org/abs/2403.20262) (ASR noise impact on meeting QA)
- **PoSum-Bench** — [EMNLP 2025](https://aclanthology.org/2025.emnlp-main.404/) (positional omissions in conversational summaries)
- **CS-Sum** — [NewSum 2025](https://aclanthology.org/2025.newsum-main.3/) (meaning-changing errors in mixed-language summaries)
- **Perle ASR Code-Switch Benchmark** — [Perle-ai/ASR_Code_Switch](https://huggingface.co/datasets/Perle-ai/ASR_Code_Switch) & [arXiv:2605.19069](https://arxiv.org/abs/2605.19069)
- **Streaming ASR / VibeVoice Papers** — `arXiv:2604.14493`, `arXiv:2609.02812`
- **AMI Meeting Corpus** — [AMI Corpus](https://groups.inf.ed.ac.uk/ami/corpus/) & [AMI IHM](https://huggingface.co/datasets/edinburghcstr/ami) (ES2004a)
- **MIT OCW Brainstorming Workshop** — [RES.3-003](https://ocw.mit.edu/courses/res-3-003-learn-to-build-your-own-videogame-with-the-unity-game-engine-and-microsoft-kinect-january-iap-2017/resources/collaboration-ideation-and-brainstorming/) (28m49s development benchmark)
- **FLEURS** — `mteb/fleurs` (EN, DE, FA monolingual baselines)
- **GEO / AI Search Discoverability** — KDD 2024 GEO (`arXiv:2311.09735`) & Tian et al. (`arXiv:2603.09296`)

---

## 6. Roadmap Toward the Ultimate Real-Time Meeting AI

**Product North Star:** An AI meeting participant that **listens, sees, understands, researches, and participates in real time** — while keeping TurnCite's unique moat: **verifiable, revision-linked evidence and strict consent/safety boundaries**.

### Recommended Phased Architecture

1. **Phase 1 — Physical Stabilization & Voice Duplex Promotion (`dev` → `main`)**
   - Run a consented physical room + online call trial with `dev` (`PyAudioWPatch` + `Speak when called` + virtual audio cable / tab-audio sharing).
   - Measure real-device wake-word accuracy, acoustic echo rejection, and end-to-end turn latency; promote `dev` to `main` once physical checks pass.

2. **Phase 2 — Dual-Mode Real-Time Multimodal Engine (API + Open-Source)**
   - **High-Capability Realtime Lane (Allowed APIs — e.g., OpenAI Realtime / Video Mode):**
     - Add an opt-in, consent-gated WebRTC/WebSocket Realtime adapter (`meeting_stack/realtime/`) that streams live audio + Freefall change-gated video frames directly to OpenAI Realtime (voice + vision) for sub-second listening, seeing, and natural full-duplex speaking.
     - **Key TurnCite Advantage:** Every realtime turn, tool call, and visual frame is still logged into TurnCite's SQLite evidence store with revision IDs, so realtime fluency never sacrifices auditability.
   - **Local / Open-Source Realtime Lane (Zero Cloud Egress):**
     - Pair local streaming ASR/diarization (`WhisperLiveKit` GPU / `MOSS` / `Qwen3-ASR` / `Qwen2.5-Omni` or newer open-weight omni models as VRAM permits) with local VLM (Ollama/llama.cpp) + fast local neural TTS (Piper / Kokoro / Chatterbox) for private meetings.

3. **Phase 3 — Active Meeting Attendance & Embodied / Desktop Capabilities**
   - **Meeting Attendance:** Optional self-hosted call-joining adapter (e.g., pinned **Vexa** or WebRTC virtual device bridge) with explicit per-meeting join consent and visible participant disclosure.
   - **Desktop & Workspace Execution:** Live-validated **Freefall MCP** integration so the assistant can inspect shared slides/code/browsers and—only on explicit owner approval—execute bounded workspace actions.
   - **Embodied / Robotic Extensions (Where Valuable):** Acoustic beamforming / hardware AEC microphone arrays for conference rooms, PTZ/wide-angle camera tracking with Freefall change-gating for physical whiteboards, and ROS2/device MCP adapters if physical room presence is desired.
