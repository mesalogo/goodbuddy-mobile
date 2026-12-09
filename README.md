# GoodBuddy Mobile

Mobile client for the GoodBuddy ecosystem. The current application is an engineering probe, not a production release.

## Run the integration checks

Use Node 22.23.1 (see .nvmrc) and npm. Expo SDK 57, React Native 0.86, TypeScript, Zod and Expo SQLite are locked in package-lock.json.

```sh
npm ci
npm run typecheck
npm test
npx expo install --check
npx expo export --platform android
```

The direct text chat writes each visible delta to local SQLite, records normal/abnormal termination and reloads history from the selected conversation. Local conversations can be created, renamed and selected. Saved model connection envelopes use Expo SecureStore; API keys require HTTPS. An explicit OpenAI-compatible model catalog check uses GET /models without sending chat history or invoking generation. Completed answers support read-only native Markdown formatting (headings, emphasis, lists, quotes, tables and code); raw source remains selectable. Streaming and incomplete answers use plain text. HTML, link navigation and remote image loads are not executed by this renderer. Math and Mermaid remain source text. No automatic retry, knowledge indexing, cross-device sync or remote task ownership is implied.

## Mobile workspace navigation

The normal workspace now opens the selected local conversation. Chats, Chat, Materials and Models are separate views backed by the same foreground state and database owner; changing views does not close storage or resend a request. Creating or choosing a different conversation returns to Chat, with its own unsent in-process draft and cleared material selection. The chat view keeps model destination, material count, history scope and the composer below a scrollable transcript. The scope details are expandable. Keyboard avoidance and native safe-area insets protect the composer. At 760 dp the navigation moves to a left rail; this is a responsive layout, not yet a separately validated tablet product. Diagnostics retains the earlier engineering and remote fixture controls, separate from ordinary chat. No production remote execution, organization mode, new database schema, or knowledge index is introduced by the navigation change.

## Local projects

Projects organize conversations by a user-defined name and purpose. They retain the Desktop concepts of optional conversation project membership and active/archived lifecycle, without requiring a desktop root path or execution space. Chats can remain independent, be created within a project, or be moved or detached explicitly. Archiving keeps existing conversations available but disallows new membership; restoring reopens membership. The project list shows conversation counts from SQLite. Existing conversations migrate with no project assignment. Materials and saved answers remain owned by their original conversation when its project changes; neither other conversations' histories nor the project description are automatically transmitted to a model. No project deletion, shared project storage, project-level retrieval, remote execution or task/organization modes are introduced.

## Android incoming shares

The Android build registers a single-item SEND target for plain text, images, PDF, binary and the three OOXML document MIME types. Incoming text/link content is preserved verbatim (64,000 UTF-8 bytes) without URL resolution. A file share shows the sender-declared MIME before saving; actual filename and size are obtained after explicit save. Users choose a conversation and save a verified local material or discard the share. The share receiver only saves files; explicit image input is handled by the model request path below. Document parsing remains unimplemented.

The Android-only local Expo module uses the installed Expo Sharing 57.0.27 intent owner (version pinned to match its AAR). It never calls the generic resolver, which may fetch URLs or copy unbounded input. Snapshot and compare-and-clear run on the main queue; each native intent has its own token. On explicit save only, the module reads that intent's external content URI, requiring a read grant and rejecting our own providers; arbitrary paths and remote URLs cannot be passed to the file reader. Declared oversize is rejected before opening the stream, and streaming reads stop at 8 MiB plus one byte even if metadata is absent or false. The bounded bytes are passed to the existing SQLite/material-file store for write/readback verification. There is no independent timeout for a slow or stalled external content provider, and the provider may obtain content through its own network connection. A pending share is transient/latest-intent state, not a durable inbox; it may be replaced or lost on process death. No automatic model request, URL fetch, upload or knowledge indexing is initiated by this path. Multiple-item sharing and iOS share extensions are not enabled.

For native regression testing, `scripts/android-share-fixture/build.sh` builds a disposable synthetic ContentProvider sender using the Android SDK and JDK. Use a dedicated emulator, never install this fixture on a customer's device. Its image, declared-large and large modes grant one external content URI to the test app; the large mode omits size metadata to exercise the stream bound. A shell-generated intent using a new ungranted provider URI exercises refusal. No customer files or production credentials are involved.

