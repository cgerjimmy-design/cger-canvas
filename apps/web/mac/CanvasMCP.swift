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
    private let clients = ["codex":"Codex","claude":"Claude Desktop","antigravity":"Antigravity"]
    private var streams = [String:MCPFile]()
    private let extensions:Set<String>=["png","jpg","jpeg","webp","gif","mp4","mov","webm","mp3","wav","m4a","ogg","aac","flac"]
    private var nonce = ""
    private let pattern = "^[a-f0-9-]{36}$"
    private func url(_ name:String) -> URL { box.appendingPathComponent(name) }
    private func write(_ text:String,_ name:String) throws {
        try Data(text.utf8).write(to:url(name),options:.atomic)
    }
    func disconnect() {
        if !nonce.isEmpty, let text = try? String(contentsOf:url("ready.json"),encoding:.utf8), text.contains(nonce) {
            try? fm.removeItem(at:url("ready.json"))
        }
        streams.removeAll()
        nonce = ""
    }
    private func install(_ client:String, _ name:String, _ reply:@escaping(Any?,String?)->Void) {
        #if VERIFY
        return reply("验证模式，不写入客户端",nil)
        #else
        guard let helper = Bundle.main.url(forResource:"cger-canvas-mcp",withExtension:"cjs"),
              let node = ["/opt/homebrew/bin/node","/usr/local/bin/node"].first(where: { fm.isExecutableFile(atPath:$0) })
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
                      let node = ["/opt/homebrew/bin/node","/usr/local/bin/node"].first(where: { fm.isExecutableFile(atPath:$0) })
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
                nonce = instance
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
                guard let data = try? String(contentsOf:url("ready.json"),encoding:.utf8),data.contains(nonce) else {return reply(nil,"已有其他窗口连接")}
                let files = try fm.contentsOfDirectory(atPath:box.path)
                for name in files where name.range(of:"^[qr]-[a-f0-9-]{36}\\.json$",options:.regularExpression) != nil {
                    let file = url(name)
                    guard let attrs = try? fm.attributesOfItem(atPath:file.path),attrs[.type] as? FileAttributeType == .typeRegular,
                          (attrs[.referenceCount] as? NSNumber)?.intValue == 1,
                          let size = attrs[.size] as? NSNumber, size.intValue <= 50*1024*1024 else {continue}
                    if let date = attrs[.modificationDate] as? Date, date.timeIntervalSinceNow < -120 {try? fm.removeItem(at:file);continue}
                    if name.hasPrefix("q-"), let data = try? String(contentsOf:file,encoding:.utf8) {
                        try fm.removeItem(at:file)
                        return reply(["id":String(name.dropFirst(2).dropLast(5)),"text":data],nil)
                    }
                }
                return reply(false,nil)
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
