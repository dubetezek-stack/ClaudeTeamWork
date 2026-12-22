// Voice helper for Claude Teamwork: turns speech into text and writes it to
// status.json in the session folder. The server (src/server/voice.ts) controls
// it through files in that folder: "alive", "stop" and "cancel".
import AppKit
import AVFoundation
import Speech

let maxSeconds: TimeInterval = 10 * 60
let aliveSeconds: TimeInterval = 15
let finalResultSeconds: TimeInterval = 2

// MARK: - Transcript

/// Text of one recognition request. After a pause, some macOS versions start
/// the partial text again from zero without a final result, so the text from
/// before the pause is kept in `parts`.
struct Transcript {
    private var parts: [String] = []
    private var partial = ""
    private var utteranceEnded = false

    var text: String { (parts + [partial]).filter { !$0.isEmpty }.joined(separator: " ") }

    mutating func update(_ incoming: String, endsUtterance: Bool) {
        let new = Self.words(incoming)
        if !new.isEmpty {
            let old = Self.words(partial)
            if let first = parts.first, Self.repeats(Self.words(first), all: Self.words(text), in: new) {
                parts = [] // the recognizer sent the whole text again
            } else if startsOver(old: old, new: new) {
                parts.append(partial)
            }
            partial = incoming
            utteranceEnded = false
        }
        if endsUtterance { utteranceEnded = true }
    }

    private func startsOver(old: [String], new: [String]) -> Bool {
        let muchShorter = new.count * 2 < old.count
        if utteranceEnded {
            return !old.isEmpty && (muchShorter || Self.commonStart(old, new) == 0)
        }
        return old.count >= 4 && muchShorter
    }

    private static func repeats(_ first: [String], all: [String], in new: [String]) -> Bool {
        new.count * 10 >= all.count * 7 && commonStart(first, new) >= min(3, first.count)
    }

    private static func commonStart(_ a: [String], _ b: [String]) -> Int {
        zip(a, b).prefix { $0 == $1 }.count
    }

    private static func words(_ text: String) -> [String] {
        text.lowercased().components(separatedBy: CharacterSet.alphanumerics.inverted).filter { !$0.isEmpty }
    }
}

// MARK: - Session folder

struct Status: Codable, Equatable {
    var state: String
    var text: String
    var error: String?
}

final class SessionFolder {
    private let url: URL
    private var last: Status?
    private var lastWrite = Date.distantPast

    init(path: String) { url = URL(fileURLWithPath: path, isDirectory: true) }

    func has(_ name: String) -> Bool {
        FileManager.default.fileExists(atPath: url.appendingPathComponent(name).path)
    }

    var exists: Bool { FileManager.default.fileExists(atPath: url.path) }

    var serverIsGone: Bool {
        let path = url.appendingPathComponent("alive").path
        let attributes = try? FileManager.default.attributesOfItem(atPath: path)
        guard let touched = attributes?[.modificationDate] as? Date else { return true }
        return Date().timeIntervalSince(touched) > aliveSeconds
    }

    /// Also rewrites an unchanged status every 2 s, which tells the server
    /// that the helper is still running.
    func write(_ status: Status) {
        if status == last && Date().timeIntervalSince(lastWrite) < 2 { return }
        do {
            let data = try JSONEncoder().encode(status)
            try data.write(to: url.appendingPathComponent("status.json"), options: .atomic)
            last = status
            lastWrite = Date()
        } catch {
            // Without the folder nobody can stop the microphone.
            exit(1)
        }
    }

    /// Nobody is left to remove the text. Deletes only the known files.
    func remove() {
        for name in ["status.json", "alive", "stop", "cancel"] {
            unlink(url.appendingPathComponent(name).path)
        }
        rmdir(url.path)
    }
}

// MARK: - Language

func chooseLocale(_ requested: String?) -> Locale? {
    let supported = SFSpeechRecognizer.supportedLocales().sorted { $0.identifier < $1.identifier }
    let usual = ["en": "US", "pt": "BR", "es": "ES", "fr": "FR", "de": "DE", "zh": "CN"]
    for name in requested.map({ [$0] }) ?? Locale.preferredLanguages {
        let wanted = Locale(identifier: name)
        guard let language = wanted.languageCode else { continue }
        let same = supported.filter { $0.languageCode == language }
        for region in [wanted.regionCode, usual[language]] where region != nil {
            if let match = same.first(where: { $0.regionCode == region }) { return match }
        }
        if let match = same.first { return match }
    }
    return nil
}

// MARK: - Dictation

