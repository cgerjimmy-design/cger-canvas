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
    let draft = CanvasDraft()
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
        cfg.userContentController.addScriptMessageHandler(draft, contentWorld: .page, name: "canvasDraft")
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
    func applicationWillTerminate(_ notification: Notification) { storage.active.removeAll(); mcp.disconnect(); draft.discard() }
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
