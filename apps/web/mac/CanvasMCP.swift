import AppKit
import WebKit
import Darwin

private final class MCPFile {
    let handle: FileHandle
    let bytes: Int
    let temp: URL?
    let target: URL?
    let modified: Int?
    var count = 0
    init(_ file:URL, _ length:Int, _ date:Int?) throws {
        bytes=length
        modified=date
        if date != nil {
            temp=nil
            target=nil
            let fd=Darwin.open(file.path,O_RDONLY|O_NOFOLLOW|O_NONBLOCK|O_CLOEXEC)
            guard fd>=0 else {throw CocoaError(.fileReadNoPermission)}
            handle=FileHandle(fileDescriptor:fd,closeOnDealloc:true)
            try validate()
        } else {
            let scratch=file.deletingLastPathComponent().appendingPathComponent("."+UUID().uuidString+".part")
            let fd=Darwin.open(scratch.path,O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW|O_CLOEXEC,0o600)
            guard fd>=0 else {throw CocoaError(.fileWriteNoPermission)}
            handle=FileHandle(fileDescriptor:fd,closeOnDealloc:true)
            temp=scratch
            target=file
        }
    }
    func validate() throws {
        var st=stat()
        guard fstat(handle.fileDescriptor,&st)==0, (st.st_mode & S_IFMT)==S_IFREG,
              st.st_nlink==1,st.st_size==bytes else {throw CocoaError(.fileReadCorruptFile)}
        let time=st.st_mtimespec.tv_sec*1000 + st.st_mtimespec.tv_nsec/1000000
        if let date=modified,abs(time-date)>2 {throw CocoaError(.fileReadCorruptFile)}
    }
    func next() throws ->String{
        guard target==nil,let bytes=try handle.read(upToCount:1024*1024),!bytes.isEmpty else {throw CocoaError(.fileReadCorruptFile)}
        count+=bytes.count
        return bytes.base64EncodedString()
    }
    func put(_ data:String) throws {
        guard target != nil,let part=Data(base64Encoded:data),!part.isEmpty,part.count<=1024*1024,count+part.count<=bytes else {throw CocoaError(.fileWriteUnknown)}
        try handle.write(contentsOf:part)
        count+=part.count
    }
    func finish() throws {
        guard count==bytes else {throw CocoaError(.fileReadCorruptFile)}
        try validate()
        try handle.close()
        if let from=temp,let to=target {try FileManager.default.moveItem(at:from,to:to)}
    }
    deinit {
        try? handle.close()
        if let tmp=temp {try? FileManager.default.removeItem(at:tmp)}
    }
}


// The only filesystem operations reachable from the bundled page are a small
// fixed mailbox and user-confirmed installation of a bundled connector.
@MainActor final class CanvasMCP: NSObject, WKScriptMessageHandlerWithReply {
    private let fm = FileManager.default
    #if VERIFY
    private let box = Bundle.main.bundleURL.deletingLastPathComponent().appendingPathComponent("Test-MCP")
    #else
    private let box = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("CGER-Canvas-MCP")
    #endif
    private let clients = ["codex":"Codex","claude":"Claude Desktop","antigravity":"Antigravity","minimax":"MiniMax Code"]
    private var streams = [String:MCPFile]()
    private let extensions:Set<String>=["png","jpg","jpeg","webp","gif","mp4","mov","webm","mp3","wav","m4a","ogg","aac","flac"]
    private var nonce = ""
    private let pattern = "^[a-f0-9-]{36}$"
    private func url(_ name:String) -> URL { box.appendingPathComponent(name) }
    private func write(_ text:String,_ name:String) throws {
        try Data(text.utf8).write(to:url(name),options:.atomic)
    }
    private var monitor: DispatchSourceFileSystemObject?
    private var pending: (() -> Void)?