## Local materials and saved answers

A conversation can own imported local files, text or link notes, and independent Markdown copies of completed answers. Files live under the application's document directory; SQLite records the conversation, filename, MIME, size, SHA-256 and (for answers) source turn. A file becomes ready only after write/readback verification. Incomplete writes and removals are recovered on reopen. File copies can be previewed as small UTF-8 text, shared through the native share sheet, or explicitly removed without deleting the original source or conversation. The current per-file limit is 8 MiB. Filenames are sanitized for local storage. Notes containing URLs do not fetch their contents. Files are never automatically selected or synchronized; OS backup policy may apply. Users can select up to eight verified materials for one explicit model request: UTF-8 text (64,000 total source bytes) and up to four PNG/JPEG images (4 MiB combined raw bytes). The request stores a preparation manifest (source ID, filename, MIME, size, SHA-256, destination origin, model and history choice) together with the turn, not duplicate raw file contents or credentials. The manifest records intended input, not proof of delivery. File content is not automatically reattached to later turns; earlier messages and answers may still quote it. The history switch allows current-message-only requests. For selected materials, HTTPS is required except loopback test connections without URL query parameters. Image inputs use the OpenAI-compatible Chat Completions user message with inline base64 image_url parts and source labels; only the current message may contain image parts. The adapter requires a vision-capable provider/model; catalog access does not establish image support. Saved bytes are checked for matching MIME and PNG chunk CRC/boundaries or JPEG marker/scan boundaries. This is structural validation, not complete pixel decoding. Original bytes and metadata (including potential location metadata) are sent; no resize, metadata removal, image hosting or automatic retry. Other binary input, document extraction and automatic retrieval remain unimplemented. Share sheet invocation does not prove delivery to an external app. This is local material management, not a knowledge index or full document editor.

## Android camera materials

On Android, Materials > Take photo explicitly requests camera permission and opens the system still-photo camera. Confirming a photo returns a single private camera-cache image; the SDK requests quality 0.7 compression, which does not guarantee a size or remove EXIF metadata. GoodBuddy accepts only a structurally validated PNG/JPEG at most 4 MiB, saves the returned bytes under a new Photo filename in the initiating conversation, and verifies the saved file using the same material store as imports. Cancel or permission denial does not create a material. The saved image can be previewed or explicitly selected for a later model request; it is not automatically selected, transmitted, or added to a gallery by GoodBuddy. The camera application's own behavior is outside GoodBuddy's control. The feature requests no microphone or photo-library permission; Android legacy broad storage permissions are blocked. Normal document import uses the system picker and incoming shares use explicit URI grants.

The image-picker cache is exclusive to this feature. The adapter only accepts UUID-named PNG/JPEG files inside that private cache and attempts to clear such temporary files after the capture operation, including cancellation or failure. If the activity/process is interrupted, an unowned pending result is not automatically imported into a different conversation; a later explicit capture discards it and clears generated cache images before taking a new photo. OS cache handling and abnormal termination can leave temporary copies until cleanup. There is no guaranteed native maximum on raw capture dimensions or compression memory. Captured bytes and any retained metadata can be sent to a configured vision model only with explicit material selection. Android first; iOS camera UI and physical camera acceptance require separate validation.

## Android voice materials

Materials > Record voice note requests Android microphone permission only after an explicit action. The first grant does not start capture; tap Record voice note again after the permission dialog closes. The local Android module records mono AAC in an M4A container using the platform MediaRecorder (16 kHz, 64 kbps requested). Stop and save checks native audio metadata/duration and the bounded private recording file, validates top-level MP4 box boundaries, and saves the returned bytes to the initiating conversation via the existing verified local material store. The recording has a native duration limit of 120 seconds and file-size limit of 2 MiB; reaching either limit discards the unfinished capture rather than implicitly saving it. A native error, activity pause, explicit discard, or destruction stops/releases the recorder; it never resumes automatically. Temporary files are scoped to the module's private cache, cleared on successful/discarded capture and before the next recording. Abnormal process death or file deletion failure can leave temporary cache copies. No background recording or foreground service, gallery permission, upload, automatic transcription, or automatic model input. Keep the screen/app foreground while recording and obtain consent from anyone whose voice is recorded.

