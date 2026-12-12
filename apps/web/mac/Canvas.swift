import AppKit
import WebKit
import UniformTypeIdentifiers

// Personal Mac host. Only the bundled main document can ask for an upload.
// Configuration contains a public destination, never an account or signature.
private let document = Bundle.main.url(forResource: "canvas", withExtension: "html")!
// The public bundle omits these optional settings. No native storage bridge is exposed then.
private let bucket: URL? = {
    guard let host = Bundle.main.object(forInfoDictionaryKey: "CanvasBucketHost") as? String,
          host.range(of: #"^[a-z0-9-]+[.]cos[.][a-z0-9-]+[.]myqcloud[.]com$"#, options: .regularExpression) != nil,
          let prefix = Bundle.main.object(forInfoDictionaryKey: "CanvasBucketPrefix") as? String,
          prefix.range(of: #"^[a-zA-Z0-9_-]+(/[a-zA-Z0-9_-]+)*$"#, options: .regularExpression) != nil else { return nil }
    return URL(string: "https://" + host + "/" + prefix)
}()
private let allowed = ["image/png":"png", "image/jpeg":"jpg", "image/webp":"webp", "image/gif":"gif", "image/avif":"avif", "image/heic":"heic", "video/mp4":"mp4", "video/webm":"webm", "video/quicktime":"mov", "audio/mpeg":"mp3", "audio/mp4":"m4a", "audio/x-m4a":"m4a", "audio/wav":"wav", "audio/x-wav":"wav", "audio/ogg":"ogg", "audio/aac":"aac", "audio/flac":"flac", "audio/webm":"webm", "text/plain":"txt"]

final class NoRedirect: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) { completionHandler(nil) }
}
private let network: URLSession = {
    let cfg = URLSessionConfiguration.ephemeral
    cfg.httpShouldSetCookies = false
    cfg.urlCache = nil
    cfg.urlCredentialStorage = nil
    return URLSession(configuration: cfg, delegate: NoRedirect(), delegateQueue: nil)
}()

final class StagedBlob {
    let id = UUID().uuidString
    let file: URL
    let size: Int
    let type: String
    let target: URL
    var offset = 0
    let handle: FileHandle
    init(_ mime: String, _ length: Int, _ ext: String) throws {
        type = mime
        size = length
        guard let root = bucket else { throw CocoaError(.fileWriteNoPermission) }
        target = root.appendingPathComponent(UUID().uuidString.lowercased() + "." + ext)
        file = FileManager.default.temporaryDirectory.appendingPathComponent("CGER-" + id)
        guard FileManager.default.createFile(atPath: file.path, contents: nil, attributes: [.posixPermissions: 0o600]) else { throw CocoaError(.fileWriteUnknown) }
        handle = try FileHandle(forWritingTo: file)
    }
    deinit { try? handle.close(); try? FileManager.default.removeItem(at: file) }
}

@MainActor final class NativeStorage: NSObject, WKScriptMessageHandlerWithReply {
    var active = [String: StagedBlob]()
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage, replyHandler reply: @escaping (Any?, String?) -> Void) {
        guard message.frameInfo.isMainFrame, message.frameInfo.request.url?.isFileURL == true,
              message.frameInfo.request.url?.standardizedFileURL.path == document.standardizedFileURL.path,
              let body = message.body as? [String:Any], let op = body["op"] as? String else { return reply(nil, "拒绝请求") }
        do {
            if op == "start", let mime = body["type"] as? String, let ext = allowed[mime], let n = body["size"] as? Int, n > 0 {
                let f = try StagedBlob(mime, n, ext)
                active[f.id] = f
                return reply(f.id, nil)
            }
            guard let id = body["id"] as? String, let f = active[id] else { return reply(nil, "不支持此素材格式") }
            if op == "chunk", let raw = body["data"] as? String, raw.count <= 1500000,
               let bytes = Data(base64Encoded: raw), f.offset + bytes.count <= f.size {
                try f.handle.write(contentsOf: bytes)
                f.offset += bytes.count
                return reply(f.offset, nil)
            }
            active.removeValue(forKey: id)
            if op == "cancel" { return reply(true, nil) }
            guard op == "finish", f.offset == f.size else { return reply(nil, "文件不完整") }
            try f.handle.close()
            let verify = body["verify"] as? Bool == true && f.type == "text/plain" && f.size <= 256
            var req = URLRequest(url: f.target)
            req.httpMethod = "PUT"
            req.setValue(f.type, forHTTPHeaderField: "Content-Type")
            req.setValue("*", forHTTPHeaderField: "If-None-Match")
            Task { @MainActor in
                do {
                    let (_, response) = try await network.upload(for: req, fromFile: f.file)
                    guard let status = (response as? HTTPURLResponse)?.statusCode, (200..<300).contains(status) else { return reply(nil, "COS 写入失败，请检查桶权限") }
                    if verify {
                        let (bytes, read) = try await network.data(from: f.target)
                        guard (read as? HTTPURLResponse)?.statusCode == 200, try bytes == Data(contentsOf: f.file) else { return reply(nil, "COS 回读失败") }
                    }
                    reply(f.target.absoluteString, nil)
                } catch { reply(nil, "COS 请求失败，请检查网络或权限") }
            }
        } catch { reply(nil, "暂存文件失败") }
    }
}