    private func wake() {
        let callback = pending
        pending = nil
        callback?()
    }
    private func startMonitor() {
        let fd = Darwin.open(box.path, O_EVTONLY | O_CLOEXEC | O_NOFOLLOW)
        guard fd >= 0 else {return}
        let source = DispatchSource.makeFileSystemObjectSource(fileDescriptor:fd, eventMask:[.write,.rename,.delete,.revoke], queue:.main)
        source.setEventHandler { [weak self] in self?.wake() }
        source.setCancelHandler { Darwin.close(fd) }
        monitor = source
        source.resume()
    }
    private func stopMonitor() {
        monitor?.cancel()
        monitor = nil
        nonce = ""
        wake()
    }
    private func takeRequest(_ instance: String) throws -> [String:String]? {
        guard !instance.isEmpty, instance == nonce,
              let identity = try JSONSerialization.jsonObject(with:Data(contentsOf:url("ready.json"))) as? [String:Any],
              identity["instance"] as? String == instance else {throw CocoaError(.fileReadNoPermission)}
        let files = try fm.contentsOfDirectory(atPath:box.path)
        for name in files where name.range(of:"^[qr]-[a-f0-9-]{36}\\.json$",options:.regularExpression) != nil {
            let file = url(name)
            guard let attrs = try? fm.attributesOfItem(atPath:file.path),attrs[.type] as? FileAttributeType == .typeRegular,
                  (attrs[.referenceCount] as? NSNumber)?.intValue == 1,
                  let size = attrs[.size] as? NSNumber, size.intValue <= 50*1024*1024 else {continue}
            if let date = attrs[.modificationDate] as? Date, date.timeIntervalSinceNow < -120 {try? fm.removeItem(at:file);continue}
            if name.hasPrefix("q-"), let data = try? String(contentsOf:file,encoding:.utf8) {
                try fm.removeItem(at:file)
                return ["id":String(name.dropFirst(2).dropLast(5)),"text":data]
            }
        }
        return nil
    }
    func disconnect() {
        if !nonce.isEmpty, let text = try? String(contentsOf:url("ready.json"),encoding:.utf8), text.contains(nonce) {
            try? fm.removeItem(at:url("ready.json"))
        }
        streams.removeAll()
        stopMonitor()
    }
    private func install(_ client:String, _ name:String, _ reply:@escaping(Any?,String?)->Void) {
        #if VERIFY
        return reply("验证模式，不写入客户端",nil)
        #else
        guard let helper = Bundle.main.url(forResource:"cger-canvas-mcp",withExtension:"cjs"),
              let node = canvasNode
        else { return reply(nil,"请安装 Node.js 22 或更新版后重试。") }
        let alert = NSAlert()
        alert.messageText = "连接 " + name + " 与 CGER 画布？"
        alert.informativeText = "将备份已有配置，再添加 cger_canvas。此客户端可以访问个人画布及素材。生成前仍需在画布确认。"
        alert.addButton(withTitle:"继续")
        alert.addButton(withTitle:"取消")
        guard alert.runModal() == .alertFirstButtonReturn else { return reply("已取消",nil) }
        let task = Process()
        task.executableURL = URL(fileURLWithPath:node)
        task.arguments = [helper.path,"--install",client]
        let pipe = Pipe()
        task.standardOutput = pipe
        task.standardError = pipe
        do {
            try task.run()
            task.waitUntilExit()
            let msg = String(data:pipe.fileHandleForReading.readDataToEndOfFile(),encoding:.utf8) ?? ""
            if task.terminationStatus != 0 { return reply(nil,String(msg.prefix(160))) }
            reply(msg,nil)
        } catch { reply(nil,"启动连接器失败") }
        #endif
    }
    func userContentController(_ u:WKUserContentController,didReceive message:WKScriptMessage,replyHandler reply:@escaping(Any?,String?)->Void) {
        guard message.frameInfo.isMainFrame,let urlIn = message.frameInfo.request.url,urlIn.isFileURL,
              urlIn.standardizedFileURL.path == Bundle.main.url(forResource:"canvas",withExtension:"html")?.standardizedFileURL.path,
              let body = message.body as? [String:Any],let op = body["op"] as? String else {return reply(nil,"拒绝访问")}
        do {
            if op == "parameters",let client = body["client"] as? String, ["doubao","deepseek"].contains(client) {
                guard let helper = Bundle.main.url(forResource:"cger-canvas-mcp",withExtension:"cjs"),
                      let node = canvasNode
                else { return reply(nil,"请安装 Node.js 22 或更新版后重试。") }
                return reply(["command":node,"args":[helper.path]],nil)
            }
            if op == "install", let client = body["client"] as? String,let name = clients[client] {return install(client,name,reply)}
            if op == "ready", let instance = body["instance"] as? String, instance.range(of:pattern,options:.regularExpression) != nil {
                try fm.createDirectory(at:box,withIntermediateDirectories:true,attributes:[.posixPermissions:0o700])
                let attrs = try fm.attributesOfItem(atPath:box.path)
                guard attrs[.type] as? FileAttributeType == .typeDirectory, let mode = attrs[.posixPermissions] as? NSNumber, mode.intValue & 0o077 == 0,
                      (attrs[.ownerAccountID] as? NSNumber)?.uint32Value == getuid() else {return reply(nil,"请使用个人专属目录")}
                for name in ["inbox","outbox"] {
                    try fm.createDirectory(at:url(name),withIntermediateDirectories:true,attributes:[.posixPermissions:0o700])
                }
                streams.removeAll()
                stopMonitor()
                nonce = instance
                startMonitor()
                try write("{\"instance\":\"" + nonce + "\"}","ready.json")
                return reply(true,nil)
            }
            guard !nonce.isEmpty,body["instance"] as? String == nonce else {return reply(nil,"连接已失效")}
            if op == "disconnect" {disconnect();return reply(true,nil)}
            if op == "folder" {return reply(NSWorkspace.shared.open(box),nil)}
            if op.hasPrefix("media"),let id=body["id"] as? String,id.range(of:pattern,options:.regularExpression) != nil {
                do {
                    if op=="mediaAbort" {streams.removeValue(forKey:id);return reply(true,nil)}
                    if op=="mediaRead" || op=="mediaWrite" {
                        let base=url(op=="mediaRead" ? "inbox":"outbox")
                        let attrs=try fm.attributesOfItem(atPath:base.path)
                        guard attrs[.type] as? FileAttributeType == .typeDirectory, streams[id]==nil,
                              let bytes=body["bytes"] as? Int, bytes>0 else {return reply(nil,"INVALID_MEDIA")}
                        if op=="mediaRead" {
                            guard let name=body["filename"] as? String, !name.hasPrefix("."),!name.contains("/"),!name.contains("\\"),!name.contains(":"),!name.utf8.contains(0),
                                  extensions.contains((name as NSString).pathExtension.lowercased()),let modified=body["modified"] as? Int else {return reply(nil,"INVALID_MEDIA")}
                            streams[id]=try MCPFile(base.appendingPathComponent(name),bytes,modified)
                        } else {
                            guard let ext=body["ext"] as? String, extensions.contains(ext) else {return reply(nil,"INVALID_MEDIA")}
                            streams[id]=try MCPFile(base.appendingPathComponent(id+"."+ext),bytes,nil)
                        }
                        return reply(true,nil)
                    }
                    guard let file=streams[id] else {return reply(nil,"NO_TRANSFER")}
                    if op=="mediaNext" {return reply(try file.next(),nil)}
                    if op=="mediaPut",let data=body["data"] as? String {try file.put(data);return reply(true,nil)}
                    if op=="mediaEnd" {streams.removeValue(forKey:id);try file.finish();return reply(true,nil)}
                    return reply(nil,"INVALID_MEDIA")
                }catch{streams.removeValue(forKey:id);return reply(nil,"TRANSFER_FAILED")}
            }
            if op == "poll" {
                let instance = nonce
                // WebKit can defer message replies and IndexedDB completions when
                // the window is occluded. Wake only for a validated mailbox request.
                // The isolated script sees no request data and never changes the page.
                let deliver: ([String:String]) -> Void = { [weak view = message.webView] item in
                    if let view, let window = view.window, !window.occlusionState.contains(.visible) {
                        view.evaluateJavaScript("void 0", in: nil, in: .defaultClient, completionHandler: nil)
                    }
                    reply(item, nil)
                }
                if let item = try takeRequest(instance) {return deliver(item)}
                guard body["wait"] as? Bool == true, monitor != nil, pending == nil else {return reply(false,nil)}
                // The monitor is armed before the scan. Both callbacks run on the main queue.
                let timer = DispatchWorkItem { [weak self] in self?.wake() }
                pending = { [weak self] in
                    timer.cancel()
                    guard let self, self.nonce == instance else {return reply(nil,"连接已失效")}
                    do {
                        if let item = try self.takeRequest(instance) {return deliver(item)}
                        reply(["idle":true],nil)
                    } catch {reply(nil,"无法访问 MCP 文件夹")}
                }
                DispatchQueue.main.asyncAfter(deadline:.now() + .milliseconds(260),execute:timer)
                return
            }
            if op == "result", let id = body["id"] as? String,id.range(of:pattern,options:.regularExpression) != nil,
               let text = body["text"] as? String, text.utf8.count <= 50*1024*1024 {
                try write(text,"r-"+id+".json")
                return reply(true,nil)
            }
            reply(nil,"无效的请求")
        } catch {reply(nil,"无法访问 MCP 文件夹")}
    }
}

