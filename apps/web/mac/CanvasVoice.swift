import AppKit
import AVFoundation
import Speech
import WebKit

// The microphone never feeds a web view or a file. Only the active session can
// finish a turn. A cancelled permission prompt cannot start a later recording.
@MainActor final class CanvasVoice: NSObject, WKScriptMessageHandlerWithReply, AVSpeechSynthesizerDelegate {
    private let document: URL
    private var engine: AVAudioEngine?
    private var recognizer: SFSpeechRecognizer?
    private var request: SFSpeechAudioBufferRecognitionRequest?
    private var task: SFSpeechRecognitionTask?
    private var silence: Task<Void,Never>?
    private let speaker = AVSpeechSynthesizer()
    private var utterance: AVSpeechUtterance?
    private var current: String?
    private var reply: ((Any?,String?) -> Void)?
    private var text = ""
    private weak var view: WKWebView?

    init(document: URL) {
        self.document = document
        super.init()
        speaker.delegate = self
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping (Any?, String?) -> Void) {
        guard message.frameInfo.isMainFrame, message.frameInfo.request.url?.isFileURL == true,
              message.frameInfo.request.url?.standardizedFileURL.path == document.standardizedFileURL.path,
              let body = message.body as? [String:Any], let op = body["op"] as? String,
              let id = body["id"] as? String, UUID(uuidString: id) != nil else { return replyHandler(nil,"无效语音请求") }
        if op == "stop" || op == "finish" {
            if id == current {
                if op == "finish" && engine != nil { endAudio() } else { stop() }
            }
            return replyHandler(true,nil)
        }
        guard current == nil, NSApp.isActive, let web = message.webView, web.window?.isKeyWindow == true else {
            return replyHandler(nil,"请回到画布后再开启语音。")
        }
        current = id
        view = web
        reply = replyHandler
        if op == "speak", let value = body["text"] as? String, !value.isEmpty {
            let line = AVSpeechUtterance(string:value)
            line.voice = AVSpeechSynthesisVoice(language:"zh-CN")
            utterance = line
            speaker.speak(line)
        } else if op == "listen" {
            authorize(id)
        } else { stop() }
    }

    private func authorize(_ id: String) {
        guard let r = SFSpeechRecognizer(locale: Locale(identifier:"zh-CN")), r.supportsOnDeviceRecognition else {
            return complete(nil,"本机暂缺中文离线识别。请在系统设置的键盘中启用普通话听写，下载完成后重试。")
        }
        recognizer = r
        AVCaptureDevice.requestAccess(for:.audio) { [weak self] allowed in
            DispatchQueue.main.async {
                guard let self, self.current == id else { return }
                guard allowed else { return self.complete(nil,"请在系统设置 → 隐私与安全性 → 麦克风中允许 CGER 无限画布。") }
                SFSpeechRecognizer.requestAuthorization { [weak self] auth in
                    DispatchQueue.main.async {
                        guard let self, self.current == id else { return }
                        guard auth == .authorized else { return self.complete(nil,"请在系统设置 → 隐私与安全性 → 语音识别中允许 CGER 无限画布。") }
                        self.start(id)
                    }
                }
            }
        }
    }

    private func start(_ id: String) {
        guard NSApp.isActive, view?.window?.isKeyWindow == true, let recognizer, recognizer.supportsOnDeviceRecognition,
              recognizer.isAvailable else { return complete(nil,"中文离线识别暂不可用，请回到画布后重试。") }
        let audio = AVAudioEngine()
        let input = audio.inputNode
        let format = input.outputFormat(forBus:0)
        guard format.sampleRate > 0, format.channelCount > 0 else { return complete(nil,"未检测到麦克风，请检查声音输入设备。") }
        let buffer = SFSpeechAudioBufferRecognitionRequest()
        buffer.requiresOnDeviceRecognition = true
        buffer.shouldReportPartialResults = true
        buffer.taskHint = .dictation
        request = buffer
        task = recognizer.recognitionTask(with:buffer) { [weak self] result, error in
            let words = result?.bestTranscription.formattedString
            let final = result?.isFinal == true
            DispatchQueue.main.async {
                guard let self, self.current == id else { return }
                if error != nil { return self.complete(nil,"没听清或语音识别中断，请重试。") }
                if let words, !words.isEmpty, words != self.text {
                    self.text = words
                    self.update(id,words)
                    self.silence?.cancel()
                    self.silence = Task { @MainActor [weak self] in
                        do { try await Task.sleep(nanoseconds:1_600_000_000) } catch { return }
                        if self?.current == id { self?.endAudio() }
                    }
                }
                if final {
                    if self.text.isEmpty { self.complete(nil,"没有听到声音，请再试一次。") }
                    else { self.complete(self.text,nil) }
                }
            }
        }
        input.installTap(onBus:0,bufferSize:1024,format:format) { samples,_ in buffer.append(samples) }
        engine = audio
        audio.prepare()
        do { try audio.start(); update(id,"") }
        catch { complete(nil,"无法启动麦克风，请检查输入设备或权限。") }
    }

    private func update(_ id:String,_ words:String) {
        view?.callAsyncJavaScript("window.dispatchEvent(new CustomEvent('cger-voice',{detail:{id,text}}))",
                                  arguments:["id":id,"text":words],in:nil,in:.page,completionHandler:nil)
    }

    private func endAudio() {
        silence?.cancel()
        silence = nil
        guard let engine else { return }
        engine.stop()
        engine.inputNode.removeTap(onBus:0)
        self.engine = nil
        request?.endAudio()
    }

    private func complete(_ result:Any?,_ error:String?) {
        let callback = reply
        current = nil
        reply = nil
        endAudio()
        task?.cancel()
        task = nil
        request = nil
        recognizer = nil
        text = ""
        view = nil
        utterance = nil
        if speaker.isSpeaking { speaker.stopSpeaking(at:.immediate) }
        callback?(result,error)
    }

    func stop() { complete(nil,"语音已结束。") }
    func pauseCapture() { if engine != nil || utterance != nil { stop() } }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        let finished = ObjectIdentifier(utterance)
        DispatchQueue.main.async { [weak self] in if self?.utterance.map(ObjectIdentifier.init) == finished { self?.complete(true,nil) } }
    }
    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
        let finished = ObjectIdentifier(utterance)
        DispatchQueue.main.async { [weak self] in if self?.utterance.map(ObjectIdentifier.init) == finished { self?.stop() } }
    }
}
