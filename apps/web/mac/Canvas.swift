import AppKit
import WebKit
import UniformTypeIdentifiers

// Personal Mac host. Only the bundled main document can ask for an upload.
// Configuration contains a public destination, never an account or signature.
var canvasNode: String? {
    #if arch(arm64)
    let arch = "arm64"
    #else
    let arch = "x64"
    #endif
    let packaged = Bundle.main.resourceURL?.appendingPathComponent("runtime/darwin-" + arch + "/node").path
    return [packaged, "/opt/homebrew/bin/node", "/usr/local/bin/node"].compactMap { $0 }.first { FileManager.default.isExecutableFile(atPath:$0) }
}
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

private let viewerOrigin = "https://cgerjimmy-design.github.io"
private let shareType = "application/octet-stream"

class StagedFile {
    let id = UUID().uuidString
    let file: URL
    let size: Int
    var offset = 0
    let handle: FileHandle
    init(_ length: Int) throws {
        size = length
        file = FileManager.default.temporaryDirectory.appendingPathComponent("CGER-" + id)
        guard FileManager.default.createFile(atPath: file.path, contents: nil, attributes: [.posixPermissions: 0o600]) else { throw CocoaError(.fileWriteUnknown) }
        handle = try FileHandle(forWritingTo: file)
    }
    deinit { try? handle.close(); try? FileManager.default.removeItem(at: file) }
}

final class StagedBlob: StagedFile {
    let type: String
    let target: URL
    init(_ mime: String, _ length: Int, _ ext: String, _ share: UUID? = nil) throws {
        type = mime
        guard let root = bucket else { throw CocoaError(.fileWriteNoPermission) }
        let folder = share.map { root.appendingPathComponent("canvas-shares").appendingPathComponent($0.uuidString.lowercased()) } ?? root
        target = folder.appendingPathComponent(UUID().uuidString.lowercased() + "." + ext)
        try super.init(length)
    }
}