/// One recognition request. Long dictation uses several, one after the other.
final class Segment {
    let request = SFSpeechAudioBufferRecognitionRequest()
    let started = Date()
    var task: SFSpeechRecognitionTask?
    var transcript = Transcript()
    var ended = false
}

final class Dictation {
    private let folder: SessionFolder
    private let language: String?
    private var state = "starting"
    private var since = Date()
    private var stopping = false
    private var recognizer: SFSpeechRecognizer?
    private var engine: AVAudioEngine?
    private var observer: NSObjectProtocol?
    private var segments: [Segment] = []
    private var quickFailures = 0
    private var timer: Timer?

    // Shared with the audio thread.
    private let lock = NSLock()
    private var current: Segment?
    private var waiting: [AVAudioPCMBuffer] = []

    init(folder: SessionFolder, language: String?) {
        self.folder = folder
        self.language = language
    }

    private var text: String {
        segments.map { $0.transcript.text }.filter { !$0.isEmpty }.joined(separator: " ")
    }

    func start() {
        folder.write(Status(state: state, text: ""))
        timer = Timer.scheduledTimer(withTimeInterval: 0.2, repeats: true) { [weak self] _ in self?.tick() }
        askForMicrophone()
    }

    private func tick() {
        if stopping { return }
        if folder.has("stop") || Date().timeIntervalSince(since) > maxSeconds { return stop() }
        folder.write(Status(state: state, text: text))
    }

    // MARK: Permissions

    private func askForMicrophone() {
        AVCaptureDevice.requestAccess(for: .audio) { allowed in
            DispatchQueue.main.async {
                if allowed { return self.askForSpeech() }
                self.fail("The microphone is not allowed. Turn on Claude Teamwork Voice in System Settings > Privacy & Security > Microphone, then try again.")
            }
        }
    }

    private func askForSpeech() {
        SFSpeechRecognizer.requestAuthorization { status in
            DispatchQueue.main.async {
                switch status {
                case .authorized: self.prepare()
                case .restricted: self.fail("Speech recognition is restricted on this Mac, for example by Screen Time or by your organization.")
                default: self.fail("Speech recognition is not allowed. Turn on Claude Teamwork Voice in System Settings > Privacy & Security > Speech Recognition, then try again.")
                }
            }
        }
    }

    // MARK: Recording

    private func prepare() {
        if stopping { return }
        guard let locale = chooseLocale(language), let recognizer = SFSpeechRecognizer(locale: locale) else {
            return fail("macOS has no speech recognition for your language.")
        }
        self.recognizer = recognizer
        begin(attemptsLeft: 10)
    }

    private func begin(attemptsLeft: Int) {
        if stopping { return }
        guard let recognizer = recognizer, recognizer.isAvailable else {
            if attemptsLeft == 0 {
                return fail("Speech recognition is not available right now. Check your internet connection and that Dictation is on in System Settings > Keyboard.")
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { self.begin(attemptsLeft: attemptsLeft - 1) }
            return
        }
        guard startAudio() else { return }
        startSegment()
        since = Date()
        state = "listening"
        folder.write(Status(state: state, text: text))
    }

    private func startAudio() -> Bool {
        guard AVCaptureDevice.default(for: .audio) != nil else {
            fail("No microphone was found. Connect one or choose it in System Settings > Sound > Input.")
            return false
        }
        let engine = AVAudioEngine()
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else {
            fail("The microphone gives no sound. Choose another one in System Settings > Sound > Input.")
            return false
        }
        input.installTap(onBus: 0, bufferSize: 4096, format: format) { [weak self] buffer, _ in
            self?.receive(buffer)
        }
        self.engine = engine
        observer = NotificationCenter.default.addObserver(
            forName: .AVAudioEngineConfigurationChange, object: engine, queue: .main
        ) { [weak self, weak engine] _ in
            // A headset was connected or removed. Wait for the new device to settle.
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) {
                guard let self = self, let engine = engine, engine === self.engine, !engine.isRunning else { return }
                self.changeDevice()
            }
        }
        do {
            engine.prepare()
            try engine.start()
            return true
        } catch {
            fail("The microphone could not start: \(error.localizedDescription)")
            return false
        }
    }

    private func stopAudio() {
        if let observer = observer { NotificationCenter.default.removeObserver(observer) }
        observer = nil
        engine?.inputNode.removeTap(onBus: 0)
        engine?.stop()
        engine = nil
    }

    /// The new device may use another audio format, so it gets a new request.
    private func changeDevice() {
        if stopping { return }
        stopAudio()
        takeCurrent()?.request.endAudio()
        if startAudio() { startSegment() }
    }