@MainActor final class App: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate {
    var window: NSWindow!
    var view: WKWebView!
    let storage = NativeStorage()
    let mcp = CanvasMCP()
    func applicationDidFinishLaunching(_ notification: Notification) {
        let bar = NSMenu()
        let app = NSMenu()
        bar.addItem(withTitle: "CGER", action: nil, keyEquivalent: "").submenu = app
        app.addItem(withTitle: "退出 CGER 无限画布", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        let edit = NSMenu(title:"编辑")
        bar.addItem(withTitle:"编辑", action:nil, keyEquivalent:"").submenu = edit
        for (name, selector, key) in [("撤销","undo:","z"),("重做","redo:","Z"),("剪切","cut:","x"),("复制","copy:","c"),("粘贴","paste:","v"),("全选","selectAll:","a")] {
            edit.addItem(withTitle:name, action:Selector(selector), keyEquivalent:key)
        }
        NSApp.mainMenu = bar
        let cfg = WKWebViewConfiguration()
        cfg.preferences.javaScriptCanOpenWindowsAutomatically = false
        cfg.userContentController.addScriptMessageHandler(mcp, contentWorld: .page, name: "canvasLink")
        cfg.preferences.inactiveSchedulingPolicy = .none
        var startup = ""
        if let bucket, let host = bucket.host {
            cfg.userContentController.addScriptMessageHandler(storage, contentWorld: .page, name: "canvasCOS")
            startup = "Object.defineProperties(window,{canvasCOSHost:{value:'" + host + "'},canvasCOSPrefix:{value:'" + String(bucket.path.dropFirst()) + "'}});"
        }
        #if VERIFY
        startup += "window.addEventListener('error',e=>window.testIssue=String(e.message)); console.error=(...a)=>window.testIssue=a.map(String).join(' ').slice(0,300);"
        #endif
        cfg.userContentController.addUserScript(WKUserScript(source: startup, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        let screen = NSScreen.main?.visibleFrame.size ?? NSSize(width: 1440, height: 900)
        window = NSWindow(contentRect: NSRect(x:0,y:0,width:min(1550,screen.width*0.94),height:min(1000,screen.height*0.9)), styleMask: [.titled,.closable,.miniaturizable,.resizable], backing: .buffered, defer:false)
        window.title = "CGER 无限画布"
        window.minSize = NSSize(width: 920,height:620)
        window.isReleasedWhenClosed = false
        window.center()
        window.setFrameAutosaveName("CGERCanvasWindow")
        view = WKWebView(frame:window.contentView!.bounds,configuration:cfg)
        view.autoresizingMask = [.width,.height]
        view.uiDelegate = self
        view.navigationDelegate = self
        window.contentView = view
        window.makeKeyAndOrderFront(nil)
        #if !VERIFY
        NSApp.activate(ignoringOtherApps:true)
        #endif
        view.loadFileURL(document,allowingReadAccessTo:document)
        #if VERIFY
        runChecks(view)
        #endif
    }
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
    func applicationWillTerminate(_ notification: Notification) { storage.active.removeAll(); mcp.disconnect() }
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy)->Void) {
        guard let url = action.request.url else { decisionHandler(.cancel); return }
        if url.isFileURL && url.standardizedFileURL.path == document.standardizedFileURL.path { return decisionHandler(.allow) }
        if action.shouldPerformDownload && ["blob","data","https"].contains(url.scheme ?? "") { return decisionHandler(.download) }
        if action.navigationType == .linkActivated && url.scheme == "https" { NSWorkspace.shared.open(url) }
        decisionHandler(.cancel)
    }
    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) { download.delegate = self }
    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String, completionHandler: @escaping (URL?) -> Void) {
        let panel = NSSavePanel()
        panel.nameFieldStringValue = (suggestedFilename as NSString).lastPathComponent
        panel.beginSheetModal(for:window) { result in completionHandler(result == .OK ? panel.url : nil) }
    }
    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        let picker = NSOpenPanel()
        picker.allowsMultipleSelection = parameters.allowsMultipleSelection
        picker.canChooseDirectories = parameters.allowsDirectories
        picker.beginSheetModal(for: window) { result in completionHandler(result == .OK ? picker.urls : nil) }
    }
    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let alert = NSAlert()
        alert.messageText = message
        alert.addButton(withTitle: "确定")
        alert.addButton(withTitle: "取消")
        alert.beginSheetModal(for:window) { completionHandler($0 == .alertFirstButtonReturn) }
    }
}

@main struct CanvasMain {
    @MainActor static func main() {
        let app = NSApplication.shared
        let delegate = App()
        app.delegate = delegate
        app.setActivationPolicy(.regular)
        withExtendedLifetime(delegate) { app.run() }
    }
}