// Only storage operations on the public cloud endpoints. No general HTTP proxy.
@MainActor final class BucketTransport: NSObject, WKScriptMessageHandlerWithReply {
    var active = [String: StagedFile]()
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage, replyHandler reply: @escaping (Any?, String?) -> Void) {
        guard message.frameInfo.isMainFrame, let page = message.frameInfo.request.url, page.isFileURL,
              page.standardizedFileURL.path == document.standardizedFileURL.path,
              let body = message.body as? [String:Any], let op = body["op"] as? String,
              let id = body["id"] as? String, UUID(uuidString:id) != nil else { return reply(nil, "拒绝请求") }
        do {
            if op == "begin", active[id] == nil, let n = body["size"] as? Int, n >= 0 {
                active[id] = try StagedFile(n)
                return reply(true,nil)
            }
            if op == "chunk", let f = active[id], let start = body["offset"] as? Int, start == f.offset,
               let raw = body["data"] as? String, raw.count <= 1500000,
               let bytes = Data(base64Encoded:raw), bytes.count <= f.size-f.offset {
                try f.handle.write(contentsOf:bytes)
                f.offset += bytes.count
                return reply(f.offset,nil)
            }
            let file = active.removeValue(forKey:id)
            if op == "cancel" {return reply(true,nil)}
            guard op == "send", let value = body["url"] as? String, let url = URL(string:value),
                  url.scheme == "https", url.port == nil, url.user == nil, url.password == nil, url.fragment == nil,
                  let host = url.host, host.range(of:#"\A[a-z0-9-]+\.(cos\.[a-z0-9-]+\.myqcloud\.com|oss-[a-z0-9-]+\.aliyuncs\.com)\z"#,options:.regularExpression) != nil,
                  let method = body["method"] as? String, ["GET","PUT","OPTIONS"].contains(method),
                  let headers = body["headers"] as? [String:String],
                  let parts = URLComponents(url:url,resolvingAgainstBaseURL:false) else {return reply(nil,"请求无效")}
            let query = Set((parts.queryItems ?? []).map { $0.name.lowercased() })
            let config = parts.percentEncodedPath == "/" && query.contains("cors")
            let auth = headers["authorization"] ?? ""
            let signed = auth.hasPrefix("AWS4-HMAC-SHA256 ") || auth.hasPrefix("q-sign-algorithm=") || query.contains("x-oss-signature")
            guard query.allSatisfy({ $0.hasPrefix("x-oss-") || $0.hasPrefix("x-amz-") || ($0 == "cors" && config) }),
                  (config ? signed && method != "OPTIONS" : parts.percentEncodedPath.count > 1),
                  (method == "PUT" ? signed && file != nil && file?.size == file?.offset : file == nil) else {return reply(nil,"操作无效")}
            try file?.handle.close()
            var request = URLRequest(url:url, cachePolicy:.reloadIgnoringLocalCacheData)
            request.httpMethod = method
            for (name,value) in headers {
                guard ["content-type","content-md5","authorization","x-amz-content-sha256","x-amz-date","x-amz-security-token","x-cos-security-token"].contains(name),
                      !value.contains("\r"), !value.contains("\n") else {return reply(nil,"请求头无效")}
                request.setValue(value,forHTTPHeaderField:name)
            }
            if body["viewer"] as? Bool == true { request.setValue(viewerOrigin,forHTTPHeaderField:"Origin") }
            if method == "OPTIONS" { request.setValue("GET",forHTTPHeaderField:"Access-Control-Request-Method") }
            Task { @MainActor in
                do {
                    defer {withExtendedLifetime(file) {}}
                    let result: (Data, URLResponse)
                    if let file { result = try await network.upload(for:request,fromFile:file.file) }
                    else { result = try await network.data(for:request) }
                    guard let http = result.1 as? HTTPURLResponse else {return reply(nil,"响应无效")}
                    reply(["status":http.statusCode,"data":result.0.base64EncodedString(),"origin":http.value(forHTTPHeaderField:"Access-Control-Allow-Origin") ?? ""],nil)
                } catch {reply(nil,"连接存储桶失败")}
            }
        } catch {active.removeValue(forKey:id);reply(nil,"暂存文件失败")}
    }
}