    /// Runs on the audio thread. Between two requests the audio waits.
    private func receive(_ buffer: AVAudioPCMBuffer) {
        lock.lock()
        defer { lock.unlock() }
        if let current = current {
            current.request.append(buffer)
        } else if waiting.count < 200 {
            waiting.append(buffer)
        }
    }

    @discardableResult
    private func takeCurrent() -> Segment? {
        lock.lock()
        defer { lock.unlock() }
        let segment = current
        current = nil
        return segment
    }

    // MARK: Recognition

    private func startSegment() {
        guard let recognizer = recognizer else { return }
        let segment = Segment()
        segment.request.shouldReportPartialResults = true
        segment.request.taskHint = .dictation
        segment.request.requiresOnDeviceRecognition = recognizer.supportsOnDeviceRecognition
        if #available(macOS 13, *) { segment.request.addsPunctuation = true }
        segments.append(segment)
        segment.task = recognizer.recognitionTask(with: segment.request) { [weak self] result, error in
            DispatchQueue.main.async { self?.handle(segment, result, error) }
        }
        lock.lock()
        waiting.forEach(segment.request.append)
        waiting = []
        current = segment
        lock.unlock()
    }

    private func handle(_ segment: Segment, _ result: SFSpeechRecognitionResult?, _ error: Error?) {
        if segment.ended { return }
        if let result = result {
            segment.transcript.update(
                result.bestTranscription.formattedString,
                endsUtterance: result.speechRecognitionMetadata != nil
            )
        }
        guard error != nil || result?.isFinal == true else { return }
        segment.ended = true
        segment.task = nil

        if stopping { return finishIfReady() }
        lock.lock()
        let wasCurrent = current === segment
        if wasCurrent { current = nil }
        lock.unlock()
        if !wasCurrent { return }

        // The recognition ended by itself (time limit or pause): go on with a new one.
        if let error = error as NSError? {
            if error.domain == "kLSRErrorDomain" && error.code == 201 {
                return fail("Dictation is off. Turn it on in System Settings > Keyboard > Dictation, then try again.")
            }
            let quick = segment.transcript.text.isEmpty && Date().timeIntervalSince(segment.started) < 1.5
            quickFailures = quick ? quickFailures + 1 : 0
            if quickFailures >= 4 {
                return fail("Speech recognition stopped: \(error.localizedDescription)")
            }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + (error == nil ? 0 : 0.3)) {
            self.lock.lock()
            let replaced = self.current != nil
            self.lock.unlock()
            if !self.stopping && !replaced { self.startSegment() }
        }
    }

    // MARK: End

    private func stop() {
        stopping = true
        stopAudio()
        // Audio that was still waiting for a request is recognized too.
        lock.lock()
        let hasWaiting = current == nil && !waiting.isEmpty
        lock.unlock()
        if hasWaiting { startSegment() }
        takeCurrent()?.request.endAudio()
        DispatchQueue.main.asyncAfter(deadline: .now() + finalResultSeconds) { self.end("done") }
        finishIfReady()
    }

    private func finishIfReady() {
        if segments.allSatisfy({ $0.ended }) { end("done") }
    }

    private func fail(_ message: String) {
        if stopping { return }
        stopping = true
        stopAudio()
        end("error", message)
    }

    private func end(_ state: String, _ error: String? = nil) -> Never {
        folder.write(Status(state: state, text: text, error: error))
        exit(0)
    }
}

// MARK: - Start

func argument(_ name: String) -> String? {
    let arguments = CommandLine.arguments
    guard let index = arguments.firstIndex(of: name), index + 1 < arguments.count else { return nil }
    return arguments[index + 1]
}

guard let path = argument("--dir") else { exit(2) }
let folder = SessionFolder(path: path)
if !folder.exists || folder.has("cancel") { exit(0) }

// Keeps macOS from slowing down the timers of this background app.
let activity = ProcessInfo.processInfo.beginActivity(
    options: .userInitiatedAllowingIdleSystemSleep, reason: "Dictation"
)

// Runs outside the main thread, so it ends the app even if the audio system hangs.
let guardTimer = DispatchSource.makeTimerSource(queue: DispatchQueue(label: "guard"))
guardTimer.schedule(deadline: .now(), repeating: 0.2)
guardTimer.setEventHandler { [folder] in
    if !folder.exists || folder.has("cancel") { exit(0) }
    if folder.serverIsGone {
        folder.remove()
        exit(0)
    }
}
guardTimer.resume()

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let dictation = Dictation(folder: folder, language: argument("--lang"))
DispatchQueue.main.async { dictation.start() }
app.run()