Play saved voice note verifies the local material bytes, checks the native audio track and duration again, and plays only a private saved M4A file via MediaPlayer. Playback stops on app background, navigation, another material action, or Stop playback; no automatic resume or remote URL is used. Voice notes can be shared via the existing native share sheet. Audio is intentionally not selectable as chat input yet. A later explicit transcription capability must preserve original audio provenance and distinguish transcript text from the recording; no assumption that the configured chat model supports audio. Android only; real microphone capture, other codecs, interrupted lifecycle behavior on different devices, and iOS require separate validation.

## Explicit voice transcription

For a saved audio/mp4 material of at most 2 MiB, Transcribe saved audio opens a separate session-only endpoint/model/credential form. The user reviews the actual destination, source filename and byte count before explicitly sending. The adapter uses the OpenAI-compatible POST /audio/transcriptions multipart contract (file, model, response_format=json), not the configured chat endpoint or credential. No provider or paid service is chosen by default. HTTPS is required except credential-free loopback fixtures in development. No redirects, cookies, chat history, original filename, or other material are sent; the server receives the audio bytes and chosen model, and optional bearer credential. Provider retention and charges may apply. A 60-second foreground request timeout/cancel is requested; cancellation cannot retract audio already sent.

The response must be bounded UTF-8 JSON with nonempty text. The app saves a separate verified text material (up to 64000 bytes including provenance), with original material ID/name/hash/size, explicit endpoint, model, timestamp, and unreviewed status. No secret belongs in the endpoint URL or model name; the endpoint/model are recorded with the result. The original audio is unchanged; failure does not create a ready transcript. The original transcript text is preserved, not silently summarized or corrected. Review against the original audio before relying on it. The transcript is not auto-selected or sent to chat; later chat input follows the existing explicit text-material mechanism. Provider compatibility, transcription quality and real speech understanding require separate validation.

## Local matters

Chats > Matters creates an independent local identity with a title and initial intent. Link the current conversation explicitly; multiple conversations can belong to one matter and a conversation may be linked to multiple matters without changing project membership. From a linked conversation, append an understanding, question, decision, action or result as a dated record. These are recorded statements, not automatic execution or verified task outcomes. An optional selected material is verified in its owning conversation at save, with ID/name/hash retained. Check source verifies the referenced file's integrity again, distinguishing missing and mismatch; it does not establish the truth of the entry. The chronological record survives reopening and linked chats can be opened directly. No implicit model context, cross-chat copying, automatic status transition, synchronization, deletion or editing of past entries is provided. Initial intent is retained; subsequent changes of understanding or decisions are new entries. This is a minimal local working record, not a scheduler or agent orchestration system.

### Explicit matter context

In a linked conversation, choose up to 12 individual history entries from a matter, optionally choosing the text of each referenced source separately. Save context snapshot creates a new verified local text material (maximum 64000 bytes), including the matter title, initial intent, selected records in chronological order, original entry/conversation IDs and reference IDs/names/hashes. Included source text is read and hash-checked in its original owning conversation; unreadable, changed, missing, non-text or oversized selected sources cause the save to fail. Unselected source content and unselected entries are not copied. No audio, images or other chat messages are imported. References alone do not prove source integrity or the truth of the record.

Review the resulting snapshot in Materials and explicitly select it for a later chat request. Creating it clears current material selection and turns off prior chat history; it sends nothing. The existing request manifest records the snapshot ID/hash and the usual material limits apply. A snapshot is a historical copy, not a live matter link: later source changes or deletion do not change the copy. Delete the snapshot independently if no longer needed. No automatic model invocation, execution or interpretation of matter records as instructions.

## Local text revisions

Create revision verifies an existing text material (including a transcript or saved answer) and opens an editable copy. Enter changed text and a reason; Save revision creates a separate bounded UTF-8 text file with a read-only generated provenance header (direct source ID, name, SHA-256, size, reason and time). The existing file is unchanged. The editable copy of a previous app-owned revision excludes its generated header; imported and earlier generated text is treated as full source content, not automatically interpreted as trusted provenance. The draft is session-only and is discarded when leaving Materials or changing/reopening the conversation. Nothing is automatically sent to a model.