@MainActor final class NativeStorage: NSObject, WKScriptMessageHandlerWithReply {
    var active = [String: StagedBlob]()
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage, replyHandler reply: @escaping (Any?, String?) -> Void) {
        guard message.frameInfo.isMainFrame, message.frameInfo.request.url?.isFileURL == true,
              message.frameInfo.request.url?.standardizedFileURL.path == document.standardizedFileURL.path,
              let body = message.body as? [String:Any], let op = body["op"] as? String else { return reply(nil, "拒绝请求") }
        do {
            if op == "checkShare", let root = bucket {
                var request = URLRequest(url: root.appendingPathComponent("canvas-shares/" + UUID().uuidString + ".bin"))
                request.httpMethod = "OPTIONS"
                request.setValue(viewerOrigin, forHTTPHeaderField: "Origin")
                request.setValue("GET", forHTTPHeaderField: "Access-Control-Request-Method")
                Task { @MainActor in
                    do {
                        let (_, response) = try await network.data(for: request)
                        guard let http = response as? HTTPURLResponse else { return reply(nil, "COS 请求失败") }
                        let origin = http.value(forHTTPHeaderField: "Access-Control-Allow-Origin") ?? ""
                        reply((200..<300).contains(http.statusCode) && [viewerOrigin, "*"].contains(origin), nil)
                    } catch { reply(nil, "COS 请求失败") }
                }
                return
            }
            if op == "start", let mime = body["type"] as? String, let n = body["size"] as? Int, n > 0 {
                let share = (body["share"] as? String).flatMap(UUID.init(uuidString:))
                let ext: String
                if share != nil && mime == shareType { ext = "bin" }
                else if body["share"] == nil, let suffix = allowed[mime] { ext = suffix }
                else { return reply(nil, "不支持此素材格式") }
                let f = try StagedBlob(mime, n, ext, share)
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
                    if f.type == shareType && body["manifest"] as? Bool == true {
                        var read = URLRequest(url: f.target)
                        read.setValue(viewerOrigin, forHTTPHeaderField: "Origin")
                        let (bytes, response) = try await network.data(for: read)
                        guard let http = response as? HTTPURLResponse, http.statusCode == 200,
                              [viewerOrigin, "*"].contains(http.value(forHTTPHeaderField: "Access-Control-Allow-Origin") ?? ""),
                              try bytes == Data(contentsOf: f.file) else { return reply(nil, "查看页无法读取分享清单") }
                    }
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
    let bucketTransport = BucketTransport()
    let subscriptions = SubscriptionHost()
    let voice = CanvasVoice(document: document)
    let mcp = CanvasMCP()
    let draft = CanvasDraft()
    // Only model IDs cross the browser boundary. The host owns the URL and validates the public catalogue.
    private var pendingModel: String?
    private var adding = false
    private struct Catalog: Decodable {
        struct Pricing: Decodable { let call_disabled: Bool }
        struct Model: Decodable { let id: String; let kind: String; let pricing: Pricing }
        let data: [Model]
    }
    func application(_ application: NSApplication, open urls: [URL]) {
        guard urls.count == 1, let url = urls.first,
              url.absoluteString.range(of: #"\Acgercanvas://add/[A-Za-z0-9][A-Za-z0-9._-]{0,95}\z"#,options:.regularExpression) != nil,
              !adding, pendingModel == nil else { return }
        pendingModel = url.lastPathComponent
        deliverModel()
    }
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { deliverModel() }
    private func deliverModel() {
        guard let id=pendingModel, !adding, let view, !view.isLoading,
              view.url?.standardizedFileURL.path == document.standardizedFileURL.path else { return }
        pendingModel=nil
        adding=true
        NSApp.activate(ignoringOtherApps:true)
        window.makeKeyAndOrderFront(nil)
        Task {
            defer { adding=false }
            do {
                let endpoint=URL(string:"https://cger.duckdns.org/ui/catalog")!
                let (body, response)=try await network.data(for:URLRequest(url:endpoint,cachePolicy:.reloadIgnoringLocalCacheData,timeoutInterval:12))
                guard response.url==endpoint, (response as? HTTPURLResponse)?.statusCode==200,body.count<2_000_000 else {throw URLError(.badServerResponse)}
                let catalog=try JSONDecoder().decode(Catalog.self,from:body).data
                let entries=catalog.filter { (id=="all" || $0.id==id) && !$0.pricing.call_disabled &&
                    ["video","image","text"].contains($0.kind) && $0.id.range(of:#"\A[A-Za-z0-9][A-Za-z0-9._-]{0,95}\z"#,options:.regularExpression) != nil }
                guard !entries.isEmpty, entries.count <= 500, Set(entries.map(\.id)).count==entries.count else {throw URLError(.resourceUnavailable)}
                let script="""
                for (let i = 0; i < 120 && typeof window.cgerAddModels !== 'function'; ++i)
                    await new Promise(resolve => setTimeout(resolve, 100));
                if (typeof window.cgerAddModels !== 'function') throw Error('not ready');
                return await window.cgerAddModels(entries);
                """
                _ = try await view.callAsyncJavaScript(script, arguments:["entries":entries.map{["name":$0.id,"capability":$0.kind]}], in:nil, contentWorld:.page)
            } catch {
                guard let window=self.window,window.isVisible else{return}
                let alert=NSAlert()
                alert.messageText="未能添加模型"
                alert.informativeText="请检查网络、模型是否开放及画布保存状态。也可以从 API Key 设置里拉取模型列表。"
                _ = await alert.beginSheetModal(for: window)
            }
        }
    }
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
        cfg.userContentController.addScriptMessageHandler(voice, contentWorld: .page, name: "canvasVoice")
        cfg.userContentController.addScriptMessageHandler(subscriptions, contentWorld: .page, name: "canvasSubscriptions")
        cfg.userContentController.addScriptMessageHandler(mcp, contentWorld: .page, name: "canvasLink")
        cfg.userContentController.addScriptMessageHandler(draft, contentWorld: .page, name: "canvasDraft")
        cfg.userContentController.addScriptMessageHandler(bucketTransport, contentWorld:.page, name:"canvasBucket")
        cfg.preferences.inactiveSchedulingPolicy = .none
        var startup = ""
        if let bucket, let host = bucket.host {
            cfg.userContentController.addScriptMessageHandler(storage, contentWorld: .page, name: "canvasCOS")
            startup = "Object.defineProperties(window,{canvasCOSHost:{value:'" + host + "'},canvasCOSPrefix:{value:'" + String(bucket.path.dropFirst()) + "'}});"
        }
        // FileSaver 2 falls back to popup/data navigation in WKWebView.
        // Supply the global save function before the bundled modules run.
        startup += """
        window.saveAs = function (blob, filename) {
            if (!(blob instanceof Blob)) throw new TypeError('无法读取待保存的文件。');
            const link = document.createElement('a');
            link.download = filename || blob.name || 'download';
            link.href = URL.createObjectURL(blob);
            document.body.appendChild(link);
            try { link.click(); } finally { link.remove(); }
        };
        """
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
    func applicationDidResignActive(_ notification: Notification) { voice.pauseCapture() }
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { voice.stop() }
    func applicationWillTerminate(_ notification: Notification) { voice.stop(); subscriptions.installOnExit(); subscriptions.stopAll(); storage.active.removeAll(); bucketTransport.active.removeAll(); mcp.disconnect(); draft.discard() }
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy)->Void) {
        guard let url = action.request.url else { decisionHandler(.cancel); return }
        if url.isFileURL && url.standardizedFileURL.path == document.standardizedFileURL.path { return decisionHandler(.allow) }
        // Let the sandboxed, inline canvas preview render. It has no native privileges.
        if action.targetFrame?.isMainFrame == false && url.absoluteString == "about:srcdoc" { return decisionHandler(.allow) }
        if action.shouldPerformDownload && ["blob","data","https"].contains(url.scheme ?? "") { return decisionHandler(.download) }
        if action.navigationType == .linkActivated && url.scheme == "https" { NSWorkspace.shared.open(url) }
        decisionHandler(.cancel)
    }
    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) { download.delegate = self }
    // WKDownload requires a nonexistent file. Only replace a previous copy after
    // the user confirms the overwrite and WebKit has finished writing the new one.
    // WebKit may also report cancelled for an unwritable destination.
    // Track which saves the user actually confirmed.
    private var destinations: [ObjectIdentifier: (directory: URL?, target: URL)] = [:]
    private func releaseBlob(_ download: WKDownload) {
        guard let url = download.originalRequest?.url, url.scheme == "blob" else { return }
        view.callAsyncJavaScript("URL.revokeObjectURL(url)", arguments:["url": url.absoluteString], in:nil, in:.page, completionHandler:nil)
    }
    private func showDownloadError(_ error: Error) {
        let alert = NSAlert()
        alert.messageText = "文件未能保存"
        alert.informativeText = error.localizedDescription + " 请检查可用空间或改选其他文件夹。"
        alert.beginSheetModal(for: window)
    }
    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String, completionHandler: @escaping (URL?) -> Void) {
        let panel = NSSavePanel()
        panel.nameFieldStringValue = (suggestedFilename as NSString).lastPathComponent
        panel.beginSheetModal(for:window) { [self] result in
            guard result == .OK, let url = panel.url else {
                releaseBlob(download)
                return completionHandler(nil)
            }
            let fm = FileManager.default
            guard fm.fileExists(atPath: url.path) else {
                destinations[ObjectIdentifier(download)] = (nil, url)
                return completionHandler(url)
            }
            do {
                let dir = try fm.url(for:.itemReplacementDirectory, in:.userDomainMask, appropriateFor:url, create:true)
                destinations[ObjectIdentifier(download)] = (dir, url)
                completionHandler(dir.appendingPathComponent(url.lastPathComponent))
            } catch {
                releaseBlob(download)
                completionHandler(nil)
                showDownloadError(error)
            }
        }
    }
    func downloadDidFinish(_ download: WKDownload) {
        releaseBlob(download)
        guard let entry = destinations.removeValue(forKey: ObjectIdentifier(download)), let directory = entry.directory else { return }
        let fm = FileManager.default
        defer { try? fm.removeItem(at: directory) }
        do {
            _ = try fm.replaceItemAt(entry.target, withItemAt: directory.appendingPathComponent(entry.target.lastPathComponent))
        } catch { showDownloadError(error) }
    }
    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        releaseBlob(download)
        let entry = destinations.removeValue(forKey: ObjectIdentifier(download))
        if let directory = entry?.directory { try? FileManager.default.removeItem(at: directory) }
        if (error as? URLError)?.code == .cancelled {
            guard entry != nil else { return }
            showDownloadError(CocoaError(.fileWriteUnknown))
        } else { showDownloadError(error) }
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

// Write only a new self-contained project under the chosen Jianying root.
@MainActor final class CanvasDraft: NSObject, WKScriptMessageHandlerWithReply {
    private let fm = FileManager.default
    private var job: (name:String, temporary:URL, destination:URL)?
    private var choosing = false
    private let bookmark = "cger.jianying.directory"
    func discard() {
        if let staging = job?.temporary { try? fm.removeItem(at:staging) }
        job = nil
    }
    private func folder(_ change:Bool) -> URL? {
        #if VERIFY_DRAFT
        return URL(fileURLWithPath:NSTemporaryDirectory()).appendingPathComponent("com.lveditor.draft")
        #else
        if !change,let path = UserDefaults.standard.string(forKey:bookmark) {
            let root = URL(fileURLWithPath:path).resolvingSymlinksInPath()
            if root.path == path && root.lastPathComponent == "com.lveditor.draft" && fm.isWritableFile(atPath:path) {return root}
        }
        let dialog = NSOpenPanel()
        dialog.canChooseFiles = false
        dialog.canChooseDirectories = true
        dialog.allowsMultipleSelection = false
        dialog.prompt = "选择草稿目录"
        dialog.message = "选择剪映的 com.lveditor.draft 文件夹。只会新建 CGER 草稿，后续将复用此位置。"
        dialog.directoryURL = fm.homeDirectoryForCurrentUser.appendingPathComponent("Movies/JianyingPro/User Data/Projects")
        guard dialog.runModal() == .OK, let dir = dialog.url?.resolvingSymlinksInPath() else { return nil }
        if dir.lastPathComponent == "com.lveditor.draft" {UserDefaults.standard.set(dir.path,forKey:bookmark)}
        return dir
        #endif
    }
    func userContentController(_ u:WKUserContentController,didReceive message:WKScriptMessage,replyHandler reply:@escaping(Any?,String?)->Void) {
        guard message.frameInfo.isMainFrame, let url=message.frameInfo.request.url, url.isFileURL,
            url.standardizedFileURL.path == document.standardizedFileURL.path,
            let body=message.body as? [String:Any],let op=body["action"] as? String,
            let name=body["name"] as? String,name.range(of:#"\ACGER-[0-9]{14}-[0-9A-F]{8}\z"#,options:.regularExpression) != nil
            else { return reply(nil,"无效的剪映请求") }
        do {
            if op == "begin" {
                guard job == nil && !choosing else { return reply(nil,"已有草稿正在写入") }
                choosing=true
                defer { choosing=false }
                guard let root = folder(body["change"] as? Bool ?? false) else {return reply("",nil)}
                guard root.lastPathComponent=="com.lveditor.draft" else { return reply(nil,"请选择 com.lveditor.draft 文件夹") }
                let tmp=root.appendingPathComponent(".cger-"+UUID().uuidString)
                try fm.createDirectory(at:tmp,withIntermediateDirectories:false,attributes:[.posixPermissions:0o700])
                job=(name,tmp,root.appendingPathComponent(name))
                try fm.createDirectory(at:tmp.appendingPathComponent("Resources"),withIntermediateDirectories:false)
                return reply(root.path,nil)
            }
            guard let current=job,current.name==name else {return reply(nil,"草稿已经关闭")}
            if op=="abort" {discard();return reply("ok",nil)}
            if op=="write",let file=body["filename"] as? String, let offset=body["at"] as? Int,offset>=0,
                let chunk=body["data"] as? String,chunk.utf8.count<=1048576,let data=Data(base64Encoded:chunk),!data.isEmpty {
                let media=file.range(of:#"\Amedia-[0-9]+\.(mp4|webm|mov|wav|mp3|aac|m4a|ogg|flac)\z"#,options:.regularExpression) != nil
                guard media || ["draft_info.json","draft_meta_info.json"].contains(file) else {return reply(nil,"无效文件")}
                let dir=media ? current.temporary.appendingPathComponent("Resources") : current.temporary
                let fileURL=dir.appendingPathComponent(file)
                let fd=Darwin.open(fileURL.path,O_WRONLY|O_APPEND|O_CLOEXEC|O_NOFOLLOW|O_NONBLOCK|(offset==0 ? O_CREAT|O_EXCL : 0),0o600)
                guard fd>=0 else {throw CocoaError(.fileWriteUnknown)}
                let handle=FileHandle(fileDescriptor:fd,closeOnDealloc:true)
                defer {try? handle.close()}
                var st=stat()
                guard fstat(fd,&st)==0,(st.st_mode & S_IFMT)==S_IFREG,st.st_nlink==1,st.st_size==offset else {throw CocoaError(.fileWriteUnknown)}
                try handle.write(contentsOf:data)
                return reply("ok",nil)
            }
            if op=="finish" {
                for (file,key) in [("draft_info.json","name"),("draft_meta_info.json","draft_name")] {
                    let data=try Data(contentsOf:current.temporary.appendingPathComponent(file))
                    guard let obj=try JSONSerialization.jsonObject(with:data) as? [String:Any],obj[key] as? String==name else {throw CocoaError(.fileWriteUnknown)}
                }
                try fm.moveItem(at:current.temporary,to:current.destination)
                job=nil
                #if !VERIFY_DRAFT
                if let app=NSWorkspace.shared.urlForApplication(withBundleIdentifier:"com.lemon.lvpro") {
                    NSWorkspace.shared.openApplication(at:app,configuration:.init(),completionHandler:nil)
                } else {NSWorkspace.shared.activateFileViewerSelecting([current.destination])}
                #endif
                return reply("ok",nil)
            }
            reply(nil,"无效的剪映操作")
        } catch {discard();reply(nil,"无法新建剪映草稿，请检查目录权限和剩余空间。")}
    }
}

// The system owns the login. Only expose selected text, model names and quota summaries to the canvas.
@MainActor final class SubscriptionHost: NSObject, WKScriptMessageHandlerWithReply {
    private var updater: Process?
    private var receipt: String?
    private func updateProcess(_ mode: String) throws -> Process {
        guard let node=canvasNode, let helper=Bundle.main.url(forResource:"updates",withExtension:"cjs"),
              let current=Bundle.main.object(forInfoDictionaryKey:"CFBundleShortVersionString") as? String,
              let cache=FileManager.default.urls(for:.cachesDirectory,in:.userDomainMask).first
        else { throw CocoaError(.fileNoSuchFile) }
        let task=Process()
        task.environment=ProcessInfo.processInfo.environment.filter {["HOME","USER","TMPDIR","LANG","LC_ALL","PATH"].contains($0.key)}
        task.executableURL=URL(fileURLWithPath:node)
        task.arguments=[helper.path,mode,cache.appendingPathComponent(Bundle.main.bundleIdentifier! + "/updates").path,Bundle.main.bundlePath,current]
        task.currentDirectoryURL=cache
        task.standardInput=FileHandle.nullDevice
        task.standardOutput=FileHandle.nullDevice
        task.standardError=FileHandle.nullDevice
        return task
    }
    private func prepareUpdate(_ reply: @escaping (Any?,String?) -> Void) {
        guard updater==nil else { return reply(nil,"正在准备更新") }
        do {
            let task=try updateProcess("prepare"), pipe=Pipe()
            task.standardOutput=pipe
            task.terminationHandler={ finished in
                let data=pipe.fileHandleForReading.readDataToEndOfFile()
                DispatchQueue.main.async {
                    self.updater=nil
                    guard finished.terminationStatus==0, let result=try? JSONSerialization.jsonObject(with:data) as? [String:Any],
                          let next=result["next"] as? String else {return reply(nil,"无法下载或校验更新")}
                    self.receipt=String(data:data,encoding:.utf8)
                    reply(["next":next,"failed":result["failed"] as? Bool ?? false],nil)
                }
            }
            try task.run()
            updater=task
        } catch {reply(nil,"无法启动更新组件")}
    }
    func installOnExit() {
        if let task=updater,task.isRunning { task.terminate() }
        guard let receipt, let task=try? updateProcess("install") else {return}
        task.arguments=(task.arguments ?? []) + [receipt,String(ProcessInfo.processInfo.processIdentifier)]
        try? task.run()
    }

    let folders=ProjectFiles()
    private var jobs = [String: Process]()
    private let clients = ["codex":"com.openai.codex", "claude":"com.anthropic.claudefordesktop",
        "antigravity":"com.google.antigravity", "minimax":"com.minimax.agent.cn"]
    private let names = ["doubao":["豆包","Doubao"], "deepseek":["DeepSeek Harness","DeepSeek"], "minimax":["MiniMax Code"]]
    private func application(_ provider: String) -> URL? {
        if let id = clients[provider], let path = NSWorkspace.shared.urlForApplication(withBundleIdentifier:id) { return path }
        for name in names[provider] ?? [] {
            for root in ["/Applications", NSHomeDirectory()+"/Applications"] {
                let url = URL(fileURLWithPath:root).appendingPathComponent(name+".app")
                if let bundle = Bundle(url:url), bundle.executableURL != nil {return url}
            }
        }
        return nil
    }
    func stopAll() {
        for p in jobs.values where p.isRunning { p.terminate() }
        jobs.removeAll()
    }
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler reply: @escaping (Any?,String?) -> Void) {
        guard message.frameInfo.isMainFrame, let page = message.frameInfo.request.url, page.isFileURL,
              page.standardizedFileURL.path == Bundle.main.url(forResource:"canvas",withExtension:"html")?.standardizedFileURL.path,
              let request = message.body as? [String:Any], let op = request["op"] as? String
        else { return reply(nil,"仅限当前本机画布") }
        if op=="prepareUpdate" { return prepareUpdate(reply) }
        if op.hasPrefix("folder"), let project=request["project"] as? String,!project.isEmpty {
            do {reply(try folders.handle(op,request,project),nil)}
            catch let e as NSError {reply(nil,e.domain=="CGER.Folder" ? e.localizedDescription : "文件夹已移动、没有访问权限或文件已变动。请刷新目录或重新选择。")}
            return
        }
        if op == "desktops" {
            return reply(Array(Set(clients.keys).union(names.keys)).filter {application($0) != nil},nil)
        }
        if op == "open", let provider = request["provider"] as? String, let url = application(provider) {
            NSWorkspace.shared.openApplication(at:url, configuration:NSWorkspace.OpenConfiguration()) { _, error in
                DispatchQueue.main.async { reply(error == nil,nil) }
            }
            return
        }
        guard let id = request["id"] as? String, UUID(uuidString:id) != nil else {return reply(nil,"无效的任务编号")}
        if op == "cancel" {
            if let p = jobs.removeValue(forKey:id),p.isRunning {p.terminate()}
            return reply(true,nil)
        }
        guard jobs[id] == nil, ["catalog","run"].contains(op),let provider = request["provider"] as? String,
              ["codex","antigravity","minimax","doubao"].contains(provider),
              let worker = Bundle.main.url(forResource:"subscriptions",withExtension:"cjs"),
              let node = canvasNode,
              let project=request["project"] as? String, !project.isEmpty
        else {return reply(nil,"请检查 Mac 画布安装和 Node.js 环境。")}
        var payload=request
        payload.removeValue(forKey:"cwd")
        guard ["image","text"].contains(payload["kind"] as? String ?? "text") else {return reply(nil,"该订阅没有直连此项任务。")}
        if op == "run" {
            if provider=="codex" {
                do {payload["cwd"]=try folders.root(project)?.path}
                catch {return reply(nil,"请重新绑定项目文件夹。")}
            }
            guard let model=request["model"] as? String,model.range(of:"^[a-zA-Z0-9_.:-]+$",options:.regularExpression) != nil,
                  let text=request["text"] as? String else {return reply(nil,"请核对模型和任务。")}
            let alert=NSAlert()
            let label=["codex":"ChatGPT · Codex", "antigravity":"Antigravity", "minimax":"MiniMax Token Plan", "doubao":"豆包接单对话"][provider]!
            let action = request["kind"] as? String == "image" ? "生成图片" : "执行文字任务"
            alert.messageText="使用 "+label+" "+action+"？"
            let count=(request["images"] as? [String])?.count ?? 0
            alert.informativeText=model+" · "+String(text.count)+" 个字符 · "+String(count)+" 张图\n任务将发送到官方客户端，使用其账号额度。不会调用 CGER。\n\n"+String(text.prefix(260))
            alert.addButton(withTitle:"使用订阅")
            alert.addButton(withTitle:"取消")
            guard alert.runModal() == .alertFirstButtonReturn else {return reply(nil,"已取消，未发送任务。")}
        }
        guard let data=try? JSONSerialization.data(withJSONObject:payload) else {return reply(nil,"无法编码任务。")}
        let task = Process(), input=Pipe(),output=Pipe()
        task.executableURL=URL(fileURLWithPath:node)
        task.arguments=[worker.path]
        task.environment=ProcessInfo.processInfo.environment.filter {["HOME","USER","TMPDIR","LANG","LC_ALL"].contains($0.key)}
        if provider == "minimax", let path = Bundle.main.object(forInfoDictionaryKey:"CGERMiniMaxCLI") as? String {
            task.environment?["CGER_MCODE_BIN"] = path
        }
        task.standardInput=input
        task.standardOutput=output
        task.standardError=FileHandle.nullDevice
        do {try task.run()} catch {return reply(nil,"未能启动订阅连接器。")}
        jobs[id]=task
        DispatchQueue.global(qos:.userInitiated).async {
            try? input.fileHandleForWriting.write(contentsOf:data)
            try? input.fileHandleForWriting.close()
            let raw=output.fileHandleForReading.readDataToEndOfFile()
            task.waitUntilExit()
            let result=(try? JSONSerialization.jsonObject(with:raw)) as? [String:Any]
            DispatchQueue.main.async {
                guard self.jobs[id] === task else {return reply(nil,"任务已停止。")}
                self.jobs.removeValue(forKey:id)
                guard let result else {return reply(nil,"订阅连接已结束，未自动重试。")}
                if let error=result["error"] as? String {return reply(nil,error)}
                reply(result,nil)
            }
        }
    }
}
