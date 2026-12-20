# TurnCite

**The meeting assistant that lets you inspect the evidence behind the answer.**

Local-first transcription, speaker diarization, source-linked AI notes and live research for Windows. Every stored transcript segment has a revision so reviewers can trace a draft to the words it used.

A meeting assistant can write a convincing summary while missing the one proposal that mattered. In our 28-minute development recording, the Windows application WebSocket replay produced 35.45% WER and the six-pass offline consensus reached 19.10%. A separate streaming excerpt missed an audience proposal. [Read the benchmark and its limits](BENCHMARKS.md). On two real AMI excerpts, a newer diarizing model reached 11.68% and 11.82% speaker-attributed WER, while ordinary WER and missed overlap remained above the acceptance threshold.

Someone proposes an idea. Did anyone agree to it? Ask a recorder, a skeptic and a facilitator to read the same turns. Open a draft and choose **Show in transcript** to inspect the words behind it. If those words change, the panel asks for a fresh review.

[Try the offline demo](docs/demo.html) · [Run locally](#run-locally) · [Speech benchmarks](#speech-benchmarks) · [Contribute](CONTRIBUTING.md) · [Security](SECURITY.md)

![Offline evidence demo showing a proposal, the matching speaker turn and a disputed phrase](docs/preview.png)

Download [demo.html](docs/demo.html) and open it locally. Try a missing quote, a disputed phrase or two identical matches. Paste your own example to test the matching rule. This standalone demo makes no network requests and runs no models.

## Why meeting evidence matters

Three independent research benchmarks motivate the design. ELITR-Bench measures how recognition noise affects meeting question answering. PoSum-Bench measures positional omissions in conversational summaries. CS-Sum identifies meaning-changing errors when summarizing mixed-language dialogue. TurnCite uses source-separated capture, timestamped transcript revisions and reviewable alternatives so these failures can be located and measured. [ELITR-Bench](https://arxiv.org/abs/2403.20262) · [PoSum-Bench](https://aclanthology.org/2025.emnlp-main.404/) · [CS-Sum](https://aclanthology.org/2025.newsum-main.3/)

## What is TurnCite?

| During a meeting | How it works |
| --- | --- |
| Record a room, a browser call or both | Choose microphone and shared audio separately beside **Record**. Chrome or Edge controls which sources offer sound. Use headphones to limit echo. |
| Search while recording | An enabled background researcher follows stable speech and visual observations to draft ideas, questions and exact quoted factual-claim candidates. Review suggested public search terms, then search papers with DOI metadata and available abstracts, repositories and local evidence. |
| Call on TurnCite | Say “TurnCite, what should we test next?” or “TurnCite, wie können wir das überprüfen?” The alternate calls “Hey assistant” and “Hallo Assistent” work with speech recognizers that mishear the name. A qualified model prepares a source-linked contextual response. |
| Hear TurnCite during capture | Enable **Speak when called** to hear local English or German replies while microphone and shared-audio capture continue. Say “TurnCite, stop” or press **Stop speaking** to interrupt. Windows installed voices generate audio locally, with no voice cloning or hosted speech synthesis. |
| Follow speakers | Optional CPU speech recognition pairs Qwen3-ASR with Nemotron Sortformer diarization. Speaker labels are anonymous within a capture. Overlap can hide words. |
| Check a slide or whiteboard | Follow independent screen and camera streams, or inspect a still image. Changed frames produce source-linked Windows OCR drafts. An enabled vision model can interpret the frame with up to six recent turns. |
| Review what was said | Search locally, import WebVTT into an empty meeting, compare original and refined wording, or request three draft readings. The panel omits flagged disputed speech. |
| Connect an agent | Grant meeting access through the local Model Context Protocol (MCP) bridge. Search speech by revision, share selected documents and review proposals. Each accessible folder meeting needs its own grant. |

**Developer preview.** You attend the meeting and choose what to capture. There is no autonomous Teams or Zoom joiner, voice impersonation or independent phone participant. A phone works as an input if Windows exposes it as a camera or microphone. Physical hybrid capture, simultaneous translation and speaker accuracy in real rooms still need validation.

### Meeting participant acceptance

A December 19 public AMI product-design meeting replay exercised both microphone and shared-audio inputs and controlled screen/camera observations. A subsequent real-model test on the captured context responded to English and German call-on turns in 5.64 and 6.69 seconds, proposed a usability experiment, preserved the original price claim and retrieved published paper abstracts through an explicitly approved search. The call-on turns were inserted as transcript text for the participant test. Physical live capture and spoken wake-name accuracy still require an interactive meeting with consenting participants.

### Voice participation and audio routing

Use the **Speak when called** control after enabling meeting AI processing. The app plays only newly addressed replies, with each playback linked to the saved response and its speech revisions. Windows needs an installed English and German speech voice. Select an existing audio output device when supported by the browser. The microphone and shared-audio streams remain active during replies. Short time-bounded matches to the assistant's own playback are flagged as disputed possible echo, with the original captured wording preserved. Mixed speech and unmatched speech remain available.

For in-person meetings, choose speakers or a headset appropriate to the room. For online participants, share TurnCite's browser-tab audio using the conferencing application's sharing feature, or route it through a suitable existing audio output. Audio injection into a third-party call depends on that application's audio routing. Native full-system loopback can capture the assistant's playback as well as other speakers, so a separate output or headphones help isolate the microphone.

## Run locally

Use Windows, Python 3.12, FFmpeg on PATH and Chrome or Edge. In PowerShell, from a fresh clone, run

```powershell
py -3.12 -m venv .venv
$py = ".\.venv\Scripts\python.exe"
& $py -m pip install -r requirements.txt -r requirements-visual.txt
& $py -m uvicorn meeting_stack.app:create_app --factory --host 127.0.0.1 --port 8765
```

Open [the workspace](http://127.0.0.1:8765). For a model-free test, create a meeting, open **Meeting companion**, import a permitted VTT and search for a phrase. Stop the server with Ctrl+C before changing speech backends.

### Local speech and speaker diarization

Review the [Qwen3-ASR export](https://huggingface.co/mccma/sherpa-onnx-qwen3-asr-0.6B-q8-2026-12-11/tree/b1f0cd6f992d8ab43abac98980b0dcee7992e9a1) and [Nemotron export](https://huggingface.co/trishtan/nemotron-3-diarization-onnx/tree/363f3c09898d45cfe3adbded4bf3f09f9ed4383a) licenses and helper code first. The download fetches nine pinned assets, including a Python helper. The launcher checks SHA-256 before use. Keep the directory writable only by trusted users.

```powershell
& $py -m pip install numpy onnxruntime==1.32.0 sherpa-onnx==2.0.4
& $py -m meeting_stack.assets models --download
& $py -m scripts.local_meeting models --port 8766
```

Open [the speech workspace](http://127.0.0.1:8766). Confirm participant agreement, choose sources, record a short exchange and stop. Check the last words before closing. This experimental path processes eight-second windows plus context and inference time. It can miss short turns or repeat words at boundaries.

For the separate [WhisperLiveKit](https://github.com/QuentinFuxa/WhisperLiveKit) path, run `.\scripts\Setup-ASR.ps1` then `.\scripts\Start-MeetingStack.ps1 -Model base`. This uses a separate environment and downloads model weights. On an NVIDIA Windows system, `Setup-ASR.ps1 -Gpu` installs the isolated CUDA 12 and cuDNN 9 inference libraries. Automatic device selection checks those libraries before enabling GPU inference. Splitting microphone and shared sound alone does not identify speakers.

### Optional Persian refinement

For predominantly Persian recordings, the independently tested compact [Shenava Rizeh v1.5 ONNX](https://huggingface.co/Reza2kn/Shenava-Rizeh-v1.5-sherpa-onnx) model can run as a separate loopback speech process. Download its `encoder.int8.onnx`, `decoder.int8.onnx`, `joiner.int8.onnx` and `tokens.txt` from the linked model repository into a local directory. Review the upstream GPL license before obtaining the assets. The launcher checks the tested file hashes. Use a separate Python environment with `sherpa-onnx==2.0.4`, `numpy`, `fastapi`, `uvicorn` and `python-multipart` installed.

```powershell
python -m scripts.shenava_sidecar path-to-models
```

Allow the `localasr` provider in the applicable meeting and choose the verified model in **Record → Capture sources → Audio refinement** after a successful real speech probe. The corresponding configuration key is `localasr::shenava-rizeh-v1.5-int8`. For a real speech probe, run `python -m meeting_stack.cli probe --model localasr::shenava-rizeh-v1.5-int8 --capability stt --fixture permitted-persian.wav` using the same configuration and state as the running app. The service returns audio-window alternatives using bounded, low-energy chunk boundaries and anonymous speaker labels. The default multilingual path remains appropriate for code-switched input. See the [monolingual and code-switch benchmarks](BENCHMARKS.md).

### Optional MOSS speaker-attributed refinement

On a computer with sufficient RAM, install the upstream [OpenASR 0.2.4](https://github.com/QuintinShaw/openasr/releases/tag/v0.2.4) runtime and its `moss-transcribe-diarize:q8` pack. Start the upstream loopback service on `127.0.0.1:8014` using `openasr serve --addr 127.0.0.1:8014 --model moss-transcribe-diarize:q8`. Use an isolated OpenASR home without enrolled voice profiles when anonymous labels are required.

Allow the `openasr` provider in the applicable meeting and select the verified model in **Record → Capture sources → Audio refinement** after a real speech probe. Its configuration key is `openasr::moss-transcribe-diarize-q8`. To probe it, run `python -m meeting_stack.cli probe --model openasr::moss-transcribe-diarize-q8 --capability stt --fixture permitted-meeting.wav --timeout 90` with the app configuration and state. TurnCite retains native anonymous labels and point timestamps as approximate audio-backed alternatives. The model's mixed-channel overlap and Persian accuracy have not cleared the acceptance criteria. See [BENCHMARKS.md](BENCHMARKS.md).

### NVIDIA streaming preview on Windows x64

This separate option uses [NeMo-Speech.cpp v0.3.1](https://github.com/NVIDIA/NeMo-Speech.cpp/releases/tag/v0.3.1), [Nemotron 3.5 streaming ASR](https://huggingface.co/nvidia/nemotron-3.5-asr-streaming-0.6b) and [Nemotron 3 Diarization](https://huggingface.co/nvidia/Nemotron-3-Diarization). Review the upstream licenses before downloading. From the same PowerShell session after installing the base requirements, run

```powershell
& $py -m scripts.nemotron models/nvidia --download
& $py -m scripts.nemotron models/nvidia --port 8766
```

Open [the workspace](http://127.0.0.1:8766). The launcher checks the pinned archive and model hashes and runs one CPU speech server on a temporary loopback port. Stop with Ctrl+C. Each audio source gets its own streaming connection. Partial text is provisional. Final words carry timing, anonymous speaker labels where available and model revision. Eight possible labels do not imply eight people. Avoid this backend for Persian.

This is an experiment for supervised tests. The CPU can lag behind audio, the system can miss quiet voices and the current app cannot independently attend a call. Keep the primary recording when accuracy matters.

### Local language and vision models

Serve an installed model in Ollama on port 11434 or llama.cpp on port 8080. Replace `MODEL_ID` with its exact served name. Use `llamacpp` in place of `ollama` for that server. Append `--vision` only for an image-capable model.

```powershell
& $py -m meeting_stack.setup_local ollama MODEL_ID
```

Restart the workspace. Seven synthetic tasks check structured chat replies. Vision adds two generated images. Refresh qualification after 24 hours. Open **Meeting companion** and select **Ask recorder, skeptic & facilitator**. These are three sequential calls to one chat model. They cannot browse, send messages or run shell commands. Other tasks need separate qualification.

The public registry starts with loopback endpoints and no model selected. The hosted OpenAI-compatible chat adapter has simulated tests for authorization, redirects, failures and timeouts. No commercial endpoint is enabled or certified here. Check your local server's own network settings.

### Unified speech launcher

The existing speech backends share one entry point. Choose the supported backend explicitly and prepare its models using the corresponding instructions above.

```powershell
& $py -m meeting_stack.cli run --backend wlk --model base
& $py -m meeting_stack.cli run --backend nemo --models models/nvidia --port 8766
& $py -m meeting_stack.cli run --backend local-turns --models models --port 8766
```

For an already running, encoded WhisperLiveKit-compatible endpoint reached through an authenticated tunnel, use `--backend bridge --asr-url ws://127.0.0.1:8000/asr`. Local operator configuration may be supplied by setting `MEETING_CONFIG_DIR` to an ignored directory containing the model catalog, routes and runtime files. Private keys and recordings remain in ignored or external locations.

## Native Windows audio capture (experimental)

Native capture reuses the same two independent speech connections as the browser. Install [PyAudioWPatch](https://github.com/s0d3s/PyAudioWPatch) in the app environment, start a speech backend, create a consented meeting and copy its meeting ID. With the package installed, the capture-source menu offers native Windows audio for one-click Record and Stop without a browser share picker. The command below is also available for supervised capture and optional refinement.

```powershell
& $py -m pip install PyAudioWPatch==0.2.12.9
& $py -m scripts.native_capture --meeting MEETING_ID --port 8766 --consent-confirmed
```

Press Enter in the capture terminal to stop both input sources and wait for final transcript acknowledgments. Each lane maintains a 60-second in-memory PCM window. System audio can include notifications and other applications. A changed default device or audio overrun interrupts capture; restart after selecting the desired input. Physical WASAPI capture and live multilingual performance still need real-device testing.

Optional audio-backed refinement uses `--refinement-model PROVIDER::MODEL` with a configured, recently probed timestamped speech-to-text API approved for this meeting. Every settled 45-second window is sent for re-recognition while live speech continues. Returned timed alternatives and uniquely aligned draft corrections reference the original capture and transcript revisions; raw audio remains in memory. An unavailable or incompatible refinement endpoint leaves the live recording running. No refinement model is enabled by default.

## How does background research work?

Enter a query in the Copilot question field and choose Research. Local search uses SQLite evidence and owner-approved series memories. With public search enabled, only the typed query goes to the Crossref and GitHub APIs. Each branch writes a draft to meeting activity independently of speech processing. Retrieved titles and repository metadata are discovery leads; factual claims require review of primary sources. An operator may set `research_model` in the local runtime configuration to an approved, review-qualified model with a fresh probe. It synthesizes source leads into an explicitly cited draft and follow-up questions; retrieval continues to work independently when no model is configured. The integrated worker replaces the blocked Hermes subprocess; external Hermes, Codex and Claude can still connect through scoped MCP.

## Desktop awareness and temporal memory (optional sidecars)

TurnCite can consume the independent [Freefall MCP server](https://github.com/walidboulanouar/freefall) over authenticated loopback HTTP. Freefall's Windows client is a preview. Start its MCP endpoint at `127.0.0.1:8770`, configure its bearer token through `FREEFALL_MCP_TOKEN`, and run the following command against a consented meeting. The existing Windows OCR and frame-change gate process JPEGs locally. OCR observations can be retrieved by meeting research.

```powershell
& $py -m scripts.freefall_capture --meeting MEETING_ID --consent-confirmed
```

Stop with Ctrl+C. A separate explicit `--act` command can forward owner-supplied Freefall command lines through Freefall's own safety gate. Transcript or screen content does not trigger actions. Review Freefall's provider and consent settings independently.

For temporal memory, set `MEETING_GRAPHITI_URL` to a trusted [Graphiti MCP server](https://github.com/getzep/graphiti) on loopback. Configure its model and embedding provider explicitly before enabling it. An optional `MEETING_GRAPHITI_TOKEN` is read only from the environment. Closing a consented recurring meeting queues approved decisions, actions and resolved questions with current source revisions and an event timestamp. Research can retrieve temporal fact leads associated with still-eligible source episodes. SQLite remains the source of truth. Graphiti is a separate data store with its own retention controls; use a private deployment. Queue acknowledgements do not certify graph ingestion. Both sidecars need live integration validation before relying on them.

## Speech benchmarks

We used the full [MIT OpenCourseWare brainstorming workshop](https://ocw.mit.edu/courses/res-3-003-learn-to-build-your-own-videogame-with-the-unity-game-engine-and-microsoft-kinect-january-iap-2017/resources/collaboration-ideation-and-brainstorming/) as a development recording. Recognition ran **without captions**. The scorer used the publisher's English WebVTT afterward. Lower word error rate (WER) is better.

| Experiment | Duration | WER |
| --- | --- | ---: |
| Earlier best preprocessing on the short excerpt | 45 s | 66.7% |
| Timed large-v3 on a later WebRTC excerpt | 45 s | 23.3% |
| Single large-v3 offline pass with level adjustment | 28 min 49 s | 19.99% |
| Five offline passes aligned by word edits | 28 min 49 s | 19.40% |
| NVIDIA CPU streaming CLI, Nemotron 3.5 + Nemotron 3 Diarization | 28 min 49 s | 28.32% |
| Windows CPU WebSocket replay, Qwen3-ASR + Nemotron | 28 min 49 s | 35.45% |
| Five offline passes plus Windows transcript | 28 min 49 s | **19.10%** |
| [Pandemonium](https://github.com/BUTSpeechFIT/Pandemonium) joint transcription and diarization, best of four settings | 28 min 49 s | 35.69% |


NVIDIA processed the full WebM audio converted to mono 16 kHz PCM in 1,778 seconds on a shared eight-thread Windows CPU. It made 343 substitutions, 289 deletions and 409 insertions. The live app separately flushed a 47-second sample with 13 partial updates but missed the audience proposal. The AMI ES2004a mixed-headset trial timed out after 40 minutes. No AMI WER, speaker accuracy or overlap result is available. See [reproduction steps](CONTRIBUTING.md#reproduce-the-streaming-comparison).

The Windows replay flushed 217 windows in 1,356 seconds and stored 403 turns. It recovered the head-controlled game proposal but missed the following phrase. It made 355 substitutions, 121 deletions and 827 insertions. The run used one system lane on a development build before the storage optimization.

The six-pass offline vote made 184 substitutions, 160 deletions and 358 insertions across 3,676 reference words. We excluded 32 whole reference cues marked inaudible, which can count audible output as insertions. Five passes share a model. These results are specific to one recording and do not establish live latency or a sub-15% result.

In a separate controlled mixture the detector flagged 34 of 76 overlapping frames at the default threshold. In an offline note experiment, 53 of 61 candidate notes had one exact text match. A match proves that words occur in the transcript. It cannot prove a decision, interpretation or complete idea coverage. See [earlier transport evidence](REPLAY_EVIDENCE.json).

### Measure your own recording

Use a permitted WebM with Opus audio. The [replay command](scripts/replay_local.py) runs the app WebSocket and SQLite store in a temporary workspace. It prints aggregate counts and optional English WER. It feeds audio as fast as possible, so elapsed time measures throughput. Omit `--reference` for a capture-only check.

```powershell
& $py -m pip install "jiwer>=4,<5"
& $py -m scripts.replay_local work/sample.webm models --reference work/reference.vtt
```

### Compare offline transcripts

The [optional consensus tool](scripts/consensus.py) uses RapidFuzz word alignment. Put the best full English transcript first. Supply three to nine ASR passes from the same recording as local JSON files with a `text` field. The first transcript sets the positions and wins tied votes when among the leaders. The output drops punctuation and timestamps, may retain repetitions and cannot fill gaps absent from the anchor. It never rewrites the meeting.

To save sensitive text locally, explicitly append `--save-pass work/third.json` to the replay command above. Keep these files private. For three independently obtained passes, run

```powershell
& $py -m pip install "rapidfuzz>=3,<4"
& $py -m scripts.consensus work/vote-1800-0.json work/first.json work/second.json work/third.json
& $py -m scripts.score_session work/reference.vtt work/vote 1800
```

This scoring example expects a single recording up to 1,800 seconds. The reference is used only by the last command.

## TurnCite, Meetily, Granola, Vexa and Call.md

These tools address different workflows. This comparison describes their documented focus rather than claiming parity or ranking transcription accuracy across incompatible tests.

| Project | Documented focus |
|---|---|
| [TurnCite](https://github.com/alinik24/turncite) | Local-first Windows developer preview with revision-linked meeting evidence, independent audio lanes, explicit research and optional MCP sidecars. |
| [Meetily](https://meetily.ai/open-source) | On-device meeting transcription and AI note-taking. |
| [Granola](https://www.granola.ai/ai-meeting-assistant) | AI notepad combining user-written notes and captured meeting audio without a joining bot. |
| [Vexa](https://github.com/Vexa-ai/vexa) | Hosted or self-hosted meeting-bot API with call joining, real-time transcripts and MCP. |
| [Call.md](https://github.com/video-db/call.md) | Desktop meeting agent workflows with separate audio channels, real-time VideoDB transcription and live assistance. |

## How do Codex, Claude Code and Hermes connect through MCP?

TurnCite exposes a local MCP server that reads a selected meeting and its explicitly shared documents, searches speech and creates reviewable proposals. First enable agent access in the meeting. Use your actual Python interpreter, repository path, private state directory and meeting ID in the host's MCP server configuration.

```json
{
  "mcpServers": {
    "turncite": {
      "command": "C:/path/to/turncite/.venv/Scripts/python.exe",
      "args": ["C:/path/to/turncite/scripts/meeting_mcp.py", "--state-dir", "C:/path/to/private/state", "--meeting", "MEETING_ID"]
    }
  }
}
```

See the [tool implementation](scripts/meeting_mcp.py). Agents use their own configured model and tools. The workspace produces drafts for owner review.

## How does multilingual speaker diarization work?

The optional NVIDIA and Qwen3-ASR/Sortformer routes emit capture-relative, anonymous speaker labels. Their measured English WER and known failure cases are in [BENCHMARKS.md](BENCHMARKS.md). English, German and Persian code-switched acceptance is still open; the NVIDIA route should be avoided for Persian.

## How the parts fit

Browser MediaRecorder → per-source WebSocket → FFmpeg → [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) and Sortformer → timestamped SQLite turns → search, review and scoped MCP access.

[Freefall](https://github.com/walidboulanouar/freefall/tree/67d375713405aab12cea4bc5eadab121d822af71) supplies frame change detection, downscaling, JPEG encoding, frame types and image-message formatting (tracked in `meeting_stack/freefall/UPSTREAM.json` and kept in sync via `scripts/sync_freefall.py` and `.github/workflows/sync-freefall.yml`). Its [MIT notice](meeting_stack/freefall/LICENSE) accompanies the source. TurnCite handles device selection, evidence and review. The optional independent Freefall MCP connector handles explicit desk commands through its own safety gate. Icons come from [Lucide](static/vendor/lucide/LICENSE).

[Contributors](CONTRIBUTING.md) can start with one reproducible missed turn, an overlap fixture or a failing model contract. [Open a minimal issue](https://github.com/alinik24/turncite/issues) with a permitted recording or synthetic test case. Star the repository to follow the experiments. Keep raw meetings and credentials private.