// A bookmark stays on this Mac and is never serialized into an exported canvas.
@MainActor final class ProjectFiles {
    private let defaults = UserDefaults.standard
    private let fm = FileManager.default
    private var streams = [String:MCPFile]()
    private let formats:Set<String> = ["txt","md","srt","vtt","csv","tsv","json","png","jpg","jpeg","webp","gif","avif","heic","mp4","mov","webm","m4v","wav","m4a","mp3","flac","ogg","aac"]
    static let structure=[
        "01-剧本","02-分镜",
        "03-参考素材/角色","03-参考素材/场景","03-参考素材/道具","03-参考素材/动作视频","03-参考素材/声音参考",
        "04-生成图片","05-生成视频",
        "06-音频/对白与人声","06-音频/配乐","06-音频/音效",
        "07-剪辑/工程","07-剪辑/字幕","08-成片","09-画布备份"
    ]
    // Validate the whole tree first. Each mkdir is relative to a pinned directory, with no symlink traversal.
    func prepare(_ url:URL) throws {
        let root=Darwin.open(url.path,O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC)
        guard root>=0 else {throw CocoaError(.fileWriteNoPermission)}
        defer{Darwin.close(root)}
        func visit(_ sub:String,_ create:Bool) throws {
            var dir=dup(root)
            guard dir>=0 else {throw CocoaError(.fileWriteNoPermission)}
            defer{Darwin.close(dir)}
            var walked=[String]()
            for name in sub.components(separatedBy:"/") {
                walked.append(name)
                var next=openat(dir,name,O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC)
                if next<0 && errno==ENOENT {
                    if !create {return}
                    if mkdirat(dir,name,0o755)==0 || errno==EEXIST {
                        next=openat(dir,name,O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC)
                    }
                }
                if next<0 {
                    throw NSError(domain:"CGER.Folder",code:Int(errno),userInfo:[NSLocalizedDescriptionKey:"无法创建「"+walked.joined(separator:"/")+"」。请检查同名文件、链接或写入权限。原内容已保留。"])
                }
                Darwin.close(dir);dir=next
            }
        }
        for name in Self.structure {try visit(name,false)}
        for name in Self.structure {try visit(name,true)}
    }
    private func key(_ project:String)->String { "CGERProjectFolder."+project }
    func root(_ project:String) throws ->URL? {
        guard let data=defaults.data(forKey:key(project)) else {return nil}
        var stale=false
        let url=try URL(resolvingBookmarkData:data,options:[.withoutUI,.withoutMounting],relativeTo:nil,bookmarkDataIsStale:&stale)
        guard url.isFileURL,try url.resourceValues(forKeys:[.isDirectoryKey]).isDirectory==true else {throw CocoaError(.fileReadNoSuchFile)}
        if stale {try bind(project,url)}
        return url.resolvingSymlinksInPath().standardizedFileURL
    }
    func bind(_ project:String,_ url:URL) throws {
        let data=try url.resolvingSymlinksInPath().bookmarkData(options:[],includingResourceValuesForKeys:nil,relativeTo:nil)
        defaults.set(data,forKey:key(project))
    }
    private func child(_ url:URL,_ part:String,_ folder:Bool) throws -> URL {
        guard !part.isEmpty,!part.hasPrefix("."),!part.contains("/"),!part.contains("\\"),!part.contains(":"),!part.utf8.contains(0) else {throw CocoaError(.fileReadNoPermission)}
        let file=url.appendingPathComponent(part)
        let attrs=try file.resourceValues(forKeys:[.isDirectoryKey,.isSymbolicLinkKey,.isRegularFileKey,.isHiddenKey,.isPackageKey])
        guard attrs.isSymbolicLink == false,attrs.isHidden != true,attrs.isPackage != true,
            folder ? attrs.isDirectory==true : (attrs.isRegularFile==true && formats.contains(file.pathExtension.lowercased()))
            else {throw CocoaError(.fileReadNoPermission)}
        return file
    }
    func handle(_ op:String,_ body:[String:Any],_ project:String) throws ->Any {
        let id=project+"#"+(body["id"] as? String ?? "")
        if op=="folderPick" {
            let panel=NSOpenPanel()
            panel.title="为此画布选择项目文件夹"
            panel.prompt="选择并补齐项目目录"
            panel.message="自动创建剧本、分镜、参考素材、生成图片、生成视频、音频、剪辑、成片和画布备份目录。同名文件夹会复用，文件不会被覆盖。"
            panel.canChooseFiles=false;panel.canChooseDirectories=true;panel.canCreateDirectories=true
            panel.allowsMultipleSelection=false
            guard panel.runModal() == .OK, let url=panel.url else {return false}
            try prepare(url.resolvingSymlinksInPath())
            try bind(project,url)
            return true
        }
        if op=="folderForget" {defaults.removeObject(forKey:key(project));return true}
        if op=="folderAbort" {streams.removeValue(forKey:id);return true}
        guard let root=try root(project) else {
            if op=="folderList" {return ["entries":[]] as [String:Any]}
            throw CocoaError(.fileReadNoSuchFile)
        }
        if op=="folderPrepare" {try prepare(root);return true}
        let directory=try (body["parts"] as? [String] ?? []).reduce(root) { try child($0,$1,true) }
        if op=="folderReveal" {return NSWorkspace.shared.open(directory)}
        if op=="folderList" {
            let names=try fm.contentsOfDirectory(atPath:directory.path)
            let entries:[[String:Any]]=names.filter{!$0.hasPrefix(".")}.sorted{$0.localizedStandardCompare($1) == .orderedAscending}.compactMap{name in
                let file=directory.appendingPathComponent(name)
                guard let info=try? file.resourceValues(forKeys:[.isHiddenKey,.isSymbolicLinkKey,.isRegularFileKey,.isDirectoryKey,.isPackageKey,.fileSizeKey,.contentModificationDateKey]),
                      info.isHidden != true,info.isSymbolicLink == false,info.isPackage != true else {return nil}
                if info.isDirectory==true {return ["name":name,"folder":true]}
                guard info.isRegularFile==true,formats.contains(file.pathExtension.lowercased()),let size=info.fileSize,let stamp=info.contentModificationDate else {return nil}
                return ["name":name,"bytes":size,"modified":Int(stamp.timeIntervalSince1970*1000)]
            }
            return ["root":root.path,"entries":entries] as [String:Any]
        }
        guard let uuid=body["id"] as? String,UUID(uuidString:uuid) != nil else {throw CocoaError(.fileReadNoPermission)}
        do {
            if op=="folderRead" || op=="folderWrite" {
                guard streams[id]==nil,let size=body["bytes"] as? Int,size>0 else {throw CocoaError(.fileReadCorruptFile)}
                if op=="folderRead",let name=body["name"] as? String,let stamp=body["modified"] as? Int {
                    streams[id]=try MCPFile(child(directory,name,false),size,stamp)
                }else if op=="folderWrite",let ext=body["ext"] as? String,formats.contains(ext){
                    let name="CGER-"+UUID().uuidString+"."+ext
                    streams[id]=try MCPFile(directory.appendingPathComponent(name),size,nil)
                }else {throw CocoaError(.fileReadNoPermission)}
                return true
            }
            guard let f=streams[id] else {throw CocoaError(.fileReadCorruptFile)}
            if op=="folderNext" {return try f.next()}
            if op=="folderPut",let data=body["data"] as? String {try f.put(data);return true}
            if op=="folderFinish" {streams.removeValue(forKey:id);try f.finish();return f.target?.lastPathComponent ?? ""}
            throw CocoaError(.fileReadNoPermission)
        }catch{streams.removeValue(forKey:id);throw error}
    }
}