SQLite stores the revision's direct source ID and hash in the same staged/ready material row. Older stores acquire nullable columns without rewriting files. Check direct source verifies the revision and reads its direct source in the same conversation, comparing the recorded hash and showing the actual text. Removal is non-cascading: the revision keeps its recorded source relationship, with missing or mismatch status on a subsequent check. Revisions remain separate selectable/exportable text materials; no automatic replacement, review approval, transitive lineage verification or fact checking is implied.

## Explicit web reading

Save a single HTTPS URL as a text material, preview it, and choose Read web page. The confirmed source file is verified again before the foreground request. The device directly requests the URL using Expo fetch with credentials omitted and redirect mode error; no model credentials, browser execution, image/script requests, automatic retrieval or proxy service are involved. Loopback HTTP is allowed only in development mode for local fixtures. Query parameters are retained in the URL and saved provenance, while fragments are omitted; do not use credential-bearing links. The website sees the request.

The reader accepts UTF-8 HTML/plain text responses and rejects non-successful, unsupported or oversized responses. The application checks the declared length and streamed response bytes against 512 KiB and sets a 15-second abort timer. Pinned htmlparser2 10.0.0 extracts static text, preferring main/article and skipping common navigation, script/style and explicitly hidden elements. This is a heuristic projection, not browser rendering or guaranteed complete article extraction. The derived UTF-8 material includes source URL, read time, source material ID and SHA-256 (hash of the URL material, not the remote page), page title, response byte count and method. It is independently saved and verified; total material size is at most 64,000 bytes with an explicit truncation marker when necessary. A failed read does not create a derived material. Users can select the saved web text for a later explicit model request and export the answer through existing material functions. No automatic transmission to a model or knowledge indexing is introduced.

## Android development APK

Verified on macOS ARM64 with Expo 57.0.34, Gradle 9.3.1, Temurin JDK 17.0.21.1+2, Android platform 36, Build Tools 35.0.0 and 36.0.0, NDK 27.1.12297006 (r27b), CMake 3.22.1. JDK 25 causes an Android Gradle Plugin Prefab native-access warning to be treated as an exception; use JDK 17 for this probe without changing your global Java configuration.

Install the required SDK components using the Android SDK Manager. Set environment paths to your installations, then run:

```sh
export ANDROID_HOME=/path/to/android-sdk
export JAVA_HOME=/path/to/jdk17
npm ci
bash scripts/build-android-probe.sh
```

The script checks the exact SDK components, creates native sources only if absent, builds ARM64 debug APK, verifies its signature and prints its SHA-256. It does not install SDKs, alter your default JDK, publish or install the APK. An existing generated Android directory is preserved; regenerate explicitly if native configuration changes. This debug development client requires Metro to load the application JavaScript.

For device testing, use a dedicated test device or emulator and the local deterministic fixture:

```sh
npm run mock:model
# In a separate terminal, with the test device connected:
adb reverse tcp:8788 tcp:8788
```

In the probe set the model base URL to http://127.0.0.1:8788/v1, leave the key empty, send a message, reopen chat storage and send a follow-up. The fixture is not a live model. It reports the number of messages received; no external account is needed. The remote transcript probe separately uses a mock Agent (npm run mock:agent, default loopback port 8787). It does not prove a production Desktop/ShareServer transport. Only use synthetic data with these fixtures.

## Evidence boundary

The integration uses an isolated snapshot of the existing SDK57 probe and the already landed portable/direct-chat modules. Type checking, host tests (including actual HTTP and disk-backed SQLite reopen/reuse), dependency check, Android prebuild and Hermes bundle export have been exercised. ARM64 native debug APK build and signature verification have also succeeded. Dedicated Android emulator installation, standalone startup, local conversation and profile persistence, and mock HTTP model catalog and formatted response behavior have been observed. Physical-device acceptance, real provider compatibility, iOS runtime and production remote protocol compatibility still need separate verification. No production identifier, distribution account or signing setup is established by the probe. The temporary Android application ID is for development only.

Related project: [GoodBuddy Desktop](https://github.com/mesalogo/goodbuddy).
